// Recovery policy shared by both wrappers. No model calls and no implicit fallback unless configured in config.json.
import fs from 'node:fs';
import path from 'node:path';
import {
  SECRET_PATTERNS, usage, nowIso, newEventId, readJsonIfExists, loadLaneConfig, readSettings,
  CLI_REGISTRY, loadSession, splitPlan, runDir, headSha, porcelainStatus, laneDials, isolationHint,
  loadRun, updateRun, isPidAlive, sleepMs,
} from './common.mjs';

const EVENTS_TAIL_MAX_BYTES = 4 * 1024 * 1024;
const RATE_LIMIT_RE = /rate.?limit|hit your .*limit|usage.?limit|quota|too many requests|resource_exhausted|(?:http\s*|status(?:\s+code)?\s*[:=]?\s*|\berror\s+)429\b|\b429\s+too many requests\b/i;
const RESET_HINT_RE = /\bresets?\b|retry.after|try again/i;
const TRANSIENT_RETRY_RE = /\bretrying\b|will retry|attempt \d+/i;
const NON_FAILOVER_FAILURES = new Set(['read_only_violation', 'timeout', 'bad_output', 'worker_died', 'stale_snapshot', 'internal']);
const NON_FAILOVER_STATUSES = new Set(['completed', 'timeout', 'stalled', 'aborted']);

export function normalizeStderrTail(value) {
  if (Array.isArray(value)) return value.map(line => String(line ?? '')).join('\n');
  return String(value ?? '');
}

function readEventsTail(eventsPath, maxBytes = EVENTS_TAIL_MAX_BYTES) {
  if (typeof eventsPath !== 'string' || !path.isAbsolute(eventsPath)) return null;
  let fd;
  try {
    fd = fs.openSync(eventsPath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size === 0) return '';
    const start = Math.max(0, size - maxBytes);
    const readStart = Math.max(0, start - 1);
    const buffer = Buffer.alloc(size - readStart);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const n = fs.readSync(fd, buffer, bytesRead, buffer.length - bytesRead, readStart + bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
    let offset = start - readStart;
    const partialLine = start > 0 && buffer[0] !== 0x0a;
    if (partialLine) {
      while (offset < bytesRead && (buffer[offset] & 0xc0) === 0x80) offset += 1;
      const nl = buffer.indexOf(0x0a, offset);
      if (nl < 0 || nl + 1 >= bytesRead) return '';
      offset = nl + 1;
    }
    return buffer.subarray(offset, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best-effort */ }
    }
  }
}

function pushNonEmpty(target, ...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) target.push(v.trim());
  }
}

/** Extract authoritative terminal structured error lines from the tail of events.jsonl. */
export function extractTerminalEventErrors(eventsPath) {
  const tail = readEventsTail(eventsPath);
  if (!tail) return { authoritative: false, lines: [] };
  let lastTurnFailed = null;
  let lastErrorResult = null;
  let trailingErrors = [];
  for (const line of tail.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'turn.failed') {
      const msgs = [];
      pushNonEmpty(msgs, ev.error?.message, ev.message, typeof ev.error === 'string' ? ev.error : null);
      lastTurnFailed = msgs.length ? msgs : ['turn.failed'];
    } else if (ev.type === 'result' && ev.is_error === true) {
      const msgs = [];
      pushNonEmpty(msgs, ev.result, ev.error?.message, typeof ev.error === 'string' ? ev.error : null);
      lastErrorResult = msgs.length ? msgs : ['error result'];
    } else if (ev.type === 'error') {
      pushNonEmpty(trailingErrors, ev.message, ev.error?.message, ev.error?.type, typeof ev.error === 'string' ? ev.error : null);
    } else {
      trailingErrors = [];
      if (ev.type === 'turn.started') lastTurnFailed = null;
    }
  }
  const lines = [...new Set([...(lastTurnFailed || []), ...(lastErrorResult || []), ...trailingErrors])];
  return { authoritative: lines.length > 0, lines };
}

