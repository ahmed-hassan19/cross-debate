// Send a brief to an implementer through its delegate-skills relay, read-only, and get the JSON back.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { log } from './shell.mjs';
import {
  findScript, loadLaneConfig, readSettings, debateHome, nowIso, relaySupportsReadOnly,
  childEnv, cliCommand, laneDials, dialArgs, isolationArgs, isolationHint,
  extractJson as extractJsonDocument, writeJson,
} from './common.mjs';
import { failureDetails, isRateLimitedFailoverEligible, resolveFallbackChain } from './recovery.mjs';

// ---------- lanes ----------

/**
 * These project controls supplement checkout quarantine. Claude's also skips the user's CLAUDE.md. OpenCode 2.x
 * reviewers run isolated (isolationArgs), whose private server sets its own; 1.x still reads this one.
 */
const NO_PROJECT_INSTRUCTIONS = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1' };

function stripFallbacks(who) {
  return { implementer: who.implementer, lane: who.lane ?? null, dials: who.dials ? { ...who.dials } : {} };
}

function safeLaneToken(name) {
  return String(name || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}

function archiveRoleDir(srcDir, destDir) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.renameSync(srcDir, destDir);
  const resultPath = path.join(destDir, 'result.json');
  if (!fs.existsSync(resultPath)) return;
  try {
    const doc = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    let changed = false;
    for (const [key, value] of Object.entries(doc)) {
      if (key.endsWith('Path') && typeof value === 'string' && value.startsWith(srcDir + path.sep)) {
        doc[key] = path.join(destDir, path.relative(srcDir, value));
        changed = true;
      }
    }
    if (changed) writeJson(resultPath, doc);
  } catch { /* retain archived result.json as-is */ }
}

/**
 * Decide who plays a role. An explicit implementer wins; otherwise read the lane from the fleet config.
 * Returns { implementer, lane, dials } (plus `fallbacks` when configured in settings.json).
 * The lane resolves here, against the user's repository: the relay runs in the reviewed checkout, where a
 * project lane's trust record is absent and a reviewed change could carry its own lane config.
 */
export function resolveRole(role, { explicit, lane, cwd, globalOnly = false, home = debateHome() }) {
  if (explicit === 'opencode') throw new Error(`opencode needs a model, which only a lane supplies; bind it in a lane and pass --${role}-lane <lane> instead of --${role} opencode`);
  if (explicit) {
    const settings = readSettings(home);
    const fallbacks = resolveFallbackChain(cwd, null, { settings, primaryImplementer: explicit }).map(fb => ({
      implementer: fb.implementer,
      lane: fb.lane,
      dials: fb.dials,
    }));
    return { implementer: explicit, lane: null, dials: {}, ...(fallbacks.length ? { fallbacks } : {}) };
  }

  const config = loadLaneConfig(cwd);
  const entry = config.lanes && config.lanes[lane];
  if (!entry) {
    throw new Error(`lane "${lane}" is not configured. Run ${cliCommand('setup init')} in your own terminal (or setup lanes), or pass --${role} <implementer>`);
  }
  if (globalOnly && entry.source !== 'global') {
    throw new Error(`lane "${lane}" must use a global binding`);
  }
  // The relay's own trust check never runs because dials are passed explicitly, so it happens here.
  if (entry.source === 'project' && !config.projectTrusted) {
    throw new Error(`lane "${lane}" comes from an untrusted project config; trust it with delegate-setup or use a global lane`);
  }
  const settings = readSettings(home);
  const fallbacks = resolveFallbackChain(cwd, lane, { config, settings, primaryImplementer: entry.implementer }).map(fb => ({
    implementer: fb.implementer,
    lane: fb.lane,
    dials: fb.dials,
  }));
  return { implementer: entry.implementer, lane, dials: laneDials(entry), ...(fallbacks.length ? { fallbacks } : {}) };
}

// ---------- dispatch ----------

