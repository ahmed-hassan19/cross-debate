// reviewers/index.mjs — role resolution, read-only dispatch, and rate-limit failover across
// cross-agent-review's four native reviewers (claude, codex, opencode, agy).
import fs from 'node:fs';
import path from 'node:path';
import { log } from '../shell.mjs';
import {
  CLI_REGISTRY, loadLaneConfig, readSettings, debateHome, nowIso,
  cliCommand, laneDials, isolationHint, runRelayAsync,
  extractJson as extractJsonDocument, writeJson, relocateResultPaths,
} from '../common.mjs';
import { failureDetails, isRateLimitedFailoverEligible, resolveFallbackChain } from '../recovery.mjs';

/**
 * Supplement checkout quarantine for code/PR review. Claude's also skips the user's CLAUDE.md.
 * OpenCode 2.x reviewers run isolated on a private server; 1.x reads OPENCODE_DISABLE_PROJECT_CONFIG.
 */
const NO_PROJECT_INSTRUCTIONS = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', OPENCODE_DISABLE_PROJECT_CONFIG: '1' };

export function stripRoleFallbacks(who) {
  return { implementer: who.implementer, lane: who.lane ?? null, dials: who.dials ? { ...who.dials } : {} };
}

function safeLaneToken(name) {
  return String(name || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}

function relocateResult(srcDir, destDir) {
  const resultPath = path.join(destDir, 'result.json');
  if (!fs.existsSync(resultPath)) return;
  try {
    const doc = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    if (relocateResultPaths(doc, srcDir, destDir)) writeJson(resultPath, doc);
  } catch { /* retain result.json as-is */ }
}

function archiveRoleDir(srcDir, destDir) {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.renameSync(srcDir, destDir);
  relocateResult(srcDir, destDir);
}

/** Copy a finished stage of an earlier attempt, so that the new attempt's artifacts are complete on their own. */
export function reuseStageDir(srcDir, destDir) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
  relocateResult(srcDir, destDir);
}

/**
 * Decide who plays a role. An explicit implementer wins; otherwise read the lane from global config.
 * Returns { implementer, lane, dials } (plus `fallbacks` when configured).
 */
export function resolveRole(role, { explicit, lane, cwd, home = debateHome() }, shared = {}) {
  if (explicit === 'opencode' || explicit === 'native') throw new Error(`${explicit} needs a model, which only a lane supplies; bind it in a lane and pass --${role}-lane <lane> instead of --${role} ${explicit}`);
  if (explicit && !Object.hasOwn(CLI_REGISTRY, explicit)) {
    throw new Error(`unsupported reviewer CLI "${explicit}" (expected one of: ${Object.keys(CLI_REGISTRY).join(', ')})`);
  }
  const getConfig = () => (shared.config ??= loadLaneConfig(cwd));
  const withFallbacks = (primary) => {
    const fallbacks = resolveFallbackChain(cwd, primary.lane, {
      getConfig, settings: (shared.settings ??= readSettings(home)), primaryImplementer: primary.implementer,
    }).map(stripRoleFallbacks);
    return fallbacks.length ? { ...primary, fallbacks } : primary;
  };
  if (explicit) return withFallbacks({ implementer: explicit, lane: null, dials: {} });

  const config = getConfig();
  const entry = config.lanes && config.lanes[lane];
  if (!entry) {
    const explicitHint = role === 'main' || role === 'debate' ? `, or pass --${role} <implementer>` : '';
    throw new Error(`lane "${lane}" is not configured. Run npx --yes cross-agent-review (or ${cliCommand('setup')}) in your own terminal${explicitHint}`);
  }
  return withFallbacks({ implementer: entry.implementer, lane, dials: laneDials(entry) });
}

