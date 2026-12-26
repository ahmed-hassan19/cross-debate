// plan.mjs — `debate.mjs plan`: cross-review a final plan with the user's reviewers, record orchestrator verdicts, and
// finish with a fence-aware review block whose digest the hooks verify. Commands print one JSON document; diagnostics
// go to stderr. Exit 0: structured result (including reviewer/preflight failures); 2: usage/config error; 1: internal.
// Importing this module has no side effects.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  RUN_SCHEMA, MAX_ROUNDS, SEATS, SESSION_RE, CLI, SKILL_DIR, cliCommand, usage, nowIso, printJson, isPidAlive,
  debateHome, ensureHome, requireWritableHome, writeAtomic, writeJson, createRun, loadRun, updateRun, runDir,
  loadSession, updateSession, validateSeat, sessionIdFor, sessionKey, validateRunId, resolveCwdArg, readPlanArg,
  parseDuration, splitPlan, checkReceipt, renderWithBlock, runRelayAsync, spawnDetached, codexIsolationEnabled,
  addUsage, emptyUsage, planBaseLanes, planLaneNames, relocateResultPaths,
  repoIdentity, headSha, usageFromRelayDir, extractJson, validatePlanReview, validateVerdictDoc, verdictDeclaresChange, missedDeclaresChange,
  orchestratorUsageFromTranscript, upsertStatsRow, statsRowFromRun, statsCommand, parseArgs, loadLaneConfig, readSettings, planSessionReuseEnabled,
} from './lib/common.mjs';
import {
  failureDetails, isRateLimitedFailoverEligible, failReviewAttempt as failAttempt, needsUserDecision, validateResume, authorizeResume,
  recordSelfReview, requireFinishDecision, resolveReviewOverride, resolveFallbackChain, reviewTooling, modelIdentity, orchestratorModel,
  currentRound, currentAttempt, setAttemptPid, waitForReview, extractTerminalEventErrors, normalizeStderrTail,
} from './lib/recovery.mjs';
import { prepareJudge, judgeAttempt, judgeDoc, failJudge, setJudgePid, runJudgeAttempt, validateJudgeRulings } from './lib/plan-judge.mjs';
import { buildPlanDiff } from './lib/plan-diff.mjs';
import { handOutRequests, hasNewRequests, nativeReceipt, nativeReviewers, nativeWarnings, openNative } from './lib/reviewers/native.mjs';
export { setAttemptPid };
export const TEMPLATE_PATH = path.join(SKILL_DIR, 'assets', 'review-brief.md');
export const RESUME_TEMPLATE_PATH = path.join(SKILL_DIR, 'assets', 'review-brief-resume.md');
const DEFAULT_TIMEOUT = '20m';
export const ACCEPT_RATING = 8; // acceptance threshold for a valid plan rating
const SESSION_UNAVAILABLE_RE = new RegExp([
  String.raw`\bno\s+(?:conversation|session|thread|rollout)\s+found(?:\s+for\s+(?:thread|session|conversation)(?:\s+id)?)?\b`,
  String.raw`\b(?:session|conversation|thread|rollout)(?:\s+id)?(?:\s+["'` + '`' + String.raw`]?[A-Za-z0-9._:-]+["'` + '`' + String.raw`]?)?\s+(?:not found|is not found|was not found|missing|is missing|expired|has expired|does not exist|no longer exists|cannot be resumed|cannot resume)\b`,
  String.raw`\b(?:invalid|unknown|no such|missing|expired|could not find(?:\s+the)?|cannot find(?:\s+the)?)\s+(?:session|thread|conversation|rollout)(?:\s+id)?\b`,
  String.raw`\b(?:unknown|unsupported|unrecognized)\s+(?:option|flag|argument)[^\n]*--(?:session|resume)\b`,
].join('|'), 'i');
const SESSION_TRANSPORT_ERROR_RE = /\b(?:HTTP\s*[45]\d\d|50[0234]|529|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|network error|service unavailable|bad gateway|gateway timeout|overloaded|internal server error)\b/i;

const HELP = `debate.mjs plan — cross-review a final plan with the plan-main and plan-debate lanes

Usage:
  review --new --plan <file|-> --cwd <dir> --seat ${SEATS.join('|')} --session <id> [--detach] [--native] [--timeout 20m]
  review --run <id> --plan <file|-> [--detach]
  review --run <id> --retry [--detach]
  resume --run <id> --seat <seat> --session <id> --reason "user authorized: <quote>" [--reviewer-lane <lane>] [--detach]
  wait --run <id> [--max-wait 180s] [--compact]
  judge --run <id> --disputes <json-file> [--detach]
  judge --run <id> --retry [--reason "investigated: <resolution>"] [--detach]
  judge --run <id> --resume --seat <seat> --session <id> --reason "user authorized: <quote>" [--detach]
  verdict --run <id> --round <n> --plan <file|-> --verdicts <file>
  finish --run <id> [--plan <file|->] [--compact] [--self-review <report> --reason "user authorized: <quote>"]
  stats [--kind plan|code] [--seat <seat>] [--since 30d] [--json]

--native asks the agent to start the reviewers; it needs options.nativeReviewers in the user's config (native --help).
Each plan lane uses its <lane>-<seat> override when configured, else plan-main or plan-debate. With one reviewer (mode
single), only plan-debate runs.

Environment: DEBATE_HOME (default ~/.local/share/debate). --help never launches a model.
`;

// ---------- run model ----------

export function newPlanRun({ seat, sessionId, cwd, sourcePath, origin, timeout }) {
  const now = nowIso();
  return {
    schema: RUN_SCHEMA, kind: 'plan', runId: crypto.randomUUID(), seat, sessionId, sessionKey: sessionKey(seat, sessionId), cwd, repoHead: null,
    createdAt: now, updatedAt: now, finishedAt: null, status: 'new', stopReason: null, outcome: null, retryUsed: false,
    timeout, rounds: [], warnings: [], preflight: null, judgeRetryUsed: false,
    plan: { sourcePath, origin, firstFinishedAt: null, receipt: null, finalBody: null },
  };
}
function relativeAttemptDir(roundNo, attemptNo) { return path.join(`round-${roundNo}`, `attempt-${attemptNo}`); }

function planEarlyStopHint(run, round) {
  if (run.status !== 'awaiting_verdict' || !round?.review || round.verdict || round.round >= MAX_ROUNDS) return null;
  if (round.judge && !round.judge.report) return null;
  if (round.review.rating < ACCEPT_RATING || round.review.findings.some(f => f.severity === 'blocking')) return null;
  return 'Rating is >= 8 with zero blocking findings. If every applied plan edit only addresses non-blocking findings or resolved assumptions (with no missed findings declaring a change), you may set no_further_review: true in the verdict to stop as agreed without another review round.';
}

/** Public view of a run's current round/attempt. */
export function reviewDoc(run, extra = {}) {
  const round = currentRound(run);
  const attempt = currentAttempt(round);
  const reviewers = attempt ? (attempt.reviewers || (attempt.reviewer ? [attempt.reviewer] : [])) : [];
  const judge = judgeDoc(run);
  const status = (run.status === 'judging' || run.status === 'judge_failed' || !attempt) ? run.status : attempt.status;
  const earlyStopHint = planEarlyStopHint(run, round);
  const doc = {
    ok: true, runId: run.runId, kind: 'plan', seat: run.seat, round: round ? round.round : 0, attempt: attempt ? attempt.attempt : 0,
    status,
    runStatus: run.status, stopReason: run.stopReason, retryUsed: run.retryUsed,
    retryAvailable: run.status === 'review_failed' && !run.retryUsed,
    needsUserDecision: needsUserDecision(run), failureDetails: attempt?.failureDetails ?? null,
    ...(attempt?.agents?.some(a => a.failureDetails) ? { reviewerFailures: attempt.agents.filter(a => a.failureDetails).map(a => ({ ...a.failureDetails, ...(a.supersededByFailover ? { supersededByFailover: true } : {}) })) } : {}),
    ...(attempt?.failovers?.length ? { failovers: attempt.failovers } : {}),
    ...(attempt?.sessionFallbacks?.length ? { sessionFallbacks: attempt.sessionFallbacks } : {}),
    reviewer: attempt ? attempt.reviewer : null,
    reviewers,
    reviewerCount: reviewers.length,
    rating: round && round.review ? round.review.rating : null,
    summary: round && round.review ? round.review.summary : null,
    findings: round && round.review ? round.review.findings : [],
    assumptions: round && round.review ? round.review.assumptions : [],
    contests: round && round.review ? round.review.contests : [],
    reviews: round && round.review ? round.review.reviews || [] : [],
    ...(judge ? { judge } : {}),
    usage: attempt ? attempt.usage ?? null : null, cost: attempt ? attempt.cost ?? null : null,
    seconds: attempt ? attempt.seconds ?? null : null, coverage: attempt ? attempt.coverage ?? null : null,
    error: attempt && attempt.error ? attempt.error : run.preflight && run.preflight.status === 'failed' ? run.preflight.reason : null,
    artifacts: { runDir: runDir(debateHome(), run.runId), attemptDir: attempt ? path.join(runDir(debateHome(), run.runId), attempt.dir) : null },
    warnings: [...(run.warnings || []), ...((attempt && attempt.warnings) || [])],
    ...(earlyStopHint ? { earlyStopHint } : {}),
    ...extra,
  };
  return doc;
}

// ---------- preflight ----------

/** Seat-specific lanes win by presence; each chosen lane then resolves strictly. */
export function planLanes(seat, cwd) {
  return planLaneNames(seat, loadLaneConfig(cwd));
}
export function planPreflight(seat, cwd, override = null, home = debateHome()) {
  if (!SEATS.includes(seat)) return { ok: false, reason: `unsupported seat ${seat}` };
  if (!fs.existsSync(TEMPLATE_PATH)) return { ok: false, reason: `missing brief template ${TEMPLATE_PATH}` };
  let config;
  let settings;
  let lanes;
  try {
    config = loadLaneConfig(cwd);
    settings = readSettings(home);
    lanes = planLaneNames(seat, config);
  } catch (e) { return { ok: false, reason: `lane configuration: ${e.message}` }; }
  const baseLanes = planBaseLanes(config.mode);
  const reviewers = [];
  for (let i = 0; i < lanes.length; i++) {
    const role = i === 0 ? 'primary' : `secondary-${i}`;
    try {
      const isOverride = Boolean(i === 0 && override);
      const lane = isOverride ? override : lanes[i];
      const selected = resolveReviewOverride(cwd, lane, { config });
      const fallbacks = resolveFallbackChain(cwd, lane, {
        config,
        settings,
        seatBaseLane: baseLanes[i],
        allowInheritance: !isOverride && lane !== baseLanes[i],
        primaryImplementer: selected.reviewer.implementer,
      }).map(fb => ({ ...fb, role }));
      reviewers.push({ ...selected.reviewer, role, dials: selected.dials, ...(fallbacks.length ? { fallbacks } : {}) });
    } catch (e) {
      return { ok: false, reason: `${role} reviewer preflight: ${e.message}` };
    }
  }
  return { ok: true, reviewer: reviewers[0], reviewers };
}

