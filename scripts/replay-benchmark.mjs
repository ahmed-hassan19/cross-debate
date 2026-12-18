#!/usr/bin/env node
// replay-benchmark.mjs — offline-reproducible historical benchmark & paired replay harness.
// Non-packaged maintainer script (excluded from npm "files"). Zero external dependencies.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { debateHome, isMainModule, parseArgs, CLI, RUN_SCHEMA, nowIso, sessionKey } from '../skills/cross-debate/scripts/lib/common.mjs';
import { AGENT_CONFIG, quarantineInstructions } from '../skills/cross-debate/scripts/review.mjs';

const HELP = `Usage: node scripts/replay-benchmark.mjs <freeze|analyze|run> [options]

Subcommands:
  freeze   --manifest <json> --out <dir> [--home <debate-home>]
           Freeze historical code and plan runs into offline git bundles, plan snapshots,
           expected defect files (kept outside checkouts), and baseline metrics.
  analyze  --suite <dir> [--results <file>] [--format json|markdown]
           Report code and plan baseline (or baseline vs variant replay) metrics separately.
  run      --suite <dir> --out <dir> --variant <json|file> [--baseline <json|file>]
           [--repeats 1] [--min-round 1] [--alternate] [--only <id,...>] [--kind code|plan] [--timeout 30m] [--dry-run]
           Run paired baseline vs variant replays on identical frozen inputs.
`;

const FIXTURE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

// ---------- validation & private I/O ----------

export function validateFixtureId(id) {
  if (typeof id !== 'string' || !FIXTURE_ID_RE.test(id) || id.includes('..')) {
    throw new Error(`invalid fixture id ${JSON.stringify(id)}; must match ${FIXTURE_ID_RE}`);
  }
  return id;
}

function assertInside(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`path escapes root directory: ${targetPath}`);
  }
  return target;
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  fs.chmodSync(dir, DIR_MODE);
}

function writePrivateFile(file, content) {
  ensurePrivateDir(path.dirname(file));
  fs.writeFileSync(file, content, { mode: FILE_MODE });
  fs.chmodSync(file, FILE_MODE);
}

function writePrivateJson(file, doc) {
  writePrivateFile(file, JSON.stringify(doc, null, 2));
}

function describeSpec(spec) {
  return {
    name: spec.name || 'unnamed',
    envKeys: Object.keys(spec.env || {}).sort(),
    settings: spec.settings && Object.keys(spec.settings).length ? spec.settings : {},
    extraArgs: Array.isArray(spec.extraArgs) ? [...spec.extraArgs] : [],
    ...(spec.seat ? { seat: spec.seat } : {}),
  };
}

// ---------- stats helpers ----------

function num(v) { return typeof v === 'number' && Number.isFinite(v); }
function round2(v) { return num(v) ? Math.round(v * 100) / 100 : null; }
function percentile(sorted, p) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
function summarize(values) {
  const known = values.filter(num).sort((a, b) => a - b);
  return {
    count: known.length,
    total: known.length ? known.reduce((a, b) => a + b, 0) : null,
    median: round2(percentile(known, 0.5)),
    p90: round2(percentile(known, 0.9)),
  };
}
function deltaPct(baseVal, varVal) {
  if (!num(baseVal) || !num(varVal) || baseVal === 0) return null;
  return round2(((varVal - baseVal) / baseVal) * 100);
}
function readJsonIfExists(file) {
  if (!file || !fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function addUsage(a, b) {
  if (!b) return a;
  const out = { ...(a || { input: null, cacheRead: null, cacheWrite: null, output: null }) };
  for (const k of ['input', 'cacheRead', 'cacheWrite', 'output']) {
    if (num(b[k])) out[k] = (out[k] ?? 0) + b[k];
  }
  return out;
}

// ---------- uniform token parsing ----------

function resolveEventsPath(dir, result) {
  if (result?.eventsPath) {
    const candidate = path.isAbsolute(result.eventsPath) ? result.eventsPath : path.join(dir, result.eventsPath);
    if (fs.existsSync(candidate)) return candidate;
  }
  const local = path.join(dir, 'events.jsonl');
  return fs.existsSync(local) ? local : null;
}

/**
 * Parse token usage and USD cost uniformly across Claude, Codex, and OpenCode relay directories.
 * When OpenCode 2.x omits a step_finish event or omits usable tokens on a step_finish, returns
 * the available sum as a partial lower bound (`partial: true`) instead of marking it complete.
 */
export function parseRelayUsage(implementer, dir) {
  const result = readJsonIfExists(path.join(dir, 'result.json'));
  const empty = { usage: null, costUsd: null, partial: false, stepsStarted: null, stepsFinished: null, status: result?.status ?? 'missing' };
  if (!result && !fs.existsSync(path.join(dir, 'events.jsonl'))) return empty;

  if (implementer === 'claude') {
    const u = result?.usage;
    let usage = null;
    if (u && num(u.input_tokens)) {
      const cr = u.cache_read_input_tokens ?? 0;
      const cw = u.cache_creation_input_tokens ?? 0;
      usage = { input: u.input_tokens + cr + cw, cacheRead: cr, cacheWrite: cw, output: num(u.output_tokens) ? u.output_tokens : null };
    }
    return { ...empty, usage, costUsd: num(result?.totalCostUsd) ? result.totalCostUsd : null };
  }

  const eventsPath = resolveEventsPath(dir, result);
  if (!eventsPath) return empty;

  if (implementer === 'codex') {
    let usage = null;
    for (const line of fs.readFileSync(eventsPath, 'utf8').split('\n')) {
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev?.type === 'turn.completed' && ev.usage && num(ev.usage.input_tokens)) {
        usage = addUsage(usage, {
          input: ev.usage.input_tokens,
          cacheRead: num(ev.usage.cached_input_tokens) ? ev.usage.cached_input_tokens : undefined,
          cacheWrite: num(ev.usage.cache_write_input_tokens) ? ev.usage.cache_write_input_tokens : undefined,
          output: num(ev.usage.output_tokens) ? ev.usage.output_tokens : undefined,
        });
      }
    }
    return { ...empty, usage, costUsd: num(result?.cost) ? result.cost : null };
  }

  if (implementer === 'opencode') {
    let usage = null;
    let costSum = 0;
    let hasCost = false;
    let stepsStarted = 0;
    let stepsFinished = 0;
    let stepsWithTokens = 0;
    for (const line of fs.readFileSync(eventsPath, 'utf8').split('\n')) {
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev?.type === 'step_start') stepsStarted += 1;
      if (ev?.type !== 'step_finish') continue;
      stepsFinished += 1;
      const part = ev.part;
      const t = part?.tokens;
      if (t && num(t.input)) {
        stepsWithTokens += 1;
        const cr = num(t.cache?.read) ? t.cache.read : 0;
        const cw = num(t.cache?.write) ? t.cache.write : 0;
        const reasoning = num(t.reasoning) ? t.reasoning : 0;
        usage = addUsage(usage, {
          input: t.input + cr + cw,
          cacheRead: num(t.cache?.read) ? cr : undefined,
          cacheWrite: num(t.cache?.write) ? cw : undefined,
          output: num(t.output) ? t.output + reasoning : undefined,
        });
      }
      if (num(part?.cost)) { costSum += part.cost; hasCost = true; }
    }
    const partial = (stepsStarted > 0 && stepsWithTokens < stepsStarted)
      || (stepsFinished > 0 && stepsWithTokens < stepsFinished);
    const costUsd = num(result?.cost) ? result.cost : (hasCost ? costSum : null);
    return { ...empty, usage, costUsd, partial, stepsStarted, stepsFinished };
  }

  return empty;
}

// ---------- offline git bundle helpers ----------