export function diagnostic(text) {
  return String(text ?? '').split('\n').map(line => {
    if (SECRET_PATTERNS.some(({ pattern }) => pattern.test(line)) || /(?:password|token|secret|api[_-]?key|authorization)\s*["']?\s*[:=]/i.test(line) || /\bBearer\s+\S+/i.test(line)) return '[redacted sensitive diagnostic]';
    return line.replace(/((?:password|token|secret|api[_-]?key|authorization)\s*[:=]\s*)\S+/gi, '$1[redacted]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@');
  }).join('\n').slice(0, 2048);
}

function classifyRateLimit(result, invalidReport, stderrText) {
  const eventErrors = extractTerminalEventErrors(result?.eventsPath);
  const isClaudeError = typeof result?.error === 'string' && /^claude returned an error result\b/i.test(result.error);
  const claudeLines = isClaudeError && !invalidReport && result?.finalMessage ? [String(result.finalMessage)] : [];
  const authoritative = [...eventErrors.lines, ...claudeLines].filter(Boolean);
  if (authoritative.length > 0) {
    const text = authoritative.join('\n');
    return { authoritative: true, rateLimited: RATE_LIMIT_RE.test(text), evidence: text };
  }
  const nonRetryStderr = stderrText.split(/\r?\n/).filter(line => !TRANSIENT_RETRY_RE.test(line)).join('\n');
  const fallbackText = [result?.error, nonRetryStderr].filter(Boolean).join('\n');
  return { authoritative: false, rateLimited: RATE_LIMIT_RE.test(fallbackText), evidence: fallbackText };
}

export function failureDetails(result = {}, failure = null, error = '', stage = null, { invalidReport = false } = {}) {
  const status = result?.status ?? null;
  const signal = result?.signal ?? null;
  const stderrText = normalizeStderrTail(result?.stderrTail);
  const errorText = result?.error || error || (signal ? `killed by ${signal}` : '');
  const displayRaw = [status, result?.error, invalidReport ? '' : result?.finalMessage, stderrText, invalidReport ? '' : error].filter(Boolean).join('\n');
  let failureClass = failure || 'internal';
  let rateEvidence = '';
  if (failure === 'read_only_violation' || result?.readOnlyViolation === true) {
    failureClass = 'read_only_violation';
  } else if (failure === 'timeout' || status === 'timeout' || status === 'stalled') {
    failureClass = 'timeout';
  } else if (Boolean(signal)) {
    failureClass = 'worker_died';
  } else if (status === 'completed' || (failure && NON_FAILOVER_FAILURES.has(failure))) {
    failureClass = failure || 'bad_output';
  } else if (typeof status === 'string' && /_unavailable$/i.test(status)) {
    failureClass = 'cli_unavailable';
  } else if (/permission requested: external_directory|auto-rejecting/i.test(displayRaw)) {
    failureClass = 'sandbox_denied';
  } else if (status === 'aborted') {
    failureClass = 'service_error';
  } else {
    const rl = status === 'failed' ? classifyRateLimit(result, invalidReport, stderrText) : { authoritative: false, rateLimited: false, evidence: '' };
    rateEvidence = rl.evidence;
    if (rl.rateLimited) failureClass = 'rate_limited';
    else if (/\w+_unavailable|ENOENT|command not found/i.test(displayRaw)) failureClass = 'cli_unavailable';
    else if (/timeout|timed out/i.test(displayRaw)) failureClass = 'timeout';
    else if (['relay', 'backend'].includes(failure)) failureClass = 'service_error';
  }
  const hintSource = failureClass === 'rate_limited' ? rateEvidence : displayRaw;
  const resetLine = hintSource.split(/\r?\n/).find(line => RESET_HINT_RE.test(line));
  return {
    failureClass, stage, status, ...(signal ? { signal } : {}),
    error: diagnostic(errorText),
    finalMessage: diagnostic(result?.finalMessage),
    stderrTail: diagnostic(stderrText),
    resetHint: failureClass === 'sandbox_denied'
      ? 'reviewer permission was denied; external_directory can block reads too; allow only the required trusted paths while preserving read-only permissions'
      : isolationHint(result) ?? (resetLine ? diagnostic(resetLine) : null),
  };
}

export function isRateLimitedFailoverEligible({ result, failure = 'relay', failureDetails: details, coverage = null, archiveError = null } = {}) {
  if (!result || result.status !== 'failed') return false;
  if (result.signal != null || result.readOnlyViolation === true) return false;
  if (coverage === 'violation' || archiveError) return false;
  if (NON_FAILOVER_FAILURES.has(failure) || NON_FAILOVER_STATUSES.has(result.status)) return false;
  return details?.failureClass === 'rate_limited';
}

export function failReviewAttempt(run, round, attempt, failure, error, result = null, { terminalRateLimited = false } = {}) {
  attempt.status = 'failed';
  attempt.failure = failure;
  attempt.error = diagnostic(error);
  if (result || !attempt.failureDetails) attempt.failureDetails = failureDetails(result || {}, failure, error);
  if (run.kind === 'plan') attempt.failureDetails.stage ??= 'review';
  attempt.finishedAt = nowIso();
  // A rate-limited reviewer will not recover within the retry window; spend the retry and ask the user instead.
  const rateLimited = !run.retryUsed && (attempt.failureDetails.failureClass === 'rate_limited' || terminalRateLimited);
  if (rateLimited) run.retryUsed = true;
  if (run.retryUsed) {
    run.status = 'stopped';
    run.stopReason = 'reviewer_failed';
    round.next = 'stop';
    round.stopReason = 'reviewer_failed';
    const priorHints = (attempt.failovers || []).map(f => `${f.fromLane || f.fromImplementer}: ${f.resetHint || 'no reset hint reported'}`);
    const finalAgent = (attempt.agents || []).find(a => !a.supersededByFailover && a.failureDetails?.failureClass === 'rate_limited');
    const finalHint = finalAgent
      ? `${finalAgent.lane || finalAgent.implementer || attempt.failureDetails.stage || 'reviewer'}: ${attempt.failureDetails.resetHint || 'no reset hint reported'}`
      : (attempt.failureDetails.resetHint || 'no reset hint reported');
    const hintText = priorHints.length ? [...priorHints, finalHint].join('; ') : (attempt.failureDetails.resetHint || 'no reset hint reported');
    let why;
    if (rateLimited) {
      why = attempt.failure === 'read_only_violation'
        ? 'read-only violation detected and automatic retry skipped: peer reviewer is rate limited'
        : `automatic retry skipped: reviewer is rate limited (${hintText})`;
    } else if (attempt.resumed) {
      why = 'resumed attempt failed';
    } else {
      why = 'reviewer failed twice';
    }
    run.warnings.push(`round ${round.round}: ${why} (${attempt.error}); user decision required`);
  } else run.status = 'review_failed';
}
export function currentRound(run) { return run.rounds.at(-1) ?? null; }
export function currentAttempt(round) { return round?.attempts.at(-1) ?? null; }
export function setAttemptPid(home, runId, roundNo, attemptNo, pid) {
  updateRun(home, runId, run => {
    const attempt = run.rounds[roundNo - 1]?.attempts[attemptNo - 1];
    if (attempt?.status === 'running') attempt.pid = pid;
    return run;
  });
}
/** Poll a running review attempt until it finishes, times out, or its worker dies; `wake` ends the wait early. */
export function waitForReview(home, runId, maxWaitMs, { pollJudge = null, wake = () => false } = {}) {
  const end = Date.now() + maxWaitMs;
  for (;;) {
    const run = loadRun(home, runId);
    if (pollJudge && run.status === 'judging') {
      const done = pollJudge(home, runId, run);
      if (done) return done;
    } else {
      const round = currentRound(run);
      const attempt = currentAttempt(round);
      if (attempt?.status !== 'running') return run;
      if (Number.isInteger(attempt.pid) && !isPidAlive(attempt.pid)) {
        return updateRun(home, runId, cur => {
          const rd = currentRound(cur);
          const at = currentAttempt(rd);
          if (at?.status === 'running' && rd.round === round.round && at.attempt === attempt.attempt && at.pid === attempt.pid) {
            failReviewAttempt(cur, rd, at, 'worker_died', `worker pid ${attempt.pid} exited without recording a result`);
          }
          return cur;
        });
      }
    }
    if (Date.now() >= end) return run;
    const isWoken = wake();
    sleepMs(1000); // also lets the second plan reviewer's request arrive with the first
    if (isWoken) return loadRun(home, runId);
  }
}
export function needsUserDecision(run) {
  const round = run.rounds.at(-1);
  if (round?.judge?.attempts.at(-1)?.status === 'failed' && run.judgeRetryUsed) return true;
  return Boolean(round && !round.review && round.attempts.at(-1)?.status === 'failed' && run.retryUsed);
}
export function requireAuthorization(reason) {
  if (typeof reason !== 'string' || !/^user authorized:\s*\S[\s\S]*$/i.test(reason)) throw usage('--reason must quote the actual choice as "user authorized: <instruction>"');
}
export function validateResume(run, flags, home) {
  requireAuthorization(flags.reason);
  if (flags.seat !== run.seat || flags.session !== run.sessionId) throw usage('resume requires the original seat/session; reopen the originating thread (cross-session transfer is unsupported)');
  const round = run.rounds.at(-1);
  if (!needsUserDecision(run) || !['stopped', 'finished'].includes(run.status) || (run.stopReason !== 'reviewer_failed' && round.stopReason !== 'reviewer_failed')) throw usage('resume requires an exhausted failed current round; running or reviewed rounds cannot resume');
  const attempt = round.attempts.at(-1);
  if ((attempt.failure === 'read_only_violation' || attempt.coverage === 'violation') && !/remediat|investigat/i.test(flags.reason)) throw usage('investigate and remediate the read-only violation first; include the resolution in --reason');
  if (run.kind === 'plan') {
    const snapshot = fs.readFileSync(path.join(runDir(home, run.runId), round.planPath), 'utf8');
    if (splitPlan(snapshot).digest !== round.planDigest) throw usage('stored plan snapshot changed; cannot resume');
    const sourcePath = round.inputSource?.sourcePath ?? null;
    if (sourcePath && splitPlan(fs.readFileSync(sourcePath, 'utf8')).digest !== round.planDigest) throw usage('plan file changed since the failed attempt; resume must review the same input');
  } else if (headSha(run.cwd) !== round.candidateCommit || porcelainStatus(run.cwd).length) {
    throw usage('candidate changed or worktree is dirty; resume must review the same clean commit');
  }
}
export function authorizeResume(run, flags, home) {
  validateResume(run, flags, home);
  const round = run.rounds.at(-1);
  const at = nowIso();
  run.recoveries ??= [];
  run.recoveries.push({ eventId: newEventId(), at, choice: 'resume', reason: flags.reason, round: round.round,
    priorReceipt: run.plan?.receipt ?? null, priorOutcome: run.outcome, priorFinishedAt: run.finishedAt,
    overrides: flags.overrides || (flags.reviewerLane ? { reviewer: flags.reviewerLane } : null) });
  run.warnings = run.warnings.map(w => !w.startsWith('Historical failure') && /reviewer failed twice|resumed attempt failed|unreviewed for this round|user decision required/.test(w)
    ? `Historical failure before user-authorized resume at ${at}: ${w.replace(/; (?:the plan is unreviewed for this round|user decision required)$/, '')}` : w);
  run.status = 'round_open';
  run.stopReason = null;
  run.outcome = null;
  run.finishedAt = null;
  round.next = null;
  round.stopReason = null;
  delete run.selfReview;
  if (run.plan) { run.plan.receipt = null; run.plan.firstFinishedAt = null; run.plan.finalBody = null; }
}
export function recordSelfReview(run, { report, reason }) {
  requireAuthorization(reason);
  const round = run.rounds.at(-1);
  // a finish that failed after recording (snapshot mismatch) is re-run with the same choice; record it once
  if (run.selfReview && run.selfReview.report === path.resolve(report) && (run.recoveries || []).some(r => r.choice === 'self-review' && r.reason === reason && r.round === (round?.round ?? null))) return;
  if (!needsUserDecision(run) || !['stopped', 'finished'].includes(run.status)) throw usage('self-review requires an exhausted failed current round and explicit user choice');
  const body = fs.readFileSync(path.resolve(report), 'utf8');
  if (!body.trim() || Buffer.byteLength(body) > 256 * 1024) throw usage('self-review report must be nonempty and at most 256 KiB');
  run.selfReview = { at: nowIso(), reason, report: path.resolve(report), body, round: round?.round ?? null,
    snapshot: round?.planDigest ?? round?.candidateCommit ?? null, independent: false };
  run.recoveries ??= [];
  run.recoveries.push({ eventId: newEventId(), at: nowIso(), choice: 'self-review', reason, round: round?.round ?? null });
}
export function requireFinishDecision(run) {
  const round = run.rounds.at(-1);
  if (round && !round.review && round.attempts.at(-1)?.status === 'failed' && !run.selfReview) {
    throw usage('reviewer failed: retry once if available, then stop and ask the user; resume after authorization or supply --self-review <report> --reason "user authorized: ..." after that choice');
  }
}

export const REVIEW_TOOLING = {
  claude: 'Read, Glob, Grep, plus WebSearch and WebFetch when offered (plan mode, no shell)',
  codex: 'Codex read-only sandbox: shell commands that only read (cat, sed -n, rg, git log/diff/show)',
  opencode: 'OpenCode plan agent in read-only mode: inspect files with the available read/search tools; do not request edit or execution permissions',
  native: 'your file reading and search tools, web lookup if you have it, and shell commands that only read (cat, rg, git log/diff/show). Never edit files or change Git state',
  agy: 'Antigravity file viewing, file search and web search tools only: commands, edits, URLs and MCP are denied',
};
// Other delegate-skills implementers are accepted when their relay offers --read-only; that probe is the real guard.
export function reviewTooling(implementer) {
  return REVIEW_TOOLING[implementer] ?? 'the read-only tools your relay provides: read and search files only; do not request edit or execution permissions';
}
export function resolveReviewOverride(cwd, laneName, { config = loadLaneConfig(cwd) } = {}) {
  const entry = config.lanes[laneName];
  if (!entry) throw usage(`reviewer lane ${laneName} is not configured`);
  if (!Object.hasOwn(CLI_REGISTRY, entry.implementer)) throw usage(`unsupported reviewer ${entry.implementer}`);
  const dials = entry.dials || entry;
  return { reviewer: { implementer: entry.implementer, lane: laneName, model: dials.model ?? null,
    effort: dials.effort ?? dials.variant ?? null, source: 'global' }, dials: laneDials(dials) };
}
/**
 * Resolve configured global fallback reviewers for a primary reviewer.
 * Precedence: fallbackLanes[primaryLane] > fallbackLanes[seatBaseLane] (when allowInheritance) > fallbackByCli[impl].
 * Explicit [] at a higher tier suppresses lower tiers. Targets may be named lanes or inline `{ cli, model?, effort?|variant? }` objects.
 */
export function resolveFallbackChain(
  cwd,
  primaryLane,
  { config = null, getConfig = () => loadLaneConfig(cwd), settings = readSettings(), seatBaseLane = null, allowInheritance = false, primaryImplementer = null } = {},
) {
  const laneMap = settings?.fallbackLanes && typeof settings.fallbackLanes === 'object' ? settings.fallbackLanes : null;
  const cliMap = settings?.fallbackByCli && typeof settings.fallbackByCli === 'object' ? settings.fallbackByCli : null;
  let raw = [];
  if (primaryLane && laneMap && Object.hasOwn(laneMap, primaryLane)) {
    raw = laneMap[primaryLane];
  } else if (allowInheritance && seatBaseLane && laneMap && Object.hasOwn(laneMap, seatBaseLane)) {
    raw = laneMap[seatBaseLane];
  } else if (cliMap) {
    let impl = primaryImplementer;
    if (!impl && primaryLane) {
      config ??= getConfig();
      impl = config.lanes?.[primaryLane]?.implementer ?? null;
    }
    if (impl && Object.hasOwn(cliMap, impl)) raw = cliMap[impl];
  }
  if (!Array.isArray(raw) || !raw.length) return [];
  config ??= getConfig();
  const seen = new Set(primaryLane ? [primaryLane] : []);
  const resolved = [];
  for (const alt of raw) {
    if (typeof alt === 'string') {
      if (seen.has(alt)) continue;
      seen.add(alt);
      const selected = resolveReviewOverride(cwd, alt, { config });
      resolved.push({ ...selected.reviewer, dials: selected.dials });
    } else if (alt && typeof alt === 'object') {
      const sig = `inline:${alt.cli}|${alt.provider ?? ''}|${alt.model ?? ''}|${alt.effort ?? alt.variant ?? ''}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      if (!Object.hasOwn(CLI_REGISTRY, alt.cli)) throw usage(`unsupported reviewer ${alt.cli}`);
      resolved.push({
        implementer: alt.cli,
        lane: null,
        model: alt.model ?? null,
        effort: alt.effort ?? alt.variant ?? null,
        source: 'global',
        dials: laneDials(alt),
      });
    }
  }
  return resolved;
}
function runtimeModels(file, { from = null, to = null, transcript = false } = {}) {
  let contents;
  try {
    if (!file || fs.statSync(file).size > 256 * 1024 * 1024) return [];
    contents = fs.readFileSync(file, 'utf8');
  } catch { return []; }
  const models = new Set();
  for (const line of contents.split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(e.timestamp);
    if (from && !(ts >= Date.parse(from) && ts <= Date.parse(to))) continue;
    const model = transcript ? (e.type === 'assistant' ? e.message?.model : e.servedModel ?? e.payload?.served_model)
      : (e.type === 'system' && e.subtype === 'init' ? e.model : e.servedModel ?? e.payload?.served_model);
    if (typeof model === 'string' && model) models.add(model);
  }
  return [...models];
}
export function modelIdentity(dir, requestedModel = null, parsedResult = undefined) {
  const result = (parsedResult !== undefined ? parsedResult : readJsonIfExists(path.join(dir, 'result.json'))) || {};
  const models = runtimeModels(path.join(dir, 'events.jsonl'));
  return { requestedModel: result.model ?? requestedModel, servedModel: result.servedModel ?? (models.length === 1 ? models[0] : null) };
}
export function orchestratorModel(home, run) {
  const session = loadSession(home, run.seat, run.sessionId);
  const models = runtimeModels(session?.transcriptPath, { from: run.createdAt, to: nowIso(), transcript: true });
  return models.length === 1 ? models[0] : null;
}