function runSingleCandidate({ role, who, brief, cwd, dir, timeout }) {
  const relay = findScript(`${who.implementer}-delegate`, 'relay.mjs');
  if (!relaySupportsReadOnly(relay)) {
    throw new Error(`${who.implementer}-delegate has no --read-only mode; choose another ${role} implementer`);
  }

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, brief);

  const args = [relay, '--brief', briefPath, '--cd', cwd, '--read-only', '--out-dir', dir, '--timeout', timeout];
  args.push(...dialArgs(who.dials));
  if (who.implementer === 'codex') args.push('--ignore-user-config', '--no-project-doc');
  args.push(...isolationArgs(who.implementer));

  log(`${role}: ${who.implementer}${who.lane ? ` (lane ${who.lane})` : ''} …`);
  const started = Date.now();
  const proc = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'], env: childEnv(NO_PROJECT_INSTRUCTIONS) });
  const seconds = Math.round((Date.now() - started) / 1000);

  const resultPath = path.join(dir, 'result.json');
  if (!fs.existsSync(resultPath)) {
    return { ok: false, seconds, result: null, failure: 'relay', error: `${role}: relay exited ${proc.status} without writing result.json` };
  }
  const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  if (result.readOnlyViolation === true) {
    return { ok: false, seconds, result, failure: 'read_only_violation', error: `${role}: relay reported a read-only violation; its output is discarded (inspect ${dir})` };
  }
  if (result.status !== 'completed') {
    const hint = isolationHint(result);
    const failure = result.status === 'timeout' ? 'timeout' : 'relay';
    return { ok: false, seconds, result, failure, error: `${role}: relay finished with status "${result.status}" (see ${dir})${hint ? `; ${hint}` : ''}` };
  }
  log(`${role}: done in ${seconds}s`);
  return { ok: true, seconds, result, text: result.finalMessage || '' };
}

/**
 * Run one implementer on a brief, read-only, inside `cwd`. Artifacts land in `<outDir>/<role>/`.
 * Returns { text, seconds } where text is the implementer's final message.
 */
export function dispatch({ role, who, brief, cwd, outDir, timeout }) {
  const dir = path.join(outDir, role);
  const outcome = runSingleCandidate({ role, who, brief, cwd, dir, timeout });
  if (!outcome.ok) throw new Error(outcome.error);
  return { text: outcome.text, seconds: outcome.seconds };
}

/**
 * Run an ordered candidate chain `[primary, ...fallbacks]` for a role, failing over ONLY on verified
 * terminal `rate_limited` failures. Preserves failed attempts inside `<outDir>/<role>.failovers/`.
 */
export function dispatchWithFallback({ role, chain, brief, cwd, outDir, timeout }) {
  if (!Array.isArray(chain) || !chain.length) throw new Error(`${role}: at least one reviewer candidate is required`);
  const dir = path.join(outDir, role);
  const archiveRoot = path.join(outDir, `${role}.failovers`);
  // Clear only the role dir and its dedicated reserved archive dir so same-head reruns never collide or delete unrelated paths.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(archiveRoot, { recursive: true, force: true });

  const failovers = [];
  for (let i = 0; i < chain.length; i++) {
    const candidate = chain[i];
    const outcome = runSingleCandidate({ role, who: candidate, brief, cwd, dir, timeout });
    if (outcome.ok) {
      return { text: outcome.text, seconds: outcome.seconds, who: stripFallbacks(candidate), candidateIndex: i, failovers };
    }
    const details = failureDetails(outcome.result || {}, outcome.failure, outcome.error, role);
    const eligible = isRateLimitedFailoverEligible({ result: outcome.result, failure: outcome.failure, failureDetails: details });
    if (eligible && i + 1 < chain.length) {
      const next = chain[i + 1];
      const destDir = path.join(archiveRoot, `attempt-${i + 1}-${safeLaneToken(candidate.lane || candidate.implementer)}`);
      archiveRoleDir(dir, destDir);
      failovers.push({
        stage: role,
        fromLane: candidate.lane ?? null,
        fromImplementer: candidate.implementer,
        fromModel: candidate.dials?.model ?? null,
        toLane: next.lane ?? null,
        toImplementer: next.implementer,
        toModel: next.dials?.model ?? null,
        failureClass: 'rate_limited',
        resetHint: details.resetHint ?? null,
        seconds: outcome.seconds,
        artifactDir: destDir,
        at: nowIso(),
      });
      log(`${role}: ${candidate.lane || candidate.implementer} hit rate limit (${details.resetHint || 'no reset hint'}); falling back to ${next.lane || next.implementer}`);
      continue;
    }
    const err = new Error(outcome.error);
    err.who = stripFallbacks(candidate);
    err.failovers = failovers;
    err.seconds = outcome.seconds;
    err.failureDetails = details;
    throw err;
  }
  throw new Error(`${role}: fallback chain exhausted`);
}

// ---------- parse the answer ----------

/** Pull the JSON document out of an implementer's final message (last ```json block wins). */
export function extractJson(message) {
  const doc = extractJsonDocument(message);
  if (doc === null) throw new Error('implementer returned no parseable JSON block');
  return doc;
}

/** Throw unless the document carries the schema id we asked for. */
export function expectSchema(doc, schema, role) {
  if (!doc || doc.schema !== schema) {
    throw new Error(`${role}: expected schema ${schema}, got ${doc && doc.schema}`);
  }
  return doc;
}