function isGitRepo(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  try {
    execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

function isEmptyTreeBase(repoPath, baseSha) {
  try {
    const type = execFileSync('git', ['-C', repoPath, 'cat-file', '-t', baseSha], { encoding: 'utf8' }).trim();
    return type === 'tree';
  } catch {
    return false;
  }
}

function gitCommonObjectsDir(repoPath) {
  const common = execFileSync('git', ['-C', repoPath, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
  return path.resolve(repoPath, common, 'objects');
}

function createOfflineBundle(repoPath, refsMap, bundlePath) {
  const objectsDir = gitCommonObjectsDir(repoPath);
  const tmpBare = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-bench-bundle-'));
  try {
    execFileSync('git', ['init', '--bare', '-q', tmpBare]);
    fs.writeFileSync(path.join(tmpBare, 'objects', 'info', 'alternates'), `${objectsDir}\n`);
    const refNames = [];
    for (const [ref, sha] of Object.entries(refsMap)) {
      execFileSync('git', ['-C', tmpBare, 'cat-file', '-e', `${sha}^{commit}`]);
      execFileSync('git', ['-C', tmpBare, 'update-ref', ref, sha]);
      refNames.push(ref);
    }
    ensurePrivateDir(path.dirname(bundlePath));
    execFileSync('git', ['-C', tmpBare, 'bundle', 'create', bundlePath, ...refNames], { stdio: 'ignore' });
    fs.chmodSync(bundlePath, FILE_MODE);
  } finally {
    fs.rmSync(tmpBare, { recursive: true, force: true });
  }
}

function loadFixtureDoc(suiteDir, fixtureId) {
  validateFixtureId(fixtureId);
  const file = assertInside(suiteDir, path.join(suiteDir, 'fixtures', fixtureId, 'fixture.json'));
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Check out a frozen code fixture round from its offline bundle into a clean directory (no expected.json). */
export function checkoutCodeRound(suiteDir, fixtureId, roundNo, destDir) {
  const fixture = loadFixtureDoc(suiteDir, fixtureId);
  const bundlePath = assertInside(suiteDir, path.join(suiteDir, fixture.bundlePath));
  if (!fs.existsSync(bundlePath)) throw new Error(`missing frozen code bundle for ${fixtureId}: ${bundlePath}`);
  ensurePrivateDir(destDir);
  execFileSync('git', ['init', '-q', destDir]);
  execFileSync('git', ['-C', destDir, 'config', 'user.email', 'replay@example.com']);
  execFileSync('git', ['-C', destDir, 'config', 'user.name', 'Replay']);
  const roundRef = `refs/fixtures/${fixtureId}/round-${roundNo}`;
  const fetchSpecs = [`${roundRef}:refs/fixtures/head`];
  const hasPrev = roundNo > 1 && fixture.rounds.some(r => r.round === roundNo - 1);
  if (hasPrev) {
    fetchSpecs.push(`refs/fixtures/${fixtureId}/round-${roundNo - 1}:refs/fixtures/prev`);
  }
  if (!fixture.emptyBase) {
    fetchSpecs.unshift(`refs/fixtures/${fixtureId}/base:refs/fixtures/base`);
  }
  execFileSync('git', ['-C', destDir, 'fetch', '-q', bundlePath, ...fetchSpecs]);
  execFileSync('git', ['-C', destDir, 'checkout', '-q', '--detach', 'refs/fixtures/head']);
  const prevTree = hasPrev
    ? execFileSync('git', ['-C', destDir, 'rev-parse', 'refs/fixtures/prev^{tree}'], { encoding: 'utf8' }).trim()
    : null;
  return { baseSha: fixture.baseSha, emptyBase: Boolean(fixture.emptyBase), round: fixture.rounds.find(r => r.round === roundNo), prevTree };
}

/**
 * Check out a frozen plan repository bundle and apply the same project-config and instruction-file
 * quarantine as review.mjs so disposable replay checkouts cannot execute project hooks.
 */
export function checkoutPlanRepo(suiteDir, fixtureId, destDir) {
  const fixture = loadFixtureDoc(suiteDir, fixtureId);
  if (!fixture.bundlePath) return null;
  const bundlePath = assertInside(suiteDir, path.join(suiteDir, fixture.bundlePath));
  if (!fs.existsSync(bundlePath)) {
    throw new Error(`missing frozen plan repository bundle for ${fixtureId}: ${bundlePath}`);
  }
  ensurePrivateDir(destDir);
  execFileSync('git', ['init', '-q', destDir]);
  const headRef = `refs/fixtures/${fixtureId}/repo-head`;
  execFileSync('git', ['-C', destDir, 'fetch', '-q', bundlePath, `${headRef}:refs/fixtures/repo-head`]);
  execFileSync('git', ['-C', destDir, 'checkout', '-q', '--detach', 'refs/fixtures/repo-head']);
  for (const name of AGENT_CONFIG) fs.rmSync(path.join(destDir, name), { recursive: true, force: true });
  quarantineInstructions(destDir);
  return destDir;
}

// ---------- relay directory resolution ----------

function resolvePlanAgentDirs(attemptDir, agents) {
  const roleCount = new Map();
  return (agents || []).map((ag) => {
    const role = ag.stage || 'primary';
    const k = roleCount.get(role) || 0;
    roleCount.set(role, k + 1);
    const suffix = role === 'primary' ? '' : `-${role}`;
    const name = k === 0 ? `relay${suffix}` : `relay${suffix}-fallback-${k}`;
    return { agent: ag, dir: attemptDir ? path.join(attemptDir, name) : null };
  });
}

function resolveCodeAttemptMetrics(runDirPath, attempt) {
  const bdir = attempt?.dir && fs.existsSync(path.join(runDirPath, attempt.dir, 'backend'))
    ? path.join(runDirPath, attempt.dir, 'backend')
    : (attempt?.backend?.dir && fs.existsSync(attempt.backend.dir) ? attempt.backend.dir : null);
  const brun = bdir ? readJsonIfExists(path.join(bdir, 'run.json')) : null;
  const failoverIdxByStage = new Map();
  const stageMetrics = [];
  for (const ag of attempt?.agents || []) {
    let stageDir = null;
    if (ag.supersededByFailover) {
      const idx = failoverIdxByStage.get(ag.stage) || 0;
      failoverIdxByStage.set(ag.stage, idx + 1);
      const fo = brun?.stages?.[ag.stage]?.failovers?.[idx];
      if (fo?.artifactDir && fs.existsSync(fo.artifactDir)) stageDir = fo.artifactDir;
    } else if (bdir) {
      const candidate = path.join(bdir, ag.stage);
      if (fs.existsSync(candidate)) stageDir = candidate;
    }
    const parsed = stageDir
      ? parseRelayUsage(ag.implementer, stageDir)
      : { usage: ag.usage || null, costUsd: num(ag.cost) ? ag.cost : null, partial: false, stepsStarted: null, stepsFinished: null };
    stageMetrics.push({
      attempt: attempt.attempt ?? null,
      stage: ag.stage,
      implementer: ag.implementer ?? null,
      model: ag.servedModel ?? ag.model ?? null,
      seconds: num(ag.seconds) ? ag.seconds : null,
      supersededByFailover: Boolean(ag.supersededByFailover),
      usage: parsed.usage,
      costUsd: parsed.costUsd,
      partial: parsed.partial,
      stepsStarted: parsed.stepsStarted,
      stepsFinished: parsed.stepsFinished,
    });
  }
  return { brun, stageMetrics };
}

function attemptWallSeconds(attempt) {
  if (attempt?.startedAt && attempt?.finishedAt) {
    const ms = Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt);
    if (Number.isFinite(ms) && ms >= 0) return Math.round(ms / 1000);
  }
  return num(attempt?.seconds) ? attempt.seconds : null;
}

// ---------- freezing ----------

function freezeCodeFixture({ home, outDir, entry }) {
  const id = validateFixtureId(entry.id);
  const runDirPath = path.join(home, 'runs', entry.runId);
  const run = JSON.parse(fs.readFileSync(path.join(runDirPath, 'run.json'), 'utf8'));
  if (run.kind !== 'code') throw new Error(`run ${entry.runId} is ${run.kind}, expected code`);
  const repoPath = entry.repoPath || run.code?.worktreeRoot;
  if (!repoPath || !fs.existsSync(repoPath)) throw new Error(`repoPath missing for ${id}: ${repoPath}`);
  const reviewedRounds = (run.rounds || []).filter(rd => rd.review);
  if (!reviewedRounds.length) throw new Error(`code run ${entry.runId} has no reviewed rounds`);

  const emptyBase = isEmptyTreeBase(repoPath, run.code.baseSha);
  const refs = emptyBase ? {} : { [`refs/fixtures/${id}/base`]: run.code.baseSha };
  const frozenRounds = [];
  const knownBlockers = [];
  const withdrawnUnanimousBlockers = [];
  const allExpectedFindings = [];

  for (const rd of reviewedRounds) {
    refs[`refs/fixtures/${id}/round-${rd.round}`] = rd.candidateCommit;
    const diffRange = `${run.code.baseSha}..${rd.candidateCommit}`;
    const diffText = execFileSync('git', ['-C', repoPath, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', diffRange], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const changedFiles = execFileSync('git', ['-C', repoPath, 'diff', '--name-only', diffRange], { encoding: 'utf8' }).split('\n').filter(Boolean);

    const allStageMetrics = [];
    let acceptedBrun = null;
    let totalAttemptWall = 0;
    let hasWall = false;
    const acceptedAttempt = rd.attempts?.find(a => a.attempt === rd.review?.attempt) || rd.attempts?.at(-1);
    for (const at of rd.attempts || []) {
      const w = attemptWallSeconds(at);
      if (num(w)) { totalAttemptWall += w; hasWall = true; }
      const { brun, stageMetrics } = resolveCodeAttemptMetrics(runDirPath, at);
      allStageMetrics.push(...stageMetrics);
      if (at === acceptedAttempt) acceptedBrun = brun;
    }

    const mMap = new Map((acceptedBrun?.stages?.main?.doc?.findings || []).map(f => [f.id, f]));
    const dMap = new Map((acceptedBrun?.stages?.debate?.doc?.verdicts || []).map(v => [v.id, v]));
    const fMap = new Map((acceptedBrun?.stages?.final?.doc?.findings || []).map(f => [f.id, f]));
    const ovMap = new Map((rd.verdict?.verdicts || []).map(v => [v.id, v]));

    for (const f of rd.review?.findings || []) {
      const ov = ovMap.get(f.id) || null;
      const mf = mMap.get(f.backendId);
      const dv = dMap.get(f.backendId);
      const ff = fMap.get(f.backendId);
      const escalatedByFinal = Boolean(mf && dv && ff && mf.severity === 'non-blocking' && dv.verdict === 'confirm' && ff.severity === 'blocking');
      const withdrawnByFinal = Boolean(mf && dv && ff && mf.severity === 'blocking' && dv.verdict === 'confirm' && ff.status === 'withdrawn');
      const rec = {
        round: rd.round, id: f.id, backendId: f.backendId, file: f.file, line_start: f.line_start, line_end: f.line_end,
        severity: f.severity, status: f.status, claim: f.claim,
        orchestratorVerdict: ov?.verdict ?? null, fixed: ov?.fixed === true, escalatedByFinal, withdrawnByFinal,
      };
      allExpectedFindings.push(rec);
      if (f.severity === 'blocking' && (ov?.verdict === 'confirm' || ov?.verdict === 'modify' || ov?.fixed === true)) knownBlockers.push(rec);
      if (withdrawnByFinal) withdrawnUnanimousBlockers.push(rec);
    }

    frozenRounds.push({
      round: rd.round,
      candidateCommit: rd.candidateCommit,
      diffBytes: Buffer.byteLength(diffText),
      changedFiles,
      attemptWallSeconds: hasWall ? totalAttemptWall : null,
      shortCircuitedFinal: Boolean(acceptedBrun?.stages?.final?.shortCircuited),
      stages: allStageMetrics,
    });
  }

  const bundleRel = path.posix.join('snapshots', `${id}.bundle`);
  createOfflineBundle(repoPath, refs, assertInside(outDir, path.join(outDir, bundleRel)));

  const fixDir = assertInside(outDir, path.join(outDir, 'fixtures', id));
  ensurePrivateDir(fixDir);
  const runWallSec = run.createdAt && run.finishedAt ? Math.round((Date.parse(run.finishedAt) - Date.parse(run.createdAt)) / 1000) : null;
  const fixtureDoc = {
    id, kind: 'code', runId: entry.runId, label: entry.label || id, tags: entry.tags || [],
    createdAt: run.createdAt ?? null, seat: run.seat ?? null, outcome: run.outcome ?? null,
    baseSha: run.code.baseSha, emptyBase, bundlePath: bundleRel, runWallSeconds: runWallSec,
    orchestratorUsage: run.orchestratorUsage ?? null, rounds: frozenRounds,
  };
  const expectedDoc = { id, kind: 'code', runId: entry.runId, outcome: run.outcome ?? null, knownBlockers, withdrawnUnanimousBlockers, findings: allExpectedFindings };
  writePrivateJson(path.join(fixDir, 'fixture.json'), fixtureDoc);
  writePrivateJson(path.join(fixDir, 'expected.json'), expectedDoc);
  return fixtureDoc;
}

function freezePlanFixture({ home, outDir, entry }) {
  const id = validateFixtureId(entry.id);
  const runDirPath = path.join(home, 'runs', entry.runId);
  const run = JSON.parse(fs.readFileSync(path.join(runDirPath, 'run.json'), 'utf8'));
  if (run.kind !== 'plan') throw new Error(`run ${entry.runId} is ${run.kind}, expected plan`);
  const reviewedRounds = (run.rounds || []).filter(rd => rd.review);
  if (!reviewedRounds.length) throw new Error(`plan run ${entry.runId} has no reviewed rounds`);

  const fixDir = assertInside(outDir, path.join(outDir, 'fixtures', id));
  ensurePrivateDir(fixDir);

  let bundleRel = null;
  const repoPath = entry.repoPath || (run.cwd && fs.existsSync(run.cwd) ? run.cwd : null);
  if (entry.repoPath && !isGitRepo(entry.repoPath)) {
    throw new Error(`declared repoPath for plan fixture ${id} is not a Git repository: ${entry.repoPath}`);
  }
  if (repoPath && isGitRepo(repoPath)) {
    const head = execFileSync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    bundleRel = path.posix.join('snapshots', `${id}.bundle`);
    createOfflineBundle(repoPath, { [`refs/fixtures/${id}/repo-head`]: head }, assertInside(outDir, path.join(outDir, bundleRel)));
  }

  const frozenRounds = [];
  const knownBlockers = [];
  const allExpectedFindings = [];
  const historyRounds = [];

  for (const rd of reviewedRounds) {
    const roundSubdir = assertInside(fixDir, path.join(fixDir, 'rounds', `round-${rd.round}`));
    ensurePrivateDir(roundSubdir);
    const srcPlan = path.join(runDirPath, rd.planPath || path.join(`round-${rd.round}`, 'plan.md'));
    const planText = fs.existsSync(srcPlan) ? fs.readFileSync(srcPlan, 'utf8') : '';
    writePrivateFile(path.join(roundSubdir, 'plan.md'), planText);
    if (rd.revisedPath) {
      const srcRev = path.join(runDirPath, rd.revisedPath);
      if (fs.existsSync(srcRev)) writePrivateFile(path.join(roundSubdir, 'plan-revised.md'), fs.readFileSync(srcRev, 'utf8'));
    }

    const agents = [];
    let totalAttemptWall = 0;
    let hasWall = false;
    for (const at of rd.attempts || []) {
      const w = attemptWallSeconds(at);
      if (num(w)) { totalAttemptWall += w; hasWall = true; }
      const attemptDir = at.dir ? path.join(runDirPath, at.dir) : null;
      for (const { agent: ag, dir: relayDir } of resolvePlanAgentDirs(attemptDir, at.agents)) {
        const parsed = relayDir && fs.existsSync(relayDir)
          ? parseRelayUsage(ag.implementer, relayDir)
          : { usage: ag.usage || null, costUsd: num(ag.cost) ? ag.cost : null, partial: false, stepsStarted: null, stepsFinished: null };
        agents.push({
          attempt: at.attempt ?? null, stage: ag.stage, implementer: ag.implementer ?? null,
          model: ag.servedModel ?? ag.model ?? null, seconds: num(ag.seconds) ? ag.seconds : null,
          supersededByFailover: Boolean(ag.supersededByFailover),
          usage: parsed.usage, costUsd: parsed.costUsd, partial: parsed.partial,
          stepsStarted: parsed.stepsStarted, stepsFinished: parsed.stepsFinished,
        });
      }
    }
    for (const jat of rd.judge?.attempts || []) {
      const w = attemptWallSeconds(jat);
      if (num(w)) { totalAttemptWall += w; hasWall = true; }
      const jDir = jat.dir ? path.join(runDirPath, jat.dir) : null;
      for (const ag of jat.agents || []) {
        const relayDir = jDir ? path.join(jDir, 'relay') : null;
        const parsed = relayDir && !ag.supersededByFailover && fs.existsSync(relayDir)
          ? parseRelayUsage(ag.implementer, relayDir)
          : { usage: ag.usage || null, costUsd: num(ag.cost) ? ag.cost : null, partial: false, stepsStarted: null, stepsFinished: null };
        agents.push({
          attempt: jat.attempt ?? null, stage: 'judge', implementer: ag.implementer ?? null,
          model: ag.servedModel ?? ag.model ?? null, seconds: num(ag.seconds) ? ag.seconds : null,
          supersededByFailover: Boolean(ag.supersededByFailover),
          usage: parsed.usage, costUsd: parsed.costUsd, partial: parsed.partial,
          stepsStarted: parsed.stepsStarted, stepsFinished: parsed.stepsFinished,
        });
      }
    }

    const ovMap = new Map((rd.verdict?.verdicts || []).map(v => [v.id, v]));
    for (const f of rd.review?.findings || []) {
      const ov = ovMap.get(f.id) || null;
      const rec = { round: rd.round, id: f.id, where: f.where ?? null, severity: f.severity, claim: f.claim, orchestratorVerdict: ov?.verdict ?? null };
      allExpectedFindings.push(rec);
      if (f.severity === 'blocking' && (ov?.verdict === 'confirm' || ov?.verdict === 'modify')) knownBlockers.push(rec);
    }

    frozenRounds.push({
      round: rd.round,
      planPath: path.posix.join('rounds', `round-${rd.round}`, 'plan.md'),
      planBytes: Buffer.byteLength(planText),
      rating: rd.review?.rating ?? null,
      attemptWallSeconds: hasWall ? totalAttemptWall : null,
      agents,
      priorRounds: historyRounds.map(r => structuredClone(r)),
    });

    historyRounds.push({
      round: rd.round,
      planDigest: rd.planDigest ?? null,
      revisedDigest: rd.revisedDigest ?? null,
      review: {
        rating: rd.review?.rating ?? null,
        summary: rd.review?.summary ?? '',
        findings: rd.review?.findings || [],
        assumptions: rd.review?.assumptions || [],
        contests: rd.review?.contests || [],
      },
      verdict: rd.verdict ? {
        verdicts: rd.verdict.verdicts || [],
        contest_rulings: rd.verdict.contest_rulings || [],
        assumptions: rd.verdict.assumptions || [],
        missed: rd.verdict.missed || [],
        ...(rd.verdict.judge_rulings ? { judge_rulings: rd.verdict.judge_rulings } : {}),
      } : null,
      ...(rd.judge?.report ? { judge: { report: rd.judge.report } } : {}),
    });
  }

  const runWallSec = run.createdAt && run.finishedAt ? Math.round((Date.parse(run.finishedAt) - Date.parse(run.createdAt)) / 1000) : null;
  const fixtureDoc = {
    id, kind: 'plan', runId: entry.runId, label: entry.label || id, tags: entry.tags || [],
    createdAt: run.createdAt ?? null, seat: run.seat ?? null, outcome: run.outcome ?? null,
    bundlePath: bundleRel, runWallSeconds: runWallSec,
    orchestratorUsage: run.orchestratorUsage ?? null, rounds: frozenRounds,
  };
  const expectedDoc = { id, kind: 'plan', runId: entry.runId, outcome: run.outcome ?? null, ratings: frozenRounds.map(r => r.rating), knownBlockers, findings: allExpectedFindings };
  writePrivateJson(path.join(fixDir, 'fixture.json'), fixtureDoc);
  writePrivateJson(path.join(fixDir, 'expected.json'), expectedDoc);
  return fixtureDoc;
}

export function freezeSuite({ home = debateHome(), outDir, manifest }) {
  if (!Array.isArray(manifest) || !manifest.length) throw new Error('manifest must be a non-empty array');
  const seenIds = new Set();
  for (const entry of manifest) {
    const id = validateFixtureId(entry?.id);
    if (seenIds.has(id)) throw new Error(`duplicate fixture id in manifest: ${id}`);
    seenIds.add(id);
  }
  ensurePrivateDir(outDir);
  const fixtures = [];
  for (const entry of manifest) {
    const doc = entry.kind === 'code'
      ? freezeCodeFixture({ home, outDir, entry })
      : freezePlanFixture({ home, outDir, entry });
    fixtures.push({ id: doc.id, kind: doc.kind, runId: doc.runId, label: doc.label, tags: doc.tags, rounds: doc.rounds.length });
  }
  const suite = { schema: 'cross-debate.benchmark-suite.v1', frozenAt: new Date().toISOString(), fixtures };
  writePrivateJson(path.join(outDir, 'suite.json'), suite);
  return suite;
}

// ---------- analysis ----------

function aggregateCohort(fixtures) {
  const runElapsed = [], roundWall = [];
  const reviewerInputs = [], reviewerCacheRead = [], reviewerCacheWrite = [], reviewerOutputs = [], reviewerCosts = [];
  const orchInputs = [], orchOutputs = [];
  const stageTokens = {}, stageSeconds = {};
  let round1Input = 0, round2PlusInput = 0, partialStepFinishAgents = 0, totalAgents = 0;

  for (const fix of fixtures) {
    if (num(fix.runWallSeconds)) runElapsed.push(fix.runWallSeconds);
    if (fix.orchestratorUsage) {
      if (num(fix.orchestratorUsage.input)) orchInputs.push(fix.orchestratorUsage.input);
      if (num(fix.orchestratorUsage.output)) orchOutputs.push(fix.orchestratorUsage.output);
    }
    for (const rd of fix.rounds || []) {
      if (num(rd.attemptWallSeconds)) roundWall.push(rd.attemptWallSeconds);
      const agents = rd.stages || rd.agents || [];
      let roundIn = 0, roundCr = 0, roundCw = 0, roundOut = 0, roundCost = 0;
      let hasIn = false, hasCr = false, hasCw = false, hasOut = false, hasCost = false;
      for (const ag of agents) {
        totalAgents += 1;
        if (ag.partial) partialStepFinishAgents += 1;
        if (num(ag.seconds)) stageSeconds[ag.stage] = (stageSeconds[ag.stage] || 0) + ag.seconds;
        if (ag.usage) {
          if (num(ag.usage.input)) { roundIn += ag.usage.input; hasIn = true; stageTokens[ag.stage] = (stageTokens[ag.stage] || 0) + ag.usage.input; }
          if (num(ag.usage.cacheRead)) { roundCr += ag.usage.cacheRead; hasCr = true; }
          if (num(ag.usage.cacheWrite)) { roundCw += ag.usage.cacheWrite; hasCw = true; }
          if (num(ag.usage.output)) { roundOut += ag.usage.output; hasOut = true; }
        }
        if (num(ag.costUsd)) { roundCost += ag.costUsd; hasCost = true; }
      }
      if (hasIn) {
        reviewerInputs.push(roundIn);
        if (rd.round === 1) round1Input += roundIn; else round2PlusInput += roundIn;
      }
      if (hasCr) reviewerCacheRead.push(roundCr);
      if (hasCw) reviewerCacheWrite.push(roundCw);
      if (hasOut) reviewerOutputs.push(roundOut);
      if (hasCost) reviewerCosts.push(roundCost);
    }
  }

  const totalIn = round1Input + round2PlusInput;
  return {
    fixtures: fixtures.length,
    rounds: fixtures.reduce((n, f) => n + f.rounds.length, 0),
    agents: totalAgents,
    partialStepFinishAgents,
    runElapsedSeconds: summarize(runElapsed),
    roundWallSeconds: summarize(roundWall),
    reviewerTokens: {
      input: summarize(reviewerInputs),
      cacheRead: summarize(reviewerCacheRead),
      cacheWrite: summarize(reviewerCacheWrite),
      output: summarize(reviewerOutputs),
      costUsd: summarize(reviewerCosts),
    },
    multiRoundInputSharePct: totalIn ? round2((round2PlusInput / totalIn) * 100) : null,
    stageInputTokens: stageTokens,
    stageSeconds,
    orchestratorNonAdditive: { input: summarize(orchInputs), output: summarize(orchOutputs) },
  };
}

export function analyzeSuite(suiteDir) {
  const suite = JSON.parse(fs.readFileSync(path.join(suiteDir, 'suite.json'), 'utf8'));
  const loaded = suite.fixtures.map(f => loadFixtureDoc(suiteDir, f.id));
  return {
    schema: 'cross-debate.benchmark-analysis.v1',
    suiteDir,
    frozenAt: suite.frozenAt,
    code: aggregateCohort(loaded.filter(f => f.kind === 'code')),
    plan: aggregateCohort(loaded.filter(f => f.kind === 'plan')),
  };
}

export function renderAnalysisMarkdown(analysis) {
  const fmt = v => (v === null || v === undefined ? 'n/a' : String(v));
  const block = (title, c) => [
    `## ${title}`,
    '',
    `- Fixtures: ${c.fixtures} (${c.rounds} rounds, ${c.agents} agent records)`,
    `- Run wall elapsed (s): median ${fmt(c.runElapsedSeconds.median)}, p90 ${fmt(c.runElapsedSeconds.p90)}`,
    `- Round reviewer wall (s): median ${fmt(c.roundWallSeconds.median)}, p90 ${fmt(c.roundWallSeconds.p90)}`,
    `- Reviewer input tokens: total ${fmt(c.reviewerTokens.input.total)}, median/round ${fmt(c.reviewerTokens.input.median)}, p90/round ${fmt(c.reviewerTokens.input.p90)}`,
    `- Reviewer cache read / write / output: ${fmt(c.reviewerTokens.cacheRead.total)} / ${fmt(c.reviewerTokens.cacheWrite.total)} / ${fmt(c.reviewerTokens.output.total)}`,
    `- Multi-round (R2-3) input token share: ${fmt(c.multiRoundInputSharePct)}%`,
    `- Partial lower bound (OpenCode omitted final step_finish): ${c.partialStepFinishAgents} agent(s)${c.partialStepFinishAgents > 0 ? ' — do not promote tuning on partial-step token deltas alone' : ''}`,
    `- Orchestrator (separate, non-additive): input total ${fmt(c.orchestratorNonAdditive.input.total)}, output total ${fmt(c.orchestratorNonAdditive.output.total)}`,
    '',
  ].join('\n');
  return `# Benchmark Suite Analysis\n\n${block('Code Baseline', analysis.code)}${block('Plan Baseline', analysis.plan)}`;
}

// ---------- defect matching (1-to-1) ----------

function tokenizeText(str) {
  const stop = new Set(['that', 'this', 'with', 'from', 'when', 'only', 'does', 'into', 'have', 'will', 'must', 'should', 'could', 'would', 'their', 'there', 'where', 'which', 'about', 'after', 'before', 'without']);
  return new Set(
    String(str || '')
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 4 && !stop.has(w)),
  );
}

function tokenSimilarity(aText, bText) {
  const a = tokenizeText(aText);
  const b = tokenizeText(bText);
  if (!a.size || !b.size) return { shared: 0, jaccard: 0 };
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  const union = a.size + b.size - shared;
  return { shared, jaccard: union ? shared / union : 0 };
}

/** 1-to-1 greedy code blocker matching: each replay finding can satisfy at most one expected blocker. */
export function matchCodeBlockers(expectedBlockers, findings) {
  const candidates = (findings || [])
    .map((f, idx) => ({ f, idx }))
    .filter(({ f }) => f.severity === 'blocking' && f.status !== 'withdrawn');
  const used = new Set();
  let matched = 0;
  for (const exp of expectedBlockers || []) {
    let bestIdx = -1;
    let bestScore = Infinity;
    for (const { f, idx } of candidates) {
      if (used.has(idx)) continue;
      if (exp.file && f.file !== exp.file) continue;
      if (num(exp.line_start) && num(f.line_start)) {
        const dist = Math.abs(f.line_start - exp.line_start);
        if (dist <= 40 && dist < bestScore) { bestScore = dist; bestIdx = idx; }
      } else {
        const sim = tokenSimilarity(exp.claim, f.claim);
        if ((sim.shared >= 2 || sim.jaccard >= 0.35) && (1 - sim.jaccard) < bestScore) {
          bestScore = 1 - sim.jaccard;
          bestIdx = idx;
        }
      }
    }
    if (bestIdx !== -1) { used.add(bestIdx); matched += 1; }
  }
  return matched;
}

/** 1-to-1 greedy plan blocker matching by location/claim token overlap (never count-only). */
export function matchPlanBlockers(expectedBlockers, findings) {
  const candidates = (findings || [])
    .map((f, idx) => ({ f, idx }))
    .filter(({ f }) => f.severity === 'blocking');
  const used = new Set();
  let matched = 0;
  for (const exp of expectedBlockers || []) {
    const expText = `${exp.where || ''} ${exp.claim || ''}`;
    let bestIdx = -1;
    let bestSim = 0;
    for (const { f, idx } of candidates) {
      if (used.has(idx)) continue;
      const sim = tokenSimilarity(expText, `${f.where || ''} ${f.claim || ''}`);
      if ((sim.shared >= 2 || sim.jaccard >= 0.35) && sim.jaccard > bestSim) {
        bestSim = sim.jaccard;
        bestIdx = idx;
      }
    }
    if (bestIdx !== -1) { used.add(bestIdx); matched += 1; }
  }
  return matched;
}

// ---------- paired replay ----------

export function buildTrialSchedule(items, { repeats = 1, alternate = true } = {}) {
  const schedule = [];
  for (let rep = 1; rep <= repeats; rep++) {
    items.forEach((item, idx) => {
      const flip = alternate && ((idx + (rep - 1)) % 2 === 1);
      schedule.push({ ...item, repeat: rep, order: flip ? ['variant', 'baseline'] : ['baseline', 'variant'] });
    });
  }
  return schedule;
}

function trialKey(r) {
  return `${r.fixtureId}::${r.round}::${r.repeat ?? 1}`;
}

export function compareReplayResults({ baseline, variant }) {
  const compareCohort = (baseRows, varRows, matchMode) => {
    const bMap = new Map(baseRows.map(r => [trialKey(r), r]));
    const vMap = new Map(varRows.map(r => [trialKey(r), r]));
    const allKeys = [...new Set([...bMap.keys(), ...vMap.keys()])];

    const validPairs = [];
    let excludedPairs = 0;
    for (const key of allKeys) {
      const b = bMap.get(key);
      const v = vMap.get(key);
      if (!b || !v || b.invalidOutput || v.invalidOutput) {
        excludedPairs += 1;
        continue;
      }
      validPairs.push([b, v]);
    }

    const elapsedPairs = validPairs.filter(([b, v]) => num(b.elapsedSec) && num(v.elapsedSec));
    const inPairs = validPairs.filter(([b, v]) => num(b.inputTokens) && num(v.inputTokens));
    const outPairs = validPairs.filter(([b, v]) => num(b.outputTokens) && num(v.outputTokens));

    const bElapsed = summarize(elapsedPairs.map(([b]) => b.elapsedSec));
    const vElapsed = summarize(elapsedPairs.map(([, v]) => v.elapsedSec));
    const bIn = summarize(inPairs.map(([b]) => b.inputTokens));
    const vIn = summarize(inPairs.map(([, v]) => v.inputTokens));
    const bOut = summarize(outPairs.map(([b]) => b.outputTokens));
    const vOut = summarize(outPairs.map(([, v]) => v.outputTokens));

    const bMatched = baseRows.reduce((s, r) => s + (r.invalidOutput ? 0 : (r.blockersMatched || 0)), 0);
    const bExpected = baseRows.reduce((s, r) => s + (r.blockersExpected || 0), 0);
    const vMatched = varRows.reduce((s, r) => s + (r.invalidOutput ? 0 : (r.blockersMatched || 0)), 0);
    const vExpected = varRows.reduce((s, r) => s + (r.blockersExpected || 0), 0);
    const partialBase = baseRows.reduce((s, r) => s + (r.partialSteps || 0), 0);
    const partialVar = varRows.reduce((s, r) => s + (r.partialSteps || 0), 0);

    return {
      trials: { baseline: baseRows.length, variant: varRows.length, pairedValid: validPairs.length, excludedPairs },
      elapsedSeconds: { baseline: bElapsed, variant: vElapsed },
      elapsedDeltaPct: deltaPct(bElapsed.median, vElapsed.median),
      inputTokens: { baseline: bIn, variant: vIn, pairedCount: inPairs.length },
      inputTokenDeltaPct: deltaPct(bIn.total, vIn.total),
      outputTokens: { baseline: bOut, variant: vOut, pairedCount: outPairs.length },
      outputTokenDeltaPct: deltaPct(bOut.total, vOut.total),
      blockerMatchMode: matchMode,
      blockerRecallBaseline: bExpected ? round2(bMatched / bExpected) : null,
      blockerRecallVariant: vExpected ? round2(vMatched / vExpected) : null,
      reliability: {
        baselineInvalid: baseRows.filter(r => r.invalidOutput).length,
        variantInvalid: varRows.filter(r => r.invalidOutput).length,
        baselineRetries: baseRows.reduce((s, r) => s + (r.retries || 0), 0),
        variantRetries: varRows.reduce((s, r) => s + (r.retries || 0), 0),
        baselineFailovers: baseRows.reduce((s, r) => s + (r.failovers || 0), 0),
        variantFailovers: varRows.reduce((s, r) => s + (r.failovers || 0), 0),
      },
      partialStepFinishAgents: { baseline: partialBase, variant: partialVar },
      partialTokenWarning: partialBase > 0 || partialVar > 0,
    };
  };
  return {
    schema: 'cross-debate.benchmark-comparison.v1',
    code: compareCohort(baseline.code || [], variant.code || [], 'file-line-1to1'),
    plan: compareCohort(baseline.plan || [], variant.plan || [], 'token-overlap-1to1'),
  };
}

export function renderComparisonMarkdown(comparison, { baselineName = 'baseline', variantName = 'variant' } = {}) {
  const fmt = v => (v === null || v === undefined ? 'n/a' : String(v));
  const section = (title, c) => [
    `## ${title} (${baselineName} vs ${variantName})`,
    '',
    `- Trials: ${c.trials.baseline} baseline / ${c.trials.variant} variant (paired valid: ${c.trials.pairedValid}, excluded: ${c.trials.excludedPairs})`,
    `- Median elapsed (s, paired): ${fmt(c.elapsedSeconds.baseline.median)} -> ${fmt(c.elapsedSeconds.variant.median)} (${fmt(c.elapsedDeltaPct)}%)`,
    `- Reviewer input tokens (paired total): ${fmt(c.inputTokens.baseline.total)} -> ${fmt(c.inputTokens.variant.total)} (${fmt(c.inputTokenDeltaPct)}%)`,
    `- Reviewer output tokens (paired total): ${fmt(c.outputTokens.baseline.total)} -> ${fmt(c.outputTokens.variant.total)} (${fmt(c.outputTokenDeltaPct)}%)`,
    `- Known blocker recall (${c.blockerMatchMode}): ${fmt(c.blockerRecallBaseline)} -> ${fmt(c.blockerRecallVariant)}`,
    `- Invalid outputs / retries / failovers (variant): ${c.reliability.variantInvalid} / ${c.reliability.variantRetries} / ${c.reliability.variantFailovers}`,
    `- OpenCode partial lower-bound warning: ${c.partialTokenWarning ? 'YES — do not promote on partial-step token deltas alone' : 'none'}`,
    '',
  ].join('\n');
  return `# Replay Comparison\n\n${section('Code', comparison.code)}${section('Plan', comparison.plan)}`;
}

function loadSpec(raw) {
  if (!raw) return { name: 'baseline', env: {}, settings: {}, extraArgs: [] };
  if (fs.existsSync(raw)) return JSON.parse(fs.readFileSync(raw, 'utf8'));
  return JSON.parse(raw);
}

function sumRelayDirs(entries) {
  let inputTokens = 0, outputTokens = 0, hasInput = false, hasOutput = false, partialSteps = 0;
  for (const { implementer, dir } of entries) {
    if (!implementer || !dir || !fs.existsSync(dir)) continue;
    const parsed = parseRelayUsage(implementer, dir);
    if (num(parsed.usage?.input)) { inputTokens += parsed.usage.input; hasInput = true; }
    if (num(parsed.usage?.output)) { outputTokens += parsed.usage.output; hasOutput = true; }
    if (parsed.partial) partialSteps += 1;
  }
  return { inputTokens: hasInput ? inputTokens : null, outputTokens: hasOutput ? outputTokens : null, partialSteps };
}

function seedPriorPlanRun({ homeDir, seat, session, cwd, planFile, timeout, priorRounds }) {
  const runId = crypto.randomUUID();
  const now = nowIso();
  const runRoot = path.join(homeDir, 'runs', runId);
  ensurePrivateDir(runRoot);
  const rounds = priorRounds.map((pr) => ({
    round: pr.round,
    planDigest: pr.planDigest ?? null,
    planPath: path.join(`round-${pr.round}`, 'plan.md'),
    attempts: [],
    review: pr.review,
    verdict: pr.verdict,
    revisedDigest: pr.revisedDigest ?? null,
    revisedPath: null,
    ratingValid: false,
    next: 'continue',
    stopReason: null,
    warnings: [],
    ...(pr.judge ? { judge: pr.judge } : {}),
  }));
  writePrivateJson(path.join(runRoot, 'run.json'), {
    schema: RUN_SCHEMA,
    kind: 'plan',
    runId,
    seat,
    sessionId: session,
    sessionKey: sessionKey(seat, session),
    cwd,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    status: 'continue',
    stopReason: null,
    outcome: null,
    retryUsed: false,
    timeout,
    rounds,
    warnings: [],
    preflight: null,
    judgeRetryUsed: false,
    plan: { sourcePath: planFile, origin: 'file', firstFinishedAt: null, receipt: null, finalBody: null },
  });
  return runId;
}

function runCodeTrial({ suiteDir, item, spec, trialOut, timeout, cliPath }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-replay-code-'));
  const homeDir = path.join(workDir, 'home');
  const checkoutDir = path.join(workDir, 'checkout');
  try {
    ensurePrivateDir(homeDir);
    if (spec.settings && Object.keys(spec.settings).length) {
      writePrivateJson(path.join(homeDir, 'settings.json'), spec.settings);
    }
    const { baseSha, prevTree } = checkoutCodeRound(suiteDir, item.fixtureId, item.round, checkoutDir);
    if (fs.existsSync(path.join(checkoutDir, 'expected.json'))) throw new Error('expected.json leaked into reviewer checkout');
    const expected = JSON.parse(fs.readFileSync(assertInside(suiteDir, path.join(suiteDir, 'fixtures', item.fixtureId, 'expected.json')), 'utf8'));
    const incEnv = spec.env?.DEBATE_INCREMENTAL_CODE_REVIEW;
    const incEnabled = incEnv !== undefined && incEnv !== ''
      ? (incEnv === '1' || incEnv === 'true')
      : spec.settings?.incrementalCodeReview === true;
    const incArgs = [];
    let carriedBlockers = [];
    if (incEnabled && item.round > 1 && prevTree) {
      const priorFindings = (expected.findings || []).filter(f => f.round < item.round);
      carriedBlockers = priorFindings
        .filter(f => f.severity === 'blocking' && (f.orchestratorVerdict === 'confirm' || f.orchestratorVerdict === 'modify') && f.fixed !== true)
        .map(f => ({
          id: f.id, originRound: f.round, file: f.file, line_start: f.line_start, line_end: f.line_end,
          claim: f.claim, evidence: '', recommendation: '',
        }));
      const byRound = new Map();
      for (const f of priorFindings) {
        if (!byRound.has(f.round)) byRound.set(f.round, []);
        byRound.get(f.round).push({
          id: f.id, severity: f.severity, status: f.status, file: f.file,
          line_start: f.line_start, line_end: f.line_end, claim: f.claim,
          ...(f.orchestratorVerdict ? { verdict: f.orchestratorVerdict, fixed: f.fixed === true } : {}),
        });
      }
      const priorDoc = {
        schema: 'debate-review.prior-rounds.v1',
        round: item.round,
        baseSha,
        prevTree,
        prevCoverageComplete: true,
        carriedBlockers,
        rounds: [...byRound.entries()].sort((a, b) => a[0] - b[0]).map(([round, findings]) => ({ round, findings })),
      };
      const priorPath = path.join(workDir, 'prior-rounds.json');
      writePrivateJson(priorPath, priorDoc);
      incArgs.push('--prev-tree', prevTree, '--prior-rounds', priorPath);
    }
    const args = [cliPath, 'review', '--local', '--repo-dir', checkoutDir, '--base', baseSha, '--out-dir', trialOut, '--timeout', timeout, ...incArgs, ...(spec.extraArgs || [])];
    const started = Date.now();
    const proc = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, DEBATE_HOME: homeDir, ...(spec.env || {}) },
    });
    const elapsedSec = round2((Date.now() - started) / 1000);
    const runLog = readJsonIfExists(path.join(trialOut, 'run.json'));
    const relayDirs = [];
    for (const [stage, st] of Object.entries(runLog?.stages || {})) {
      for (const fo of st?.failovers || []) {
        if (fo?.artifactDir && fo?.fromImplementer) relayDirs.push({ implementer: fo.fromImplementer, dir: fo.artifactDir });
      }
      if (st?.shortCircuited) continue;
      if (st?.who?.implementer) relayDirs.push({ implementer: st.who.implementer, dir: path.join(trialOut, stage) });
    }
    const totals = sumRelayDirs(relayDirs);
    const roundBlockers = (expected.knownBlockers || []).filter(b => b.round === item.round);
    const carriedById = new Map(carriedBlockers.map(b => [b.id, b]));
    const stillPresentCarried = (runLog?.stages?.final?.doc?.prior_blockers || [])
      .filter(p => p?.status === 'still_present' && carriedById.has(p.id))
      .map(p => {
        const b = carriedById.get(p.id);
        return { severity: 'blocking', status: 'agreed', file: b.file, line_start: b.line_start, claim: b.claim };
      });
    const finalFindings = [...(runLog?.stages?.final?.doc?.findings || []), ...stillPresentCarried];
    return {
      fixtureId: item.fixtureId, round: item.round, repeat: item.repeat, arm: spec.name,
      exitCode: proc.status, elapsedSec,
      inputTokens: totals.inputTokens, outputTokens: totals.outputTokens,
      blockersExpected: roundBlockers.length, blockersMatched: matchCodeBlockers(roundBlockers, finalFindings),
      invalidOutput: proc.status !== 0 || !runLog?.stages?.final?.doc,
      retries: 0, failovers: runLog?.failovers?.length || 0, partialSteps: totals.partialSteps,
      ...(runLog?.incremental ? { incrementalActive: Boolean(runLog.incremental.active), incrementalFallback: runLog.incremental.fallbackReason ?? null } : {}),
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function runPlanTrial({ suiteDir, item, spec, trialOut, timeout, cliPath }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-replay-plan-'));
  const homeDir = path.join(trialOut, 'debate-home');
  const checkoutDir = path.join(workDir, 'checkout');
  try {
    ensurePrivateDir(homeDir);
    if (spec.settings && Object.keys(spec.settings).length) {
      writePrivateJson(path.join(homeDir, 'settings.json'), spec.settings);
    }
    const fixture = loadFixtureDoc(suiteDir, item.fixtureId);
    const roundInfo = fixture.rounds.find(r => r.round === item.round);
    const cwd = checkoutPlanRepo(suiteDir, item.fixtureId, checkoutDir) || (ensurePrivateDir(checkoutDir), checkoutDir);
    if (fs.existsSync(path.join(cwd, 'expected.json'))) throw new Error('expected.json leaked into reviewer checkout');
    const planFile = path.join(workDir, 'plan.md');
    writePrivateFile(planFile, fs.readFileSync(assertInside(suiteDir, path.join(suiteDir, 'fixtures', item.fixtureId, roundInfo.planPath)), 'utf8'));
    const seat = spec.seat || fixture.seat || 'claude';
    const session = `replay-${item.fixtureId}-r${item.round}-rep${item.repeat}`;
    let args;
    if (item.round > 1 && Array.isArray(roundInfo.priorRounds) && roundInfo.priorRounds.length > 0) {
      const seededRunId = seedPriorPlanRun({ homeDir, seat, session, cwd, planFile, timeout, priorRounds: roundInfo.priorRounds });
      args = [cliPath, 'plan', 'review', '--run', seededRunId, '--plan', planFile, ...(spec.extraArgs || [])];
    } else {
      args = [cliPath, 'plan', 'review', '--new', '--seat', seat, '--session', session, '--cwd', cwd, '--plan', planFile, '--timeout', timeout, ...(spec.extraArgs || [])];
    }
    const started = Date.now();
    const proc = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, DEBATE_HOME: homeDir, ...(spec.env || {}) },
    });
    const elapsedSec = round2((Date.now() - started) / 1000);
    let doc = null;
    try { doc = JSON.parse(proc.stdout || ''); } catch { doc = null; }
    const attemptDir = doc?.artifacts?.attemptDir;
    const runJson = doc?.runId ? readJsonIfExists(path.join(homeDir, 'runs', doc.runId, 'run.json')) : null;
    const attempt = runJson?.rounds?.at(-1)?.attempts?.at(-1);
    const relayDirs = resolvePlanAgentDirs(attemptDir, attempt?.agents)
      .filter(({ dir }) => dir && fs.existsSync(dir))
      .map(({ agent, dir }) => ({ implementer: agent.implementer, dir }));
    const totals = sumRelayDirs(relayDirs);
    const expected = JSON.parse(fs.readFileSync(assertInside(suiteDir, path.join(suiteDir, 'fixtures', item.fixtureId, 'expected.json')), 'utf8'));
    const roundBlockers = (expected.knownBlockers || []).filter(b => b.round === item.round);
    const actualFindings = doc?.findings || [];
    return {
      fixtureId: item.fixtureId, round: item.round, repeat: item.repeat, arm: spec.name,
      exitCode: proc.status, elapsedSec, rating: doc?.rating ?? null,
      inputTokens: totals.inputTokens, outputTokens: totals.outputTokens,
      blockersExpected: roundBlockers.length, blockersMatched: matchPlanBlockers(roundBlockers, actualFindings),
      invalidOutput: proc.status !== 0 || doc?.runStatus !== 'awaiting_verdict',
      retries: 0, failovers: doc?.failovers?.length || 0, partialSteps: totals.partialSteps,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function runReplay({ suiteDir, outDir, baselineSpec, variantSpec, repeats = 1, minRound = 1, alternate = true, only = null, kindFilter = null, timeout = '30m', dryRun = false, cliPath = CLI }) {
  if (!Number.isInteger(repeats) || repeats < 1) {
    throw new Error(`repeats must be a positive integer (got ${JSON.stringify(repeats)})`);
  }
  if (!Number.isInteger(minRound) || minRound < 1) {
    throw new Error(`--min-round must be a positive integer (got ${JSON.stringify(minRound)})`);
  }
  const suite = JSON.parse(fs.readFileSync(path.join(suiteDir, 'suite.json'), 'utf8'));
  const seen = new Set();
  const items = [];
  for (const f of suite.fixtures) {
    const id = validateFixtureId(f.id);
    if (seen.has(id)) throw new Error(`duplicate fixture id in suite: ${id}`);
    seen.add(id);
    if (kindFilter && f.kind !== kindFilter) continue;
    if (only && !only.includes(id)) continue;
    const doc = loadFixtureDoc(suiteDir, id);
    for (const rd of doc.rounds) {
      if (rd.round < minRound) continue;
      items.push({ fixtureId: id, kind: f.kind, round: rd.round });
    }
  }
  const schedule = buildTrialSchedule(items, { repeats, alternate });
  if (dryRun) {
    const activeIds = new Set(items.map(i => i.fixtureId));
    for (const f of suite.fixtures.filter(x => activeIds.has(x.id))) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-dry-'));
      try {
        const firstRound = items.find(i => i.fixtureId === f.id)?.round ?? 1;
        if (f.kind === 'code') checkoutCodeRound(suiteDir, f.id, firstRound, tmp);
        else checkoutPlanRepo(suiteDir, f.id, tmp);
        if (fs.existsSync(path.join(tmp, 'expected.json'))) throw new Error(`expected.json leaked in ${f.id}`);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
    return { dryRun: true, baseline: describeSpec(baselineSpec), variant: describeSpec(variantSpec), schedule };
  }
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
    throw new Error(`replay output directory ${outDir} already exists and is not empty; pass a fresh --out directory`);
  }
  ensurePrivateDir(outDir);
  const results = { baseline: { code: [], plan: [] }, variant: { code: [], plan: [] } };
  for (const trial of schedule) {
    for (const arm of trial.order) {
      const spec = arm === 'baseline' ? baselineSpec : variantSpec;
      const trialOut = assertInside(outDir, path.join(outDir, `${trial.fixtureId}-r${trial.round}-rep${trial.repeat}-${arm}`));
      if (fs.existsSync(trialOut)) throw new Error(`trial output directory already exists: ${trialOut}`);
      ensurePrivateDir(trialOut);
      if (trial.kind === 'code') {
        results[arm].code.push(runCodeTrial({ suiteDir, item: trial, spec, trialOut, timeout, cliPath }));
      } else {
        results[arm].plan.push(runPlanTrial({ suiteDir, item: trial, spec, trialOut, timeout, cliPath }));
      }
    }
  }
  const comparison = compareReplayResults(results);
  const payload = { baseline: describeSpec(baselineSpec), variant: describeSpec(variantSpec), schedule, results, comparison };
  writePrivateJson(path.join(outDir, 'results.json'), payload);
  return payload;
}

// ---------- CLI ----------

function main(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return cmd ? 0 : 2; }
  const { flags } = parseArgs(argv.slice(1), {
    booleans: ['alternate', 'dryRun', 'help'],
    values: ['manifest', 'out', 'home', 'suite', 'results', 'format', 'variant', 'baseline', 'repeats', 'minRound', 'only', 'kind', 'timeout'],
  });
  if (flags.help) { process.stdout.write(HELP); return 0; }

  if (cmd === 'freeze') {
    if (!flags.manifest || !flags.out) throw new Error('freeze requires --manifest <json> and --out <dir>');
    const manifest = JSON.parse(fs.readFileSync(path.resolve(flags.manifest), 'utf8'));
    const suite = freezeSuite({ home: flags.home || debateHome(), outDir: path.resolve(flags.out), manifest });
    process.stdout.write(`${JSON.stringify(suite, null, 2)}\n`);
    return 0;
  }
  if (cmd === 'analyze') {
    if (flags.results) {
      const saved = JSON.parse(fs.readFileSync(path.resolve(flags.results), 'utf8'));
      const cmp = saved.comparison || compareReplayResults(saved.results);
      if (flags.format === 'markdown') process.stdout.write(renderComparisonMarkdown(cmp, { baselineName: saved.baseline?.name, variantName: saved.variant?.name }));
      else process.stdout.write(`${JSON.stringify(cmp, null, 2)}\n`);
      return 0;
    }
    if (!flags.suite) throw new Error('analyze requires --suite <dir> or --results <file>');
    const analysis = analyzeSuite(path.resolve(flags.suite));
    if (flags.format === 'markdown') process.stdout.write(renderAnalysisMarkdown(analysis));
    else process.stdout.write(`${JSON.stringify(analysis, null, 2)}\n`);
    return 0;
  }
  if (cmd === 'run') {
    if (!flags.suite || !flags.out || !flags.variant) throw new Error('run requires --suite <dir> --out <dir> --variant <json|file>');
    const res = runReplay({
      suiteDir: path.resolve(flags.suite),
      outDir: path.resolve(flags.out),
      baselineSpec: loadSpec(flags.baseline),
      variantSpec: loadSpec(flags.variant),
      repeats: flags.repeats !== undefined ? Number(flags.repeats) : 1,
      minRound: flags.minRound !== undefined ? Number(flags.minRound) : 1,
      alternate: Boolean(flags.alternate),
      only: flags.only ? flags.only.split(',').map(s => s.trim()).filter(Boolean) : null,
      kindFilter: flags.kind || null,
      timeout: flags.timeout || '30m',
      dryRun: Boolean(flags.dryRun),
    });
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  }
  throw new Error(`unknown subcommand: ${cmd}`);
}

if (isMainModule(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); }
  catch (e) { process.stderr.write(`replay-benchmark: ${e.message}\n`); process.exit(2); }
}