async function runSingleCandidate({ role, who, brief, cwd, dir, timeout, web, native = null, inheritStderr = true }) {
  if (!Object.hasOwn(CLI_REGISTRY, who.implementer)) {
    throw new Error(`unsupported reviewer "${who.implementer}"; choose one of: ${Object.keys(CLI_REGISTRY).join(', ')}`);
  }

  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, brief);

  log(`${role}: ${who.implementer}${who.lane ? ` (lane ${who.lane})` : ''} …`);
  const run = await runRelayAsync({
    implementer: who.implementer,
    dials: who.dials,
    briefPath,
    cwd,
    outDir: dir,
    timeout,
    web,
    env: NO_PROJECT_INSTRUCTIONS,
    native: native && { ...native, role },
    inheritStderr,
  });
  const seconds = run.seconds;

  const resultPath = path.join(dir, 'result.json');
  if (!fs.existsSync(resultPath)) {
    return { ok: false, seconds, result: null, failure: 'relay', error: `${role}: reviewer exited ${run.exitCode} without writing result.json` };
  }
  const result = run.result ?? JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  if (result.readOnlyViolation === true) {
    return { ok: false, seconds, result, failure: 'read_only_violation', error: `${role}: reviewer reported a read-only violation; its output is discarded (inspect ${dir})` };
  }
  if (result.status !== 'completed') {
    const hint = isolationHint(result);
    const failure = result.status === 'timeout' ? 'timeout' : 'relay';
    return { ok: false, seconds, result, failure, error: `${role}: reviewer finished with status "${result.status}" (see ${dir})${hint ? `; ${hint}` : ''}` };
  }
  log(`${role}: done in ${seconds}s`);
  return { ok: true, seconds, result, text: result.finalMessage || '' };
}

/**
 * Run one reviewer on a brief, read-only, inside `cwd`. Artifacts land in `<outDir>/<role>/`.
 * Returns { text, seconds } where text is the reviewer's final message.
 */
export async function dispatch({ role, who, brief, cwd, outDir, timeout, web, inheritStderr = true }) {
  const dir = path.join(outDir, role);
  const outcome = await runSingleCandidate({ role, who, brief, cwd, dir, timeout, web, inheritStderr });
  if (!outcome.ok) throw new Error(outcome.error);
  return { text: outcome.text, seconds: outcome.seconds };
}

/**
 * Run an ordered candidate chain `[primary, ...fallbacks]` for a role, failing over ONLY on verified
 * terminal `rate_limited` failures. Preserves failed attempts inside `<outDir>/<role>.failovers/`.
 */
export async function dispatchWithFallback({ role, chain, brief, buildBriefForCandidate, cwd, outDir, timeout, web, native = null, inheritStderr = true }) {
  if (!Array.isArray(chain) || !chain.length) throw new Error(`${role}: at least one reviewer candidate is required`);
  const dir = path.join(outDir, role);
  const archiveRoot = path.join(outDir, `${role}.failovers`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(archiveRoot, { recursive: true, force: true });

  const failovers = [];
  for (let i = 0; i < chain.length; i++) {
    const candidate = chain[i];
    const built = typeof buildBriefForCandidate === 'function' ? buildBriefForCandidate(candidate) : null;
    const candidateBrief = built && typeof built === 'object' ? built.brief : (built ?? brief);
    const candidateMeta = built && typeof built === 'object' ? built.meta : undefined;
    const outcome = await runSingleCandidate({ role, who: candidate, brief: candidateBrief, cwd, dir, timeout, web, native, inheritStderr });
    if (outcome.ok) {
      return { text: outcome.text, seconds: outcome.seconds, who: stripRoleFallbacks(candidate), candidateIndex: i, failovers, meta: candidateMeta };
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
    err.who = stripRoleFallbacks(candidate);
    err.failovers = failovers;
    err.seconds = outcome.seconds;
    err.failureDetails = details;
    err.meta = candidateMeta;
    throw err;
  }
  throw new Error(`${role}: fallback chain exhausted`);
}

/** Pull the JSON document out of a reviewer's final message (last ```json block wins). */
export function extractJson(message) {
  const doc = extractJsonDocument(message);
  if (doc === null) throw new Error('implementer returned no parseable JSON block');
  return doc;
}