// ---------- brief ----------

function allFindingIds(run) { return new Set(run.rounds.flatMap(r => r.review ? r.review.findings.map(f => f.id) : [])); }
function allAssumptionIds(run) { return new Set(run.rounds.flatMap(r => r.review ? r.review.assumptions.map(a => a.id) : [])); }
function nextId(prefix, ids) { let max = 0; for (const id of ids) { if (!String(id).startsWith(prefix)) continue; const n = Number(String(id).slice(prefix.length)); if (n > max) max = n; } return `${prefix}${max + 1}`; }
function priorContestIds(run, roundNo) {
  const prev = run.rounds[roundNo - 2];
  if (!prev || !prev.verdict) return [];
  return prev.verdict.verdicts.filter(v => v.verdict === 'modify' || v.verdict === 'discard').map(v => v.id);
}
// Explicit projections keep operational metadata and raw reports in local artifacts only.
function projectRow(row, fields) {
  return Object.fromEntries(fields.filter(key => row[key] !== undefined).map(key => [key, row[key]]));
}
function project(rows, fields) {
  return (rows || []).map(row => projectRow(row, fields));
}
function renderRoundHistoryEntry(round, isPrev) {
  const verdictById = new Map((round.verdict?.verdicts || []).map(v => [v.id, v]));
  const isContestable = (id) => {
    if (!isPrev) return false;
    const v = verdictById.get(id);
    return !v || v.verdict === 'modify' || v.verdict === 'discard';
  };
  const findings = (round.review?.findings || []).map(f => (
    isContestable(f.id)
      ? projectRow(f, ['id', 'where', 'claim', 'evidence', 'severity', 'recommendation'])
      : projectRow(f, ['id', 'claim'])
  ));
  const verdicts = (round.verdict?.verdicts || []).map(v => (
    isContestable(v.id)
      ? projectRow(v, ['id', 'verdict', 'reason', 'evidence', 'change'])
      : projectRow(v, ['id', 'verdict', 'change'])
  ));
  const contests = isPrev
    ? project(round.review?.contests, ['id', 'stance', 'reason', 'evidence'])
    : project(round.review?.contests, ['id', 'stance']);
  const contestRulings = isPrev
    ? project(round.verdict?.contest_rulings, ['id', 'ruling', 'reason', 'evidence'])
    : project(round.verdict?.contest_rulings, ['id', 'ruling']);
  return {
    round: round.round,
    findings,
    verdicts,
    contests,
    contest_rulings: contestRulings,
    ...(round.judge ? {
      judge_recommendations: project(round.judge.report?.recommendations, ['id', 'recommendation', 'rationale', 'evidence']),
      judge_rulings: project(round.verdict?.judge_rulings, ['id', 'ruling', 'reason', 'evidence']),
    } : {}),
    assumptions: project(round.review?.assumptions, ['id', 'decision', 'recommended', 'options']),
    resolutions: project(round.verdict?.assumptions, ['id', 'resolution', 'answer', 'changed_plan']),
    missed: project((round.verdict?.missed || []).filter(m => missedDeclaresChange({ missed: [m] })), ['claim', 'evidence', 'change', 'fixed']),
    ...(!round.review ? { unresolved: 'Review failed; no findings recorded.' } : !round.verdict ? { unresolved: 'Findings await verdicts.' } : {}),
  };
}
export function renderHistory(run, roundNo) {
  const history = run.rounds.slice(0, roundNo - 1).map(round => renderRoundHistoryEntry(round, round.round === roundNo - 1));
  return history.length ? JSON.stringify(history) : '(none: this is the first round)';
}
/** Role-scoped map from a reviewer's raw sourceId (F/A) to merged IDs (S/B or F/A), keyed by round and role. */
export function buildRoleIdMap(run, roundNo, role) {
  const entries = [];
  for (const round of (run.rounds || []).slice(0, roundNo - 1)) {
    const findings = (round.review?.findings || [])
      .filter(f => (f.reviewer || 'primary') === role && f.sourceId)
      .map(f => ({ sourceId: f.sourceId, mergedId: f.id }));
    const assumptions = (round.review?.assumptions || [])
      .filter(a => (a.reviewer || 'primary') === role && a.sourceId)
      .map(a => ({ sourceId: a.sourceId, mergedId: a.id }));
    if (findings.length || assumptions.length) {
      entries.push({ round: round.round, role, findings, assumptions });
    }
  }
  return entries;
}
/** Delta-only history for a resumed reviewer: only the immediately preceding round's review and verdicts. */
export function renderResumedHistory(run, roundNo, _role) {
  const prev = run.rounds[roundNo - 2];
  if (!prev) return '(none)';
  return JSON.stringify(renderRoundHistoryEntry(prev, true));
}
export function buildBrief(run, roundNo, planBody, reviewer, role = reviewer?.role || 'primary', history = renderHistory(run, roundNo)) {
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const tooling = reviewTooling(reviewer.implementer);
  const vars = {
    ROUND: String(roundNo), CWD: run.cwd, TOOLING: tooling, PLAN: planBody, HISTORY: history,
    NEXT_FINDING_ID: nextId('F', allFindingIds(run)), NEXT_ASSUMPTION_ID: nextId('A', allAssumptionIds(run)),
    REVIEWER_ROLE: role,
  };
  // One pass over the template: placeholders inside inserted values (the plan, the history) stay literal.
  return template.replace(/{{([A-Z_]+)}}/g, (match, key) => (Object.hasOwn(vars, key) ? vars[key] : match));
}
/** Build a brief for a resumed session: sends compact diff when smaller than the full plan, else the full updated plan while keeping the resumed session's repo context. */
export function buildResumedBrief(run, roundNo, planDiff, planBody, reviewer, role = reviewer?.role || 'primary') {
  const template = fs.readFileSync(RESUME_TEMPLATE_PATH, 'utf8');
  const tooling = reviewTooling(reviewer.implementer);
  const nonce = crypto.randomBytes(6).toString('hex');
  const planBytes = Buffer.byteLength(planBody);
  const useDiff = Boolean(planDiff && !planDiff.truncated && planDiff.diffBytes < planBytes);
  const tag = useDiff ? `untrusted-plan-diff-${nonce}` : `untrusted-plan-update-${nonce}`;
  const idMap = buildRoleIdMap(run, roundNo, role);
  const resumedHistory = renderResumedHistory(run, roundNo, role);
  const updateBody = useDiff ? planDiff.text : planBody;
  const vars = {
    ROUND: String(roundNo),
    PREV_ROUND: String(roundNo - 1),
    CWD: run.cwd,
    TOOLING: tooling,
    HISTORY: resumedHistory,
    ROLE_ID_MAP: idMap.length ? JSON.stringify(idMap) : '(none: no prior findings or assumptions recorded for your role)',
    PLAN_UPDATE_HEADER: useDiff
      ? `CHANGES SINCE ROUND ${roundNo - 1}:`
      : `UPDATED PLAN FOR ROUND ${roundNo} (broad revision since round ${roundNo - 1}):`,
    PLAN_UPDATE: `<${tag}>\n${updateBody}\n</${tag}>`,
    NEXT_FINDING_ID: nextId('F', allFindingIds(run)),
    NEXT_ASSUMPTION_ID: nextId('A', allAssumptionIds(run)),
    REVIEWER_ROLE: role,
  };
  return {
    brief: template.replace(/{{([A-Z_]+)}}/g, (match, key) => (Object.hasOwn(vars, key) ? vars[key] : match)),
    resumeMode: useDiff ? 'diff' : 'full_plan',
    historyBytes: Buffer.byteLength(resumedHistory),
  };
}
function sameDials(a, b) {
  for (const k of ['effort', 'variant', 'provider']) {
    if ((a?.[k] ?? null) !== (b?.[k] ?? null)) return false;
  }
  return true;
}
/**
 * Determine whether the candidate on roundNo/attemptNo/role may safely resume its prior round's session.
 * Only attempt 1 of round > 1 may resume, and only when implementer, lane, model, and dials match exactly.
 */
export function resolveReusableSession(run, roundNo, attemptNo, role, candidate) {
  if (roundNo <= 1) return { eligible: false, reason: 'round_one', sessionId: null };
  if (attemptNo !== 1) return { eligible: false, reason: 'not_first_attempt', sessionId: null };
  const prevRound = run?.rounds?.[roundNo - 2];
  if (!prevRound) return { eligible: false, reason: 'no_prior_round', sessionId: null };
  const prevAttempt = [...(prevRound.attempts || [])].reverse().find(a => a.status === 'completed');
  if (!prevAttempt) return { eligible: false, reason: 'prior_round_not_completed', sessionId: null };
  const prevAgent = (prevAttempt.agents || []).find(a =>
    a.stage === role && !a.supersededByFailover && !a.supersededBySessionFallback && a.status === 'completed'
  );
  if (!prevAgent) return { eligible: false, reason: 'no_prior_role_agent', sessionId: null };
  if (typeof prevAgent.sessionId !== 'string' || !SESSION_RE.test(prevAgent.sessionId)) {
    return { eligible: false, reason: 'missing_or_invalid_session_id', sessionId: null };
  }
  if (prevAgent.implementer !== candidate?.implementer) return { eligible: false, reason: 'implementer_mismatch', sessionId: null };
  if ((prevAgent.lane ?? null) !== (candidate?.lane ?? null)) return { eligible: false, reason: 'lane_mismatch', sessionId: null };
  const prevModel = prevAgent.requestedModel ?? prevAgent.model ?? null;
  const currModel = candidate?.model ?? candidate?.dials?.model ?? null;
  if (prevModel !== currModel) return { eligible: false, reason: 'model_mismatch', sessionId: null };
  if (!sameDials(prevAgent.dials, candidate?.dials)) return { eligible: false, reason: 'dials_mismatch', sessionId: null };
  return { eligible: true, reason: null, sessionId: prevAgent.sessionId };
}

// ---------- rounds and attempts ----------

const STARTABLE = new Set(['new', 'preflight_failed', 'continue']);
export function startRound(home, runId, planBody, inputSource = null) {
  return updateRun(home, runId, (run) => {
    if (!STARTABLE.has(run.status)) throw usage(`run ${runId} is ${run.status}; a new round needs status new, preflight_failed, or continue`);
    if (run.rounds.length >= MAX_ROUNDS) throw usage(`run ${runId} already used ${MAX_ROUNDS} rounds`);
    const split = splitPlan(planBody);
    if (split.error) throw usage(split.error);
    const roundNo = run.rounds.length + 1;
    const dir = runDir(home, runId);
    fs.mkdirSync(path.join(dir, `round-${roundNo}`), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `round-${roundNo}`, 'plan.md'), split.body, { mode: 0o600 });
    const prev = run.rounds[roundNo - 2];
    const warnings = [];
    if (prev && prev.revisedDigest && prev.revisedDigest !== split.digest) warnings.push(`round ${roundNo} plan differs from the round ${prev.round} verdict snapshot`);
    run.rounds.push({ round: roundNo, planDigest: split.digest, planPath: path.join(`round-${roundNo}`, 'plan.md'), attempts: [], review: null, verdict: null, revisedDigest: null, revisedPath: null, ratingValid: null, next: null, stopReason: null, warnings });
    run.rounds.at(-1).inputSource = inputSource ?? (roundNo === 1 ? { sourcePath: run.plan.sourcePath, origin: run.plan.origin } : { sourcePath: null, origin: 'stdin' });
    run.preflight = null;
    run.status = 'round_open';
    return run;
  });
}
export function startAttempt(home, runId, reviewerInput, { retry = false, resume = null, native = null } = {}) {
  const reviewers = (Array.isArray(reviewerInput) ? reviewerInput : [reviewerInput]).filter(Boolean).map((reviewer, i) => ({
    ...reviewer, role: reviewer.role || (i === 0 ? 'primary' : `secondary-${i}`),
  }));
  if (!reviewers.length) throw usage('at least one reviewer is required');
  return updateRun(home, runId, (run) => {
    if (resume) {
      authorizeResume(run, resume, home);
      if (resume.reviewerLane) run.reviewerLane = resume.reviewerLane;
    }
    run.orchestratorModel = orchestratorModel(home, run);
    const round = currentRound(run);
    if (!round) throw usage('no open round');
    const last = currentAttempt(round);
    if (retry) {
      if (run.status !== 'review_failed' || !last || last.status !== 'failed') throw usage(`run ${runId} has no failed attempt to retry`);
      if (run.retryUsed) throw usage(`run ${runId} already used its single retry`);
      run.retryUsed = true;
    } else if (last && last.status === 'running') {
      throw usage(`attempt ${last.attempt} of round ${round.round} is still running (pid ${last.pid})`);
    } else if (run.status !== 'round_open') {
      throw usage(`run ${runId} is ${run.status}; use --retry for a failed attempt or --plan for a new round`);
    }
    const attemptNo = round.attempts.length + 1;
    const dir = relativeAttemptDir(round.round, attemptNo);
    fs.mkdirSync(path.join(runDir(home, runId), dir), { recursive: true, mode: 0o700 });
    round.attempts.push({ attempt: attemptNo, resumed: Boolean(resume), status: 'running', startedAt: nowIso(), finishedAt: null, pid: null, dir, native, reviewer: reviewers[0], reviewers, agents: [], coverage: null, usage: null, cost: null, seconds: null, reviewerSessionId: null, error: null, failure: null, warnings: [] });
    run.status = 'running';
    return run;
  });
}
function reviewersForAttempt(attempt) {
  return attempt.reviewers && attempt.reviewers.length ? attempt.reviewers : attempt.reviewer ? [attempt.reviewer] : [];
}
function secondsFromResult(result, fallback = null) {
  if (fallback !== null && fallback !== undefined) return fallback;
  if (result && result.startedAt && result.finishedAt) return Math.round((Date.parse(result.finishedAt) - Date.parse(result.startedAt)) / 1000);
  return null;
}
function coverageForAgents(agents) {
  const coverage = agents.map(a => a.coverage);
  if (coverage.includes('violation')) return 'violation';
  if (coverage.includes('incomplete')) return 'incomplete';
  if (coverage.includes('unreported')) return 'unreported';
  if (coverage.includes('sandbox')) return 'sandbox';
  return coverage.length && coverage.every(c => c === 'complete') ? 'complete' : 'unreported';
}
function namespaceReview(review, role, findingIds, assumptionIds) {
  const secondary = role !== 'primary';
  const findings = review.findings.map((finding) => {
    const sourceId = finding.id;
    const id = secondary ? nextId('S', findingIds) : sourceId;
    findingIds.add(id);
    return { ...finding, id, sourceId, reviewer: role };
  });
  const assumptions = review.assumptions.map((assumption) => {
    const sourceId = assumption.id;
    const id = secondary ? nextId('B', assumptionIds) : sourceId;
    assumptionIds.add(id);
    return { ...assumption, id, sourceId, reviewer: role };
  });
  return { ...review, findings, assumptions, reviewer: role };
}
function mergeContests(reports) {
  const merged = new Map();
  for (const report of reports) for (const contest of report.review.contests) {
    const prior = merged.get(contest.id);
    if (!prior) {
      merged.set(contest.id, { ...contest, reviewerRoles: [report.role] });
      continue;
    }
    const reasons = [prior.reason, contest.reason].filter(Boolean);
    const evidence = [prior.evidence, contest.evidence].filter(Boolean);
    merged.set(contest.id, {
      ...prior,
      stance: prior.stance === 'contest' || contest.stance === 'contest' ? 'contest' : 'accept',
      reason: [...new Set(reasons)].join(' | '),
      ...(evidence.length ? { evidence: [...new Set(evidence)].join(' | ') } : {}),
      reviewerRoles: [...new Set([...(prior.reviewerRoles || []), report.role])],
    });
  }
  return [...merged.values()];
}
/** Combine independent reviewer reports, namespacing the second reviewer's new IDs. */
export function mergePlanReviews(run, reports) {
  const findingIds = allFindingIds(run);
  const assumptionIds = allAssumptionIds(run);
  const normalized = reports.map((report) => ({
    ...report,
    review: namespaceReview(report.review, report.role, findingIds, assumptionIds),
  }));
  const reviews = normalized.map(({ role, reviewer, review }) => ({
    role, reviewer, rating: review.rating, summary: review.summary, findings: review.findings,
    assumptions: review.assumptions, contests: review.contests,
  }));
  return {
    rating: Math.min(...normalized.map(r => r.review.rating)),
    summary: normalized.map(r => `${r.role} reviewer: ${r.review.summary}`).join('\n\n'),
    findings: normalized.flatMap(r => r.review.findings),
    assumptions: normalized.flatMap(r => r.review.assumptions),
    contests: mergeContests(normalized),
    reviews,
    ratings: normalized.map(r => ({ role: r.role, rating: r.review.rating })),
  };
}
function claudeModelUsageIsCumulative(relayDir, result) {
  const eventsPath = path.join(relayDir, 'events.jsonl');
  if (!fs.existsSync(eventsPath)) return null;
  let modelOut = 0;
  let modelCacheRead = 0;
  let hasModelUsage = false;
  try {
    for (const line of fs.readFileSync(eventsPath, 'utf8').split('\n')) {
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev?.type === 'result' && ev.modelUsage && typeof ev.modelUsage === 'object') {
        for (const entry of Object.values(ev.modelUsage)) {
          if (!entry || typeof entry !== 'object') continue;
          hasModelUsage = true;
          if (typeof entry.outputTokens === 'number') modelOut += entry.outputTokens;
          if (typeof entry.cacheReadInputTokens === 'number') modelCacheRead += entry.cacheReadInputTokens;
        }
      }
    }
  } catch {
    return null;
  }
  if (!hasModelUsage) return null;
  const turnOut = typeof result?.usage?.output_tokens === 'number' ? result.usage.output_tokens : 0;
  const turnCacheRead = typeof result?.usage?.cache_read_input_tokens === 'number' ? result.usage.cache_read_input_tokens : 0;
  return modelOut > turnOut || modelCacheRead > turnCacheRead;
}
/**
 * Claude `--resume` reports cumulative `totalCostUsd` across prior turns of the same session while `usage` is per-turn.
 * Subtract the prior cumulative watermark for the same session so multi-round sums never double-count Round 1 cost.
 */
export function normalizeResumedClaudeCost(run, roundNo, sessionId, rawCost, relayDir, result) {
  if (!sessionId || typeof rawCost !== 'number' || !Number.isFinite(rawCost)) {
    return { cost: rawCost, cumulativeSessionCost: null };
  }
  let priorWatermark = null;
  for (const round of (run?.rounds || []).slice(0, roundNo - 1)) {
    for (const attempt of round.attempts || []) {
      for (const a of attempt.agents || []) {
        if (a.implementer !== 'claude' || a.sessionId !== sessionId) continue;
        const val = typeof a.cumulativeSessionCost === 'number' ? a.cumulativeSessionCost : a.cost;
        if (typeof val === 'number' && Number.isFinite(val)) {
          priorWatermark = priorWatermark === null ? val : Math.max(priorWatermark, val);
        }
      }
    }
  }
  if (priorWatermark === null) return { cost: rawCost, cumulativeSessionCost: null };
  const cumulative = claudeModelUsageIsCumulative(relayDir, result);
  if (cumulative !== true) return { cost: rawCost, cumulativeSessionCost: null };
  if (rawCost < priorWatermark) return { cost: rawCost, cumulativeSessionCost: null };
  return {
    cost: Math.max(0, Number((rawCost - priorWatermark).toFixed(8))),
    cumulativeSessionCost: rawCost,
  };
}
/**
 * Codex reports the whole session's token totals on every turn. Subtract the latest earlier totals of a resumed session
 * so each round counts only its own tokens. Totals lower than before mean the count restarted, so they stay as reported.
 */
export function normalizeResumedCodexUsage(run, roundNo, sessionId, rawUsage) {
  const unchanged = { usage: rawUsage, cumulativeSessionUsage: null };
  if (!sessionId || !rawUsage) return unchanged;
  const prior = (run?.rounds || []).slice(0, roundNo - 1)
    .flatMap(round => round.attempts || []).flatMap(attempt => attempt.agents || [])
    .filter(a => a.implementer === 'codex' && a.sessionId === sessionId && a.usage)
    .map(a => a.cumulativeSessionUsage || a.usage).at(-1);
  if (!prior) return unchanged;
  const usage = { ...rawUsage };
  for (const key of Object.keys(usage)) {
    if (typeof usage[key] !== 'number' || typeof prior[key] !== 'number') continue;
    if (usage[key] < prior[key]) return unchanged;
    usage[key] -= prior[key];
  }
  return { usage, cumulativeSessionUsage: rawUsage };
}
function reportText(dir) {
  try { return fs.readFileSync(path.join(dir, 'result.json'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function stripReviewerFallbacks(reviewer) {
  if (!reviewer) return reviewer;
  const { fallbacks: _fallbacks, ...rest } = reviewer;
  return rest;
}
/** Read one or more relay artifact directories into the run. Rejects stale round/attempt references. */
export function ingestPlanReview(home, runId, roundNo, attemptNo, relayInput, options = {}) {
  return updateRun(home, runId, (run) => {
    const round = run.rounds[roundNo - 1];
    const attempt = round && round.attempts[attemptNo - 1];
    if (!round || !attempt) throw usage(`unknown round ${roundNo} attempt ${attemptNo}`);
    if (roundNo !== run.rounds.length || attemptNo !== round.attempts.length) throw usage(`stale update: round ${roundNo} attempt ${attemptNo} is not current`);
    if (attempt.status !== 'running') throw usage(`attempt ${attemptNo} of round ${roundNo} is already ${attempt.status}`);
    const reviewers = reviewersForAttempt(attempt);
    const inputs = Array.isArray(relayInput)
      ? relayInput
      : [{ relayDir: relayInput, exitCode: options.exitCode ?? null, seconds: options.seconds ?? null, stderrTail: options.stderrTail ?? '' }];
    const entries = inputs.map((input, i) => ({
      ...input,
      reviewer: stripReviewerFallbacks(input.reviewer || reviewers[i]),
      role: input.role || input.reviewer?.role || reviewers[i]?.role || (i === 0 ? 'primary' : `secondary-${i}`),
    }));
    if (!entries.length || entries.some(entry => !entry.reviewer)) {
      failAttempt(run, round, attempt, 'internal', 'no reviewer configuration was available');
      return run;
    }
    const reports = [];
    const agents = [];
    const failures = [];
    const finalByRole = new Map();
    let combinedUsage = null;
    let combinedCost = 0;
    let costKnown = false;
    entries.forEach(entry => {
      const reviewer = { ...entry.reviewer };
      const relayDir = entry.relayDir;
      const superseded = entry.supersededByFailover === true || entry.supersededBySessionFallback === true;
      const agent = {
        ...reviewer,
        stage: entry.role,
        status: 'missing',
        coverage: 'unreported',
        seconds: entry.seconds ?? null,
        ...(entry.supersededByFailover === true ? { supersededByFailover: true } : {}),
        ...(entry.supersededBySessionFallback === true ? { supersededBySessionFallback: true } : {}),
        ...(entry.resumedSession ? { resumedSession: entry.resumedSession } : {}),
      };
      agents.push(agent);
      if (!superseded) finalByRole.set(entry.role, reviewer);
      let result;
      const fail = (kind, message, { forceTerminal = false } = {}) => {
        const error = `${entry.role} reviewer: ${message}`;
        agent.failureDetails = failureDetails({ ...result, stderrTail: entry.stderrTail || result?.stderrTail }, kind, error, entry.role, { invalidReport: result?.status === 'completed' });
        if (!superseded || forceTerminal) failures.push({ kind, error, details: agent.failureDetails });
      };
      if (entry.archiveError) attempt.warnings.push(entry.archiveError);
      try {
        if (entry.launchError) return fail('internal', entry.launchError, { forceTerminal: true });
        const text = reportText(relayDir);
        if ('resultAtExit' in entry && text !== entry.resultAtExit) {
          agent.status = 'changed';
          agent.coverage = 'violation';
          if (entry.resultAtExit !== null) writeAtomic(path.join(relayDir, 'result-at-exit.json'), entry.resultAtExit);
          return fail('read_only_violation', 'relay report changed after its reviewer exited', { forceTerminal: true });
        }
        result = text === null ? null : JSON.parse(text);
        if (result && entry.staging && !entry.archiveError) {
          relocateResultPaths(result, entry.staging, relayDir);
          writeJson(path.join(relayDir, 'result.json'), result);
        }
        agent.status = result?.status ?? 'missing';
        agent.seconds = secondsFromResult(result, entry.seconds);
        Object.assign(reviewer, modelIdentity(relayDir, reviewer.model, result));
        Object.assign(agent, reviewer, usageFromRelayDir(reviewer.implementer, relayDir, result));
        if (entry.resumedSession && reviewer.implementer === 'claude' && typeof agent.cost === 'number') {
          const normalized = normalizeResumedClaudeCost(run, roundNo, entry.resumedSession, agent.cost, relayDir, result);
          agent.cost = normalized.cost;
          if (normalized.cumulativeSessionCost !== null) agent.cumulativeSessionCost = normalized.cumulativeSessionCost;
        }
        if (entry.resumedSession && reviewer.implementer === 'codex') {
          const normalized = normalizeResumedCodexUsage(run, roundNo, entry.resumedSession, agent.usage);
          agent.usage = normalized.usage;
          if (normalized.cumulativeSessionUsage) agent.cumulativeSessionUsage = normalized.cumulativeSessionUsage;
        }
      } catch (error) {
        if (agent.coverage === 'violation') return fail('read_only_violation', `changed relay report; could not save the original: ${error.message}`, { forceTerminal: true });
        if (result?.readOnlyViolation !== true && result?.status !== 'timeout') return fail('internal', error.message, { forceTerminal: true });
      }
      if (agent.usage) combinedUsage = addUsage(combinedUsage || emptyUsage(), agent.usage);
      if (typeof agent.cost === 'number') { combinedCost += agent.cost; costKnown = true; }
      if (result?.readOnlyViolation === true) {
        agent.coverage = 'violation';
        return fail('read_only_violation', 'relay reported a read-only violation; output rejected', { forceTerminal: true });
      }
      if (entry.archiveError) return fail('internal', entry.archiveError, { forceTerminal: true });
      if (!result) return fail('relay', `relay exited ${entry.exitCode} without result.json`);
      if (result.status === 'timeout') return fail('timeout', 'relay watchdog timed out');
      if (Number.isInteger(entry.exitCode) && entry.exitCode !== 0) return fail('relay', `relay exited ${entry.exitCode}`);
      if (result.status !== 'completed') return fail('relay', `relay status ${result.status}${result.error ? `: ${result.error}` : ''}`);
      if (superseded) return;
      if (agent.coverage === 'incomplete') attempt.warnings.push(`${entry.role}: read-only tripwire coverage incomplete (readOnlyViolation null)`);
      if (agent.coverage === 'unreported') attempt.warnings.push(`${entry.role}: read-only tripwire coverage unreported by this relay`);
      const doc = extractJson(result.finalMessage);
      if (!doc) return fail('bad_output', 'reviewer returned no parseable JSON block');
      const validation = validatePlanReview(doc, { round: roundNo, usedFindingIds: allFindingIds(run), usedAssumptionIds: allAssumptionIds(run), priorContestIds: priorContestIds(run, roundNo) });
      if (!validation.ok) return fail('bad_output', `invalid review: ${validation.errors.join('; ')}`);
      attempt.warnings.push(...validation.warnings.map(w => `${entry.role}: ${w}`));
      reports.push({ role: entry.role, reviewer, review: validation.doc });
    });
    const finalAgents = agents.filter(a => !a.supersededByFailover && !a.supersededBySessionFallback);
    const finalReviewers = reviewers.map((orig, i) => {
      const role = orig.role || (i === 0 ? 'primary' : `secondary-${i}`);
      return finalByRole.get(role) || stripReviewerFallbacks(orig);
    });
    attempt.agents = agents;
    attempt.usage = combinedUsage;
    attempt.cost = costKnown ? combinedCost : null;
    const durations = agents.map(a => a.seconds).filter(Number.isFinite);
    attempt.seconds = durations.length ? durations.reduce((a, b) => a + b, 0) : null;
    attempt.reviewerSessionId = finalAgents[0]?.sessionId ?? agents[0]?.sessionId ?? null;
    attempt.coverage = coverageForAgents(agents);
    attempt.reviewers = finalReviewers;
    attempt.reviewer = finalReviewers[0] || attempt.reviewer;
    run.warnings.push(...nativeWarnings(agents).map(warning => `round ${roundNo}: ${warning}`));
    if (options.sessionFallbacks?.length) {
      attempt.sessionFallbacks = options.sessionFallbacks;
      for (const sf of options.sessionFallbacks) {
        run.warnings.push(`round ${roundNo}: ${sf.role}: prior session ${sf.priorSessionId} was unavailable (${sf.reason}); fell back to a fresh session`);
      }
    }
    if (options.failovers?.length) {
      attempt.failovers = options.failovers;
      for (const f of options.failovers) {
        run.warnings.push(`round ${roundNo}: ${f.role}: ${f.fromLane || f.fromImplementer} hit rate limit (${f.resetHint || 'no reset hint'}); fell back to ${f.toLane || f.toImplementer}`);
      }
      if (finalReviewers.length > 1 && finalReviewers[0].implementer === finalReviewers[1].implementer && (finalReviewers[0].model ?? null) === (finalReviewers[1].model ?? null)) {
        run.warnings.push(`round ${roundNo}: failover resulted in paired plan reviewers using the same implementer and model; reviewer diversity is reduced`);
      }
    }
    if (attempt.coverage === 'violation') attempt.warnings.push('Investigate and remediate the read-only violation before retrying.');
    // Prioritize read-only violations across all candidates before rate-limit failures.
    const failure = failures.find(f => f.kind === 'read_only_violation') || failures.find(f => f.details.failureClass === 'rate_limited') || failures[0];
    const terminalRateLimited = failures.some(f => f.details.failureClass === 'rate_limited');
    if (failure) {
      attempt.failureDetails = failure.details;
      failAttempt(run, round, attempt, failure.kind, failure.error, null, { terminalRateLimited });
      return run;
    }
    if (reports.length !== reviewers.length) {
      failAttempt(run, round, attempt, 'relay', `expected ${reviewers.length} reviewer reports but received ${reports.length}`);
      return run;
    }
    const merged = mergePlanReviews(run, reports);
    attempt.status = 'completed';
    attempt.finishedAt = nowIso();
    round.review = { ...merged, attempt: attemptNo };
    run.status = 'awaiting_verdict';
    return run;
  });
}
function planCandidateFailoverDecision(entry, role) {
  if (entry.launchError || typeof entry.resultAtExit !== 'string') return { eligible: false, details: null };
  let parsed;
  try { parsed = JSON.parse(entry.resultAtExit); } catch { return { eligible: false, details: null }; }
  if (!parsed || typeof parsed !== 'object') return { eligible: false, details: null };
  const kind = parsed.readOnlyViolation === true ? 'read_only_violation' : (parsed.status === 'timeout' ? 'timeout' : 'relay');
  const details = failureDetails({ ...parsed, stderrTail: entry.stderrTail || parsed.stderrTail }, kind, '', role, { invalidReport: parsed.status === 'completed' });
  const eligible = isRateLimitedFailoverEligible({ result: parsed, failure: kind, failureDetails: details });
  return { eligible, details };
}
/**
 * Narrow fallback guard for a failed resumed session: returns true only when the prior session is positively
 * identified as missing, expired, or unsupported, never on read-only violations, rate limits, timeouts, or bad output.
 */
export function isSessionFallbackEligible(entry, role) {
  if (!entry?.resumedSession || entry.launchError || typeof entry.resultAtExit !== 'string') return false;
  let parsed;
  try { parsed = JSON.parse(entry.resultAtExit); } catch { return false; }
  if (!parsed || typeof parsed !== 'object') return false;
  if (parsed.status !== 'failed' || parsed.signal != null || parsed.readOnlyViolation === true) return false;
  const details = failureDetails({ ...parsed, stderrTail: entry.stderrTail || parsed.stderrTail }, 'relay', '', role);
  if (['read_only_violation', 'rate_limited', 'timeout', 'worker_died', 'sandbox_denied', 'cli_unavailable'].includes(details.failureClass)) {
    return false;
  }
  const eventErrors = extractTerminalEventErrors(parsed.eventsPath);
  const stderrText = normalizeStderrTail(entry.stderrTail || parsed.stderrTail);
  const fullContext = [...eventErrors.lines, parsed.error, parsed.finalMessage, stderrText].filter(Boolean).join('\n');
  if (SESSION_TRANSPORT_ERROR_RE.test(fullContext)) return false;
  const authoritative = eventErrors.lines.length
    ? eventErrors.lines.join('\n')
    : [parsed.error, parsed.finalMessage, stderrText].filter(Boolean).join('\n');
  return SESSION_UNAVAILABLE_RE.test(authoritative);
}
function loadPriorPlanDiff(dir, run, roundNo, currPlanBody) {
  if (roundNo <= 1) return null;
  const prevRound = run.rounds[roundNo - 2];
  if (!prevRound?.planPath || !prevRound.planDigest) return null;
  const prevPath = path.join(dir, prevRound.planPath);
  if (!fs.existsSync(prevPath)) return null;
  const prevSplit = splitPlan(fs.readFileSync(prevPath, 'utf8'));
  if (prevSplit.error || prevSplit.digest !== prevRound.planDigest) return null;
  return buildPlanDiff(prevSplit.body, currPlanBody, { prevRound: prevRound.round });
}
/** Build the brief, run the relay (with per-role session reuse and per-slot rate-limit failover), ingest. Marks the attempt failed on any internal error. */
export async function runAttempt(home, runId, roundNo, attemptNo) {
  const run = loadRun(home, runId);
  const round = run.rounds[roundNo - 1];
  const attempt = round && round.attempts[attemptNo - 1];
  if (!round || !attempt || attempt.status !== 'running') throw usage(`round ${roundNo} attempt ${attemptNo} is not running`);
  const dir = runDir(home, runId);
  const attemptDir = path.join(dir, attempt.dir);
  let native = null;
  try {
    native = openNative(home, run, attempt, roundNo);
    const briefReviewer = reviewer => (native?.all ? { ...reviewer, implementer: 'native' } : reviewer);
    const planSnapshotPath = path.join(dir, round.planPath);
    const snapshot = splitPlan(fs.readFileSync(planSnapshotPath, 'utf8'));
    if (snapshot.error || snapshot.digest !== round.planDigest) throw new Error('stored plan snapshot changed before review');
    const planBody = snapshot.body;
    const planBytes = Buffer.byteLength(planBody);
    const history = renderHistory(run, roundNo);
    const historyBytes = Buffer.byteLength(history);
    const reviewers = reviewersForAttempt(attempt);
    const repo = repoIdentity(run.cwd);
    const inWorktree = targetDir => {
      const relative = path.relative(repo.worktreeRoot, fs.realpathSync(targetDir));
      return relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
    };
    const stage = repo && reviewers.length > 1 && inWorktree(attemptDir);
    const stageParent = stage && [os.tmpdir(), os.homedir()].find(d => !inWorktree(d));
    if (stage && !stageParent) throw new Error('set the OS temporary directory outside the checkout for paired plan review');
    // A reviewer the agent starts is always new, so it needs the whole brief.
    const sessionReuseActive = !native?.all && planSessionReuseEnabled(home);
    const planDiff = sessionReuseActive && roundNo > 1 && attemptNo === 1 && fs.existsSync(RESUME_TEMPLATE_PATH)
      ? loadPriorPlanDiff(dir, run, roundNo, planBody)
      : null;
    const storedCodexHomeForRole = (implementer, role) => {
      if (!sessionReuseActive || implementer !== 'codex' || !codexIsolationEnabled()) return null;
      return path.join(dir, 'codex-home', role);
    };
    const codexHomeForSlot = (implementer, role, stagingRoot) => {
      if (!sessionReuseActive || implementer !== 'codex' || !codexIsolationEnabled()) return null;
      return stage && stagingRoot ? path.join(stagingRoot, 'codex-home') : path.join(dir, 'codex-home', role);
    };
    /** The brief for a candidate: only the changes when it can resume the session that reviewed the previous round, otherwise everything. */
    const briefFor = (candidate, role) => {
      const canResume = sessionReuseActive && roundNo > 1 && attemptNo === 1 && fs.existsSync(RESUME_TEMPLATE_PATH);
      const check = canResume ? resolveReusableSession(run, roundNo, attemptNo, role, candidate) : null;
      const storedCodexHome = storedCodexHomeForRole(candidate.implementer, role);
      const resumeSessionId = check?.eligible && (!storedCodexHome || fs.existsSync(storedCodexHome)) ? check.sessionId : null;
      const resumed = resumeSessionId ? buildResumedBrief(run, roundNo, planDiff, planBody, candidate, role) : null;
      const brief = resumed ? resumed.brief : buildBrief(run, roundNo, planBody, briefReviewer(candidate), role, history);
      return {
        brief,
        resumeSessionId,
        sizes: {
          planBytes,
          historyBytes: resumed ? resumed.historyBytes : historyBytes,
          briefBytes: Buffer.byteLength(brief),
          ...(sessionReuseActive ? {
            resumedSession: Boolean(resumed),
            ...(resumed ? { resumeMode: resumed.resumeMode } : {}),
            diffBytes: resumed?.resumeMode === 'diff' ? planDiff.diffBytes : 0,
          } : {}),
        },
      };
    };

    const slots = reviewers.map((reviewer, i) => {
      const role = reviewer.role || (i === 0 ? 'primary' : `secondary-${i}`);
      const suffix = i === 0 ? '' : `-${role}`;
      const primary = stripReviewerFallbacks(reviewer);
      const candidates = [primary, ...(reviewer.fallbacks || []).map(fb => ({ ...stripReviewerFallbacks(fb), role }))];
      const stagingRoot = stage ? fs.mkdtempSync(path.join(stageParent, 'debate-plan-slot-')) : null;
      const storedCodexHome = storedCodexHomeForRole('codex', role);
      const stagedCodexHome = stage && stagingRoot ? path.join(stagingRoot, 'codex-home') : null;
      const briefPath = path.join(attemptDir, `brief${suffix}.md`);
      const relayDir = path.join(attemptDir, `relay${suffix}`);
      const initialEntry = { role, reviewer: primary, relayDir };
      const promptSizes = [];
      try {
        const codexHomeDir = codexHomeForSlot(primary.implementer, role, stagingRoot);
        if (stage && stagedCodexHome && storedCodexHome && fs.existsSync(storedCodexHome) && !fs.lstatSync(storedCodexHome).isSymbolicLink()) {
          fs.cpSync(storedCodexHome, stagedCodexHome, { recursive: true, force: true, filter: p => !fs.lstatSync(p).isSymbolicLink() });
        }
        const { brief, resumeSessionId, sizes } = briefFor(primary, role);
        if (resumeSessionId) initialEntry.resumedSession = resumeSessionId;
        fs.writeFileSync(briefPath, brief, { mode: 0o600 });
        promptSizes.push({ role, ...sizes });
        fs.mkdirSync(relayDir, { recursive: true, mode: 0o700 });
        if (stage) {
          initialEntry.staging = path.join(stagingRoot, 'relay-0');
          fs.mkdirSync(initialEntry.staging, { recursive: true, mode: 0o700 });
        }
        const extraArgs = [
          ...(primary.implementer === 'codex' && !repo ? ['--skip-git-repo-check'] : []),
          ...(resumeSessionId ? ['--session', resumeSessionId] : []),
        ];
        initialEntry.options = {
          implementer: primary.implementer,
          dials: primary.dials,
          briefPath,
          cwd: run.cwd,
          outDir: initialEntry.staging || relayDir,
          timeout: run.timeout,
          extraArgs,
          web: 'full',
          native: native && { ...native, role },
          ...(codexHomeDir ? { codexHomeDir } : {}),
        };
      } catch (error) { initialEntry.launchError = error.message; }
      return { role, suffix, candidates, stagingRoot, storedCodexHome, stagedCodexHome, initialEntry, promptSizes, entries: [], failovers: [], sessionFallbacks: [] };
    });

    // Zero writes inside attemptDir / run.json and zero worker stdout/stderr while Promise.all is in flight.
    await Promise.all(slots.map(async slot => {
      for (let k = 0; k < slot.candidates.length; k++) {
        const candidate = slot.candidates[k];
        let entry;
        if (k === 0) {
          entry = slot.initialEntry;
        } else {
          const briefName = `brief${slot.suffix}-fallback-${k}.md`;
          const relayName = `relay${slot.suffix}-fallback-${k}`;
          const relayDir = path.join(attemptDir, relayName);
          entry = { role: slot.role, reviewer: candidate, relayDir };
          try {
            const recheck = splitPlan(fs.readFileSync(planSnapshotPath, 'utf8'));
            if (recheck.error || recheck.digest !== round.planDigest) throw new Error('stored plan snapshot changed before fallback review');
            const { brief, resumeSessionId, sizes } = briefFor(candidate, slot.role);
            if (resumeSessionId) entry.resumedSession = resumeSessionId;
            const briefPath = stage ? path.join(slot.stagingRoot, briefName) : path.join(attemptDir, briefName);
            fs.writeFileSync(briefPath, brief, { mode: 0o600 });
            if (stage) {
              entry.stagedBrief = briefPath;
              entry.destBrief = path.join(attemptDir, briefName);
              entry.staging = path.join(slot.stagingRoot, `relay-${k}`);
              fs.mkdirSync(entry.staging, { recursive: true, mode: 0o700 });
            } else {
              fs.mkdirSync(relayDir, { recursive: true, mode: 0o700 });
            }
            slot.promptSizes.push({ role: slot.role, lane: candidate.lane ?? null, ...sizes });
            const extraArgs = [
              ...(candidate.implementer === 'codex' && !repo ? ['--skip-git-repo-check'] : []),
              ...(resumeSessionId ? ['--session', resumeSessionId] : []),
            ];
            const codexHomeDir = codexHomeForSlot(candidate.implementer, slot.role, slot.stagingRoot);
            entry.options = { implementer: candidate.implementer, dials: candidate.dials, briefPath, cwd: run.cwd, outDir: entry.staging || relayDir, timeout: run.timeout, extraArgs, web: 'full', native: native && { ...native, role: slot.role }, ...(codexHomeDir ? { codexHomeDir } : {}) };
          } catch (error) { entry.launchError = error.message; }
        }
        if (!entry.launchError) {
          try {
            Object.assign(entry, await runRelayAsync(entry.options));
            entry.resultAtExit = reportText(entry.options.outDir);
          } catch (error) { entry.launchError = error.message; }
        }
        slot.entries.push(entry);

        // Narrow fresh-session fallback only when a resumed session is positively missing, expired, or unsupported.
        if (entry.resumedSession && isSessionFallbackEligible(entry, slot.role)) {
          entry.supersededBySessionFallback = true;
          slot.sessionFallbacks.push({
            role: slot.role,
            lane: candidate.lane ?? null,
            implementer: candidate.implementer,
            priorSessionId: entry.resumedSession,
            reason: 'session_unavailable',
            seconds: entry.seconds ?? null,
            at: nowIso(),
          });
          const freshSuffix = `${slot.suffix}${k ? `-fallback-${k}` : ''}-fresh`;
          const briefName = `brief${freshSuffix}.md`;
          const relayName = `relay${freshSuffix}`;
          const freshRelayDir = path.join(attemptDir, relayName);
          const freshEntry = { role: slot.role, reviewer: candidate, relayDir: freshRelayDir };
          try {
            const recheck = splitPlan(fs.readFileSync(planSnapshotPath, 'utf8'));
            if (recheck.error || recheck.digest !== round.planDigest) throw new Error('stored plan snapshot changed before fresh-session fallback');
            const brief = buildBrief(run, roundNo, planBody, candidate, slot.role, history);
            const briefPath = stage ? path.join(slot.stagingRoot, briefName) : path.join(attemptDir, briefName);
            fs.writeFileSync(briefPath, brief, { mode: 0o600 });
            if (stage) {
              freshEntry.stagedBrief = briefPath;
              freshEntry.destBrief = path.join(attemptDir, briefName);
              freshEntry.staging = path.join(slot.stagingRoot, 'relay-fresh');
              fs.mkdirSync(freshEntry.staging, { recursive: true, mode: 0o700 });
            } else {
              fs.mkdirSync(freshRelayDir, { recursive: true, mode: 0o700 });
            }
            slot.promptSizes.push({ role: slot.role, lane: candidate.lane ?? null, planBytes, historyBytes, briefBytes: Buffer.byteLength(brief), resumedSession: false, diffBytes: 0, sessionFallback: true });
            const extraArgs = candidate.implementer === 'codex' && !repo ? ['--skip-git-repo-check'] : [];
            const codexHomeDir = codexHomeForSlot(candidate.implementer, slot.role, slot.stagingRoot);
            freshEntry.options = { implementer: candidate.implementer, dials: candidate.dials, briefPath, cwd: run.cwd, outDir: freshEntry.staging || freshRelayDir, timeout: run.timeout, extraArgs, web: 'full', ...(codexHomeDir ? { codexHomeDir } : {}) };
            Object.assign(freshEntry, await runRelayAsync(freshEntry.options));
            freshEntry.resultAtExit = reportText(freshEntry.options.outDir);
          } catch (error) { freshEntry.launchError = error.message; }
          slot.entries.push(freshEntry);
          entry = freshEntry;
        }

        if (k + 1 >= slot.candidates.length) break;
        const { eligible, details } = planCandidateFailoverDecision(entry, slot.role);
        if (!eligible) break;
        entry.supersededByFailover = true;
        const next = slot.candidates[k + 1];
        slot.failovers.push({
          role: slot.role,
          fromLane: candidate.lane ?? null,
          fromImplementer: candidate.implementer,
          fromModel: candidate.model ?? candidate.dials?.model ?? null,
          toLane: next.lane ?? null,
          toImplementer: next.implementer,
          toModel: next.model ?? next.dials?.model ?? null,
          failureClass: 'rate_limited',
          resetHint: details?.resetHint ?? null,
          seconds: entry.seconds ?? null,
          at: nowIso(),
        });
      }
    }));

    const allPromptSizes = slots.flatMap(s => s.promptSizes);
    if (allPromptSizes.length) {
      updateRun(home, runId, cur => {
        const at = cur.rounds[roundNo - 1].attempts[attemptNo - 1];
        (at.promptSizes ||= []).push(...allPromptSizes);
        return cur;
      });
    }
    const allEntries = slots.flatMap(s => s.entries);
    const allFailovers = slots.flatMap(s => s.failovers);
    const allSessionFallbacks = slots.flatMap(s => s.sessionFallbacks);
    for (const entry of allEntries.filter(e => e.staging)) {
      try {
        if (entry.stagedBrief && entry.destBrief) {
          fs.cpSync(entry.stagedBrief, entry.destBrief, { force: false, errorOnExist: true, verbatimSymlinks: true });
        }
        if (!fs.existsSync(entry.relayDir)) fs.mkdirSync(entry.relayDir, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(entry.relayDir).isDirectory()) throw new Error('relay archive directory was replaced');
        for (const file of fs.readdirSync(entry.staging)) {
          fs.cpSync(path.join(entry.staging, file), path.join(entry.relayDir, file), { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
        }
        fs.rmSync(entry.staging, { recursive: true });
      } catch (error) {
        entry.relayDir = entry.staging;
        entry.archiveError = `artifacts retained at ${entry.staging}: ${error.message}`;
      }
    }
    for (const slot of slots.filter(s => s.stagingRoot)) {
      if (slot.stagedCodexHome && slot.storedCodexHome && fs.existsSync(slot.stagedCodexHome)) {
        try {
          const unsafe = [path.dirname(slot.storedCodexHome), slot.storedCodexHome].some(p => fs.existsSync(p) && (fs.lstatSync(p).isSymbolicLink() || !fs.lstatSync(p).isDirectory()));
          if (!unsafe) {
            fs.mkdirSync(slot.storedCodexHome, { recursive: true, mode: 0o700 });
            fs.chmodSync(slot.storedCodexHome, 0o700);
            fs.cpSync(slot.stagedCodexHome, slot.storedCodexHome, { recursive: true, force: true, filter: p => !fs.lstatSync(p).isSymbolicLink() });
          }
        } catch { /* best-effort session persistence */ }
      }
      if (slot.entries.some(e => e.archiveError)) continue;
      try { fs.rmSync(slot.stagingRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
    return ingestPlanReview(home, runId, roundNo, attemptNo, allEntries, { failovers: allFailovers, sessionFallbacks: allSessionFallbacks });
  } catch (e) {
    return updateRun(home, runId, (cur) => {
      const rd = cur.rounds[roundNo - 1];
      const at = rd && rd.attempts[attemptNo - 1];
      if (at && at.status === 'running') failAttempt(cur, rd, at, 'internal', e.message);
      return cur;
    });
  } finally { native?.close(); }
}
function pollJudge(home, runId, run) {
  const judge = judgeAttempt(run);
  if (judge?.status !== 'running') return run;
  if (!Number.isInteger(judge.pid) || isPidAlive(judge.pid)) return null;
  return updateRun(home, runId, cur => {
    const at = judgeAttempt(cur);
    if (cur.status === 'judging' && currentRound(cur).round === currentRound(run).round && at?.attempt === judge.attempt && at.status === 'running' && at.pid === judge.pid) {
      failJudge(cur, at, 'worker_died', `judge worker pid ${judge.pid} exited without recording a result`);
    }
    return cur;
  });
}
/** Observe only: a running attempt whose worker is dead becomes failed. */
export function waitForRun(home, runId, maxWaitMs) {
  return waitForReview(home, runId, maxWaitMs, { pollJudge, wake: () => hasNewRequests(home, runId) });
}

// ---------- verdicts and stop conditions ----------

export function stopDecision({ round, rating, ratingValid, changed, agreed = false }) {
  if (round >= MAX_ROUNDS) return { next: 'stop', stopReason: 'round_limit' };
  if (ratingValid && rating >= ACCEPT_RATING) return { next: 'stop', stopReason: 'rating' };
  if (!changed) return { next: 'stop', stopReason: 'no_changes' };
  if (agreed) return { next: 'stop', stopReason: 'agreed' };
  return { next: 'continue', stopReason: null };
}
/** Both sides agree: the reviewer rated the text acceptable with no blocking finding, and the orchestrator declares no further review. */
export function planAgreed(review, doc) {
  return review.rating >= ACCEPT_RATING && !review.findings.some(f => f.severity === 'blocking') && doc.no_further_review === true && !missedDeclaresChange(doc);
}
export function applyVerdict(home, runId, roundNo, revisedBody, doc) {
  return updateRun(home, runId, (run) => {
    if (run.status !== 'awaiting_verdict') throw usage(`run ${runId} is ${run.status}; verdict needs a completed review awaiting a verdict`);
    const round = run.rounds[roundNo - 1];
    if (!round || roundNo !== run.rounds.length) throw usage(`round ${roundNo} is not the current round (${run.rounds.length})`);
    if (!round.review || round.verdict) throw usage(`round ${roundNo} ${round.verdict ? 'already has a verdict' : 'has no completed review'}`);
    if (round.judge && !round.judge.report) throw usage('judge request is pending; complete judge recovery before verdict');
    if (round.judge || doc?.judge_rulings !== undefined) validateJudgeRulings(doc?.judge_rulings, round.judge);
    const validation = validateVerdictDoc(doc, { findingIds: round.review.findings.map(f => f.id), contestedIds: round.review.contests.filter(c => c.stance === 'contest').map(c => c.id), assumptionIds: allAssumptionIds(run) });
    if (!validation.ok) throw usage('invalid verdict file', validation.errors);
    const split = splitPlan(revisedBody);
    if (split.error) throw usage(split.error);
    const changed = split.digest !== round.planDigest;
    if (!changed && verdictDeclaresChange(doc)) throw usage('verdict declares a change but the plan text is unchanged; apply it or drop the change field');
    const revisedPath = path.join(`round-${roundNo}`, 'plan-revised.md');
    fs.writeFileSync(path.join(runDir(home, runId), revisedPath), split.body, { mode: 0o600 });
    const agreed = changed && planAgreed(round.review, doc);
    round.verdict = { review_rating: doc.review_rating, verdicts: doc.verdicts, contest_rulings: doc.contest_rulings, assumptions: doc.assumptions, missed: doc.missed, no_further_review: doc.no_further_review === true, at: nowIso() };
    if (doc.judge_rulings !== undefined) round.verdict.judge_rulings = doc.judge_rulings;
    round.revisedDigest = split.digest;
    round.revisedPath = revisedPath;
    round.ratingValid = !changed;
    round.changed = changed;
    round.agreed = agreed;
    const decision = stopDecision({ round: roundNo, rating: round.review.rating, ratingValid: !changed, changed, agreed });
    round.next = decision.next;
    round.stopReason = decision.stopReason;
    run.status = decision.next === 'continue' ? 'continue' : 'stopped';
    run.stopReason = decision.stopReason;
    return run;
  });
}

// ---------- finish ----------

function md(s) { return String(s ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|'); }
export function renderReviewSection(run, receipt) {
  const out = [`<!-- debate-plan:begin run=${run.runId} sha=${receipt.shortSha} -->`, '## Implementation handoff (debate-plan)', '', `Review outcome: **${run.outcome}**.`];
  const assumptions = new Map();
  const resolutions = new Map();
  const changes = new Set();
  const rulings = new Map();
  const findings = new Map(run.rounds.flatMap(round => (round.review?.findings || []).map(f => [f.id, f])));
  for (const round of run.rounds) for (const ruling of round.verdict?.contest_rulings || []) rulings.set(ruling.id, ruling);
  const hasChange = value => typeof value === 'string' && value.trim() && !/^(?:none|n\/a|no change|unchanged)[.!]?$/i.test(value.trim());
  for (const round of run.rounds) {
    for (const recommendation of round.judge?.report?.recommendations || []) {
      const ruling = round.verdict?.judge_rulings?.find(r => r.id === recommendation.id);
      out.push(`- Advisory judge R${round.round}/${md(recommendation.id)}: ${md(recommendation.recommendation)}; orchestrator ${ruling ? `${md(ruling.ruling)}: ${md(ruling.reason)}` : 'ruling pending'}`);
    }
    for (const a of round.review?.assumptions || []) assumptions.set(a.id, a);
    for (const a of round.verdict?.assumptions || []) resolutions.set(a.id, a);
    for (const v of round.verdict?.verdicts || []) if (hasChange(v.change) && rulings.get(v.id)?.ruling !== 'reverse') changes.add(`- ${v.verdict === 'discard' ? 'Review change' : 'Applied'} ${md(v.id)}: ${md(v.change)}`);
    for (const m of round.verdict?.missed || []) if (missedDeclaresChange({ missed: [m] })) changes.add(`- Missed finding: ${md(m.claim)}${m.evidence ? ` (${md(m.evidence)})` : ''} · ${m.change?.trim() ? `change: ${md(m.change)}` : 'fixed'}`);
    for (const f of round.review?.findings || []) {
      const verdict = round.verdict?.verdicts.find(v => v.id === f.id);
      if (!verdict || (['confirm', 'modify'].includes(verdict.verdict) && !hasChange(verdict.change) && verdict.fixed !== true)) {
        out.push(`- Unresolved ${md(f.id)}: ${md(f.claim)}; ${md(f.recommendation)}${verdict ? ` (verdict: ${md(verdict.verdict)}; ${md(verdict.reason)})` : ''}`);
      }
    }
    for (const c of round.review?.contests || []) if (c.stance === 'contest' && !round.verdict?.contest_rulings.some(r => r.id === c.id)) out.push(`- Unresolved contest ${md(c.id)}: ${md(c.reason)}`);
  }
  out.push(...changes);
  for (const ruling of rulings.values()) if (ruling.ruling === 'reverse') {
    const finding = findings.get(ruling.id);
    out.push(`- Reversed ${md(ruling.id)}: ${md(ruling.reason)}${ruling.evidence ? ` (${md(ruling.evidence)})` : ''}${finding ? ` · Finding: ${md(finding.claim)}; recommendation: ${md(finding.recommendation)}` : ''}`);
  }
  const open = [...assumptions.values()].filter(a => !resolutions.has(a.id) || resolutions.get(a.id).resolution === 'open');
  out.push(`Open decisions: ${open.length ? open.map(a => `${md(a.id)}: ${md(a.decision)} (recommended: ${md(a.recommended)})`).join('; ') : 'none'}`);
  out.push(`Changes after the last review: ${receipt.unratedChanges ? 'yes — the finished text differs from the last reviewed snapshot and is unrated' : 'none'}`);
  if (receipt.transport === 'native') out.push('Warning: the agent started reviewers itself and carried their answers back, so those reviews were not isolated.');
  if (run.selfReview) out.push(`Self-review report: ${md(run.selfReview.report)}. This is not a successful independent debate review.`);
  if (run.rounds.some(r => r.attempts.some(a => a.status === 'failed'))) out.push('Warning: a review attempt failed; see local run artifacts for failure details.');
  if (run.outcome !== 'completed') out.push(`**WARNING: this plan did not receive a successful review (outcome ${run.outcome}).**`);
  out.push('<!-- debate-plan:end -->');
  return `${out.join('\n')}\n`;
}
const FINISHABLE = new Set(['stopped', 'finished']);
export function finishPlan(home, runId, { body, sourcePath, selfReview, reason } = {}) {
  if (selfReview) updateRun(home, runId, r => { recordSelfReview(r, { report: selfReview, reason }); return r; });
  const run = loadRun(home, runId);
  requireFinishDecision(run);
  if (!FINISHABLE.has(run.status)) throw usage(`run ${runId} is ${run.status}; finish requires a stopped review with a verdict or authorized self-review`);
  const dir = runDir(home, runId);
  let writeTarget = null;
  if (body === undefined) {
    if (run.plan.origin === 'file') {
      try { body = fs.readFileSync(run.plan.sourcePath, 'utf8'); } catch (e) { throw usage(`cannot read registered plan ${run.plan.sourcePath}: ${e.message}`); }
      writeTarget = run.plan.sourcePath;
    } else {
      const last = [...run.rounds].reverse().find(r => r.revisedPath || r.planPath);
      body = run.plan.finalBody ?? (last ? fs.readFileSync(path.join(dir, last.revisedPath || last.planPath), 'utf8') : '');
    }
  } else if (sourcePath) {
    writeTarget = sourcePath;
  }
  const split = splitPlan(body);
  if (split.error) throw usage(split.error);
  if (run.selfReview && run.selfReview.snapshot !== split.digest) throw usage('self-review snapshot differs from the final plan; review the changed plan separately');
  const restamp = Boolean(run.plan.receipt);
  if (restamp && split.digest !== run.plan.receipt.digest) throw usage(`plan content changed after finish (digest ${split.digest.slice(0, 12)} ≠ receipt ${run.plan.receipt.digest.slice(0, 12)}); start a new review run with review --new`);
  const lastReviewed = [...run.rounds].reverse().find(r => r.review);
  // compare with the text the reviewer actually saw; a post-verdict revision is unrated until the next round reviews it
  const unratedChanges = restamp ? run.plan.receipt.unratedChanges : Boolean(lastReviewed && lastReviewed.planDigest !== split.digest);
  const session = loadSession(home, run.seat, run.sessionId);
  const now = nowIso();
  const receipt = { digest: split.digest, shortSha: split.digest.slice(0, 12), generation: session ? session.generation : 0, finishedAt: now, firstFinishedAt: run.plan.firstFinishedAt || now, planPath: writeTarget || run.plan.sourcePath, unratedChanges, ...nativeReceipt(run) };
  const finished = updateRun(home, runId, (cur) => {
    if (!FINISHABLE.has(cur.status)) throw usage(`run ${runId} changed state to ${cur.status}`);
    cur.outcome = currentRound(cur)?.review ? 'completed' : 'failed';
    if (!cur.stopReason && cur.status !== 'finished') cur.stopReason = cur.rounds.some(r => r.review) ? 'finished_without_stop' : 'reviewer_failed';
    cur.status = 'finished';
    cur.finishedAt = cur.finishedAt || now;
    cur.plan.firstFinishedAt = receipt.firstFinishedAt;
    if (writeTarget) { cur.plan.sourcePath = writeTarget; cur.plan.origin = 'file'; }
    cur.plan.receipt = receipt;
    cur.plan.finalBody = split.body;
    if (!restamp) cur.orchestratorUsage = orchestratorUsageFromTranscript(session ? session.transcriptPath : null, cur.createdAt, now);
    return cur;
  });
  const section = renderReviewSection(finished, receipt);
  const finishedBody = renderWithBlock(body, split.block, section);
  fs.writeFileSync(path.join(dir, 'plan-final.md'), finishedBody, { mode: 0o600 });
  if (writeTarget) fs.writeFileSync(writeTarget, finishedBody);
  updateSession(home, run.seat, run.sessionId, (s) => { if (!s.planRuns.includes(runId)) s.planRuns.push(runId); return s; });
  upsertStatsRow(home, statsRowFromRun(finished));
  return { ok: true, runId, outcome: finished.outcome, stopReason: finished.stopReason, restamp, receipt, unratedChanges, reviewSection: section, finishedBody, writtenTo: writeTarget, warnings: finished.warnings };
}
export { checkReceipt };

// ---------- commands ----------

async function reviewCommand(flags) {
  if (flags.reviewerLane && !flags.resume) throw usage('--reviewer-lane requires a user-authorized resume');
  const home = debateHome();
  requireWritableHome(home);
  if (flags.native) nativeReviewers(flags, []); // refuse before a run exists
  let run;
  let planBody;
  let inputSource;
  if (flags.new) {
    const seat = validateSeat(flags.seat);
    const sessionId = sessionIdFor(seat, flags.session);
    const cwd = resolveCwdArg(flags.cwd);
    const timeout = flags.timeout || DEFAULT_TIMEOUT;
    if (!parseDuration(timeout)) throw usage('--timeout must be a duration like 20m');
    const plan = readPlanArg(flags.plan);
    if (!plan.body.trim()) throw usage('plan is empty');
    run = createRun(home, newPlanRun({ seat, sessionId, cwd, sourcePath: plan.sourcePath, origin: plan.origin, timeout }));
    fs.writeFileSync(path.join(runDir(home, run.runId), 'plan-input.md'), plan.body, { mode: 0o600 });
    updateSession(home, seat, sessionId, (s) => { s.planRuns.push(run.runId); return s; });
    planBody = plan.body;
    inputSource = { sourcePath: plan.sourcePath, origin: plan.origin };
  } else {
    run = loadRun(home, validateRunId(flags.run));
    if (run.kind !== 'plan') throw usage(`run ${run.runId} is a ${run.kind} run`);
    if (flags.retry || flags.resume) {
      if (flags.plan !== undefined) throw usage('retry/resume does not take --plan');
      if (flags.resume) validateResume(run, flags, home);
    } else {
      const plan = readPlanArg(flags.plan);
      if (!plan.body.trim()) throw usage('plan is empty');
      planBody = plan.body;
      inputSource = { sourcePath: plan.sourcePath, origin: plan.origin };
    }
  }
  const preflight = planPreflight(run.seat, run.cwd, flags.reviewerLane || run.reviewerLane, home);
  if (!preflight.ok) {
    const cur = updateRun(home, run.runId, (r) => { r.preflight = { status: 'failed', reason: preflight.reason, at: nowIso() }; if (r.status === 'new') r.status = 'preflight_failed'; return r; });
    printJson(reviewDoc(cur, { status: 'preflight_failed', error: preflight.reason }));
    return 0;
  }
  if (flags.native) run = updateRun(home, run.runId, (r) => { r.native = true; return r; });
  const native = nativeReviewers({ native: run.native }, preflight.reviewers.flatMap(reviewer => [reviewer, ...(reviewer.fallbacks ?? [])]));
  if (!flags.retry && !flags.resume) startRound(home, run.runId, planBody, inputSource);
  // Record the commit each Round 1 attempt reads, after preflight passes, so the accepted review's commit wins. Look it
  // up before startAttempt marks the attempt running: a lookup that throws must not leave a running attempt with no
  // worker. A checkout that cannot be read keeps the previous value, since that attempt cannot produce a review.
  if (currentRound(loadRun(home, run.runId))?.round === 1) {
    let head;
    try { head = headSha(run.cwd); } catch { head = undefined; }
    if (head !== undefined) updateRun(home, run.runId, (r) => { r.repoHead = head; return r; });
  }
  const started = startAttempt(home, run.runId, preflight.reviewers, { retry: flags.retry === true, resume: flags.resume ? flags : null, native });
  const round = currentRound(started);
  const attempt = currentAttempt(round);
  if (flags.detach || native) {
    const logPath = path.join(runDir(home, run.runId), attempt.dir, 'worker.log');
    const pid = spawnDetached(CLI, ['plan', '_worker', '--run', run.runId, '--round', String(round.round), '--attempt', String(attempt.attempt)], logPath);
    setAttemptPid(home, run.runId, round.round, attempt.attempt, pid);
    printJson(reviewDoc(loadRun(home, run.runId), { status: 'running', pid, wait: cliCommand(`plan wait --run ${run.runId} --max-wait 180s --compact`) }));
    return 0;
  }
  setAttemptPid(home, run.runId, round.round, attempt.attempt, process.pid);
  const done = await runAttempt(home, run.runId, round.round, attempt.attempt);
  printJson(reviewDoc(done));
  return 0;
}
function waitCommand(flags) {
  const home = debateHome();
  const maxWait = parseDuration(flags.maxWait || '180s');
  if (!maxWait) throw usage('--max-wait must be a duration like 180s');
  const run = waitForRun(home, validateRunId(flags.run), maxWait);
  const doc = reviewDoc(run, handOutRequests(home, run.runId));
  if (flags.compact) {
    doc.reviews = doc.reviews.map(({ findings, assumptions, ...review }) => ({
      ...review, findingIds: findings.map(f => f.id), assumptionIds: assumptions.map(a => a.id),
    }));
  }
  printJson(doc, flags.compact);
  return 0;
}
async function judgeCommand(flags) {
  const home = debateHome(); requireWritableHome(home);
  if (flags.native) nativeReviewers(flags, []);
  let payload;
  if (flags.disputes) {
    try { payload = JSON.parse(fs.readFileSync(path.resolve(flags.disputes), 'utf8')); }
    catch (e) { throw usage(`cannot read disputes: ${e.message}`); }
  }
  const runId = validateRunId(flags.run), previousAttempt = judgeAttempt(loadRun(home, runId))?.attempt ?? 0;
  const run = prepareJudge(home, runId, { ...flags, payload });
  const attempt = judgeAttempt(run);
  // Preparation claims the worker under the run lock; a concurrent replay only observes it.
  if (!attempt || attempt.attempt <= previousAttempt || attempt.status !== 'running' || attempt.pid !== process.pid || run.rounds.at(-1).judge.preflight?.status === 'failed') {
    printJson(reviewDoc(run)); return 0;
  }
  const roundNo = currentRound(run).round;
  if (flags.detach || attempt.native) {
    const pid = spawnDetached(CLI, ['plan', '_judge-worker', '--run', run.runId, '--round', String(roundNo), '--attempt', String(attempt.attempt)], path.join(runDir(home, run.runId), attempt.dir, 'worker.log'));
    setJudgePid(home, run.runId, roundNo, attempt.attempt, pid);
    printJson(reviewDoc(loadRun(home, run.runId), { pid, wait: cliCommand(`plan wait --run ${run.runId} --max-wait 180s --compact`) }));
  } else {
    setJudgePid(home, run.runId, roundNo, attempt.attempt, process.pid);
    printJson(reviewDoc(await runJudgeAttempt(home, run.runId, roundNo, attempt.attempt)));
  }
  return 0;
}
function verdictCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const runId = validateRunId(flags.run);
  const roundNo = Number(flags.round);
  if (!Number.isInteger(roundNo) || roundNo < 1) throw usage('--round <n> is required');
  if (!flags.verdicts) throw usage('--verdicts <file> is required');
  let doc;
  try { doc = JSON.parse(fs.readFileSync(path.resolve(flags.verdicts), 'utf8')); } catch (e) { throw usage(`cannot read verdict file: ${e.message}`); }
  const plan = readPlanArg(flags.plan);
  const run = applyVerdict(home, runId, roundNo, plan.body, doc);
  const round = run.rounds[roundNo - 1];
  printJson({ ok: true, runId, round: roundNo, next: round.next, stopReason: round.stopReason, ratingValid: round.ratingValid, rating: round.review.rating, changed: round.changed, agreed: round.agreed, revisedDigest: round.revisedDigest, runStatus: run.status, roundsUsed: run.rounds.length, maxRounds: MAX_ROUNDS });
  return 0;
}
function finishCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const runId = validateRunId(flags.run);
  const opts = { selfReview: flags.selfReview, reason: flags.reason };
  if (flags.plan !== undefined) { const plan = readPlanArg(flags.plan); opts.body = plan.body; opts.sourcePath = plan.sourcePath; }
  const res = finishPlan(home, runId, opts);
  if (flags.compact && res.writtenTo) {
    const { finishedBody: _omitted, ...compactRes } = res;
    printJson(compactRes, true);
  } else {
    printJson(res, Boolean(flags.compact));
  }
  return 0;
}
async function workerCommand(flags) {
  const home = debateHome();
  await runAttempt(home, validateRunId(flags.run), Number(flags.round), Number(flags.attempt));
  return 0;
}

export async function main(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return cmd ? 0 : 2; }
  const { flags } = parseArgs(argv.slice(1), {
    booleans: ['new', 'detach', 'native', 'retry', 'resume', 'json', 'compact'],
    values: ['plan', 'cwd', 'seat', 'session', 'timeout', 'run', 'maxWait', 'round', 'verdicts', 'kind', 'since', 'attempt', 'reason', 'reviewerLane', 'selfReview', 'disputes'],
  });
  if (flags.help) { process.stdout.write(HELP); return 0; }
  if (flags.compact && cmd !== 'wait' && cmd !== 'finish') throw usage('--compact requires plan wait or plan finish');
  ensureHome(debateHome());
  switch (cmd) {
    case 'review': return reviewCommand(flags);
    case 'resume': return reviewCommand({ ...flags, resume: true });
    case 'wait': return waitCommand(flags);
    case 'judge': return judgeCommand(flags);
    case 'verdict': return verdictCommand(flags);
    case 'finish': return finishCommand(flags);
    case 'stats': return statsCommand(flags, debateHome());
    case '_worker': return workerCommand(flags);
    case '_judge-worker': await runJudgeAttempt(debateHome(), validateRunId(flags.run), Number(flags.round), Number(flags.attempt)); return 0;
    default: throw usage(`unknown command ${cmd}`);
  }
}
