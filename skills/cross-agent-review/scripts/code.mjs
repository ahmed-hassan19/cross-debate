// code.mjs — `debate.mjs code`: review a local candidate commit with the `review --local` backend before completion reporting.
// Candidate lifecycle: begin (or adopt) → commit/amend → review → verdict → finish; waive, defer and
// approve-push/approve-delete are audited bookkeeping. Commands print one JSON document; diagnostics go to stderr.
// Exit 0: structured result (including preflight/backend failures); 2: usage/config error; 1: internal failure.
// Importing this module has no side effects.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  RUN_SCHEMA, MAX_ROUNDS, CODE_REVIEW_LANES, OPTIONAL_CODE_FINAL_LANE, SHA_RE, usage, nowIso, log, printJson, newEventId,
  debateHome, ensureHome, requireWritableHome, readJsonIfExists, createRun, loadRun, updateRun, runDir,
  loadSession, updateSession, loadLedger, updateLedger, auditEvent, validateSeat, sessionIdFor, sessionKey, ownsCandidate, validateSessionId, validateRunId,
  resolveCwdArg, parseDuration, git, gitText, repoIdentity, headSha, emptyTreeSha, resolveCommit, treeOf, parentsOf, branchOf, isAncestor,
  commitsInRange as listCommits, porcelainStatus, hasUnmerged, hasHiddenIndexBits, dirtySubmodules,
  remoteContains, remotePushUrls, remoteIsMirror, pushCommand, deleteCommand, githubRepoFromUrl, candidateStateFor, scanDiffForSecrets, SEATS, CLI, cliCommand,
  loadLaneConfig, readSettings, incrementalCodeReviewEnabled, codeReviewJudgeEnabled, spawnDetached, usageFromRelayDir, addUsage, emptyUsage, validateVerdictDoc, verdictDeclaresChange, missedDeclaresChange,
  orchestratorUsageFromTranscript, upsertStatsRow, appendAuditRow, statsRowFromRun, statsCommand, parseArgs,
  scopeWarning, withRepositoryScopeLock, gitCommonDir,
} from './lib/common.mjs';
import { changedFiles, changeKind, isAgentInstructionPath } from './lib/change-kind.mjs';
import {
  failReviewAttempt as failAttempt, failureDetails, needsUserDecision, validateResume, authorizeResume, recordSelfReview,
  requireFinishDecision, resolveReviewOverride, resolveFallbackChain, modelIdentity, orchestratorModel,
  currentRound, currentAttempt, setAttemptPid, waitForReview,
} from './lib/recovery.mjs';
import { handOutRequests, hasNewRequests, nativeReceipt, nativeReviewers, nativeWarnings, openNative } from './lib/reviewers/native.mjs';

const DEFAULT_TIMEOUT = '30m';
export const TERMINAL_OUTCOMES = new Set(['passed', 'waived']);

const HELP = `debate.mjs code — review a local candidate commit with the review backend before completion reporting

Usage:
  bind-session --run <id> --seat <seat> --session <workflow-id> --hook-session <native-id> --reason <text>
  begin --cwd <dir> --seat <seat> --session <id> [--base <commit>] [--plan-run <id>|none]
  begin --cwd <dir> --seat <seat> --session <id> --adopt [--base <commit>] --reason <unpublished-evidence> [--plan-run <id>|none]
  review --run <id> [--detach] [--native] [--timeout 30m] [--retry] [--plan-run <id>|none]
  resume --run <id> --seat <seat> --session <id> --reason "user authorized: <quote>" [--main-lane <lane>] [--debate-lane <lane>] [--final-lane <lane>] [--detach]
  wait --run <id> [--max-wait 180s] [--compact]
  verdict --run <id> --round <n> --verdicts <file>
  finish --run <id> [--self-review <report> --reason "user authorized: <quote>"]
  defer --cwd <dir> --seat <seat> --session <id> --reason <text>
  waive --run <id> --reason <text>
  approve-push --run <id> --remote <name> --ref <refs/heads/name> --reason <user-approval-quote>
  approve-delete --cwd <dir> --remote <name> --ref <refs/heads/name> --pr <github-pr-url> --reason <user-approval-quote>
  stats [--kind plan|code] [--seat <seat>] [--since 30d] [--json]

Seats: ${SEATS.join('|')}.
Reviewers receive the commit message and the plan the change implements. begin picks this session's newest plan for the
repository if it is finished and no earlier candidate used it; --plan-run names another one, or none.
--native asks the agent to start the reviewers; it needs options.nativeReviewers in the user's config (native --help).

Environment: DEBATE_HOME (default ~/.local/share/debate). --help never launches a model.
`;

// ---------- run model ----------

export function newCodeRun({ seat, sessionId, cwd, identity, baseSha, branch, adopted, adoptionEvidence, commitsInRange, candidateCommit, candidateTree, timeout }) {
  const now = nowIso();
  return {
    schema: RUN_SCHEMA, kind: 'code', runId: crypto.randomUUID(), seat, sessionId, sessionKey: sessionKey(seat, sessionId), cwd,
    createdAt: now, updatedAt: now, finishedAt: null, status: 'new', stopReason: null, outcome: null, retryUsed: false,
    timeout, rounds: [], warnings: [], preflight: null,
    code: { repoKey: identity.repoKey, worktreeRoot: identity.worktreeRoot, gitDir: identity.gitDir, baseSha, branch, phase: adopted ? 'candidate' : 'awaiting_commit', candidateCommit, candidateTree, adopted, adoptionEvidence, commitsInRange, reviewedTree: null, reviewedCommit: null, checks: [], secretScan: null, nothingToReview: false },
    approvals: [], waiver: null, operations: { deferrals: [] },
  };
}
function sumAgents(agents) {
  let usage = null;
  let cost = null;
  let complete = true;
  for (const a of agents || []) {
    if (a.reusedFromAttempt) continue; // counted in the attempt that ran it
    if (a.usage) usage = addUsage(usage || emptyUsage(), a.usage); else complete = false;
    if (typeof a.cost === 'number') cost = (cost ?? 0) + a.cost;
  }
  return { usage, cost, complete };
}
function priorBlockerResolved(origin, disposition, reviewedTree) {
  if (!disposition) return false;
  if (disposition.status === 'not_applicable') return true;
  if (disposition.status === 'fixed') return Boolean(reviewedTree && reviewedTree !== origin.originTree);
  return false;
}
/** Unresolved blocking findings confirmed with fixed !== true in rounds before `upToRound`. */
export function carriedBlockersForRound(run, upToRound) {
  const open = new Map();
  for (const rd of run?.rounds || []) {
    if (!rd || rd.round >= upToRound) break;
    if (rd.review?.priorBlockers) {
      for (const disp of rd.review.priorBlockers) {
        const origin = open.get(disp.id);
        if (origin && priorBlockerResolved(origin, disp, rd.candidateTree)) open.delete(disp.id);
      }
    }
    if (rd.review && rd.verdict) {
      const byId = new Map((rd.review.findings || []).map(f => [f.id, f]));
      for (const id of unfixedBlockers(rd)) {
        const f = byId.get(id);
        if (!f) continue;
        open.set(id, {
          id, originRound: rd.round, originTree: rd.candidateTree ?? null,
          file: f.file, line_start: f.line_start, line_end: f.line_end,
          claim: f.claim, evidence: f.evidence ?? '', recommendation: f.recommendation ?? '',
        });
      }
    }
  }
  return [...open.values()];
}
function unresolvedCarriedAfterReview(run, round) {
  if (!round) return [];
  const carried = carriedBlockersForRound(run, round.round);
  if (!carried.length) return [];
  const dispositions = new Map((round.review?.priorBlockers || []).map(d => [d.id, d]));
  return carried.filter(origin => !priorBlockerResolved(origin, dispositions.get(origin.id), round.candidateTree));
}
/** All unresolved blocking finding IDs as of `roundNo` (carried prior blockers plus current round's unfixed blockers). */
export function unresolvedBlockers(run, roundNo = run?.rounds?.length || 0) {
  const round = (run?.rounds || []).find(r => r.round === roundNo);
  if (!round) return [];
  const ids = unresolvedCarriedAfterReview(run, round).map(b => b.id);
  const current = Array.isArray(round.unfixedBlockers) ? round.unfixedBlockers : unfixedBlockers(round);
  for (const id of current) if (!ids.includes(id)) ids.push(id);
  return ids;
}
function priorRoundCoverageComplete(prevRound, baseSha) {
  if (!prevRound || !prevRound.review || !prevRound.candidateTree) return false;
  const attempt = (prevRound.attempts || []).find(a => a.attempt === prevRound.review.attempt) || currentAttempt(prevRound);
  if (!attempt || attempt.status !== 'completed') return false;
  if (attempt.backend?.baseSha && baseSha && attempt.backend.baseSha !== baseSha) return false;
  const activeAgents = (attempt.agents || []).filter(a => !a.supersededByFailover);
  if (!activeAgents.length) return false;
  return activeAgents.every(a => a.status === 'completed' && (a.coverage === 'complete' || a.coverage === 'sandbox'));
}
export function buildPriorRoundsDoc(run, roundNo) {
  const prior = (run.rounds || []).filter(r => r.round < roundNo && r.review);
  const prevRound = prior.at(-1) || null;
  const carried = carriedBlockersForRound(run, roundNo);
  return {
    schema: 'debate-review.prior-rounds.v1',
    round: roundNo,
    baseSha: run.code.baseSha,
    prevTree: prevRound?.candidateTree ?? null,
    prevCoverageComplete: priorRoundCoverageComplete(prevRound, run.code.baseSha),
    carriedBlockers: carried.map(({ id, originRound, file, line_start, line_end, claim, evidence, recommendation }) => ({
      id, originRound, file, line_start, line_end, claim, evidence, recommendation,
    })),
    rounds: prior.map(rd => {
      const rulings = new Map((rd.verdict?.verdicts || []).map(v => [v.id, v]));
      return {
        round: rd.round,
        findings: (rd.review.findings || []).map(f => {
          const v = rulings.get(f.id);
          return {
            id: f.id, severity: f.severity, status: f.status,
            file: f.file, line_start: f.line_start, line_end: f.line_end, claim: f.claim,
            ...(v ? { verdict: v.verdict, fixed: v.fixed === true, ...(v.change ? { change: v.change } : {}) } : {}),
          };
        }),
        ...(rd.review.priorBlockers?.length ? { priorBlockers: rd.review.priorBlockers } : {}),
      };
    }),
  };
}
function codeEarlyStopHint(run, round) {
  if (run.status !== 'awaiting_verdict' || !round?.review || round.verdict || round.round >= MAX_ROUNDS) return null;
  if (round.review.findings.some(f => f.severity === 'blocking')) return null;
  if (unresolvedCarriedAfterReview(run, round).length > 0) return null;
  return 'Zero blocking findings. If you amend only to address verified non-blocking findings in code (no Markdown, no agent instruction files, no secrets, and no missed findings declaring a change), you may set no_further_review: true in the verdict to stop as agreed without another review round. An amendment that only touches docs stops by itself.';
}
export function compactCodeDoc(doc) {
  const findings = (doc.findings || []).map((f) => {
    const out = { ...f };
    if (out.finalClaim == null || out.finalClaim === out.claim) delete out.finalClaim;
    if (out.finalAdvice && typeof out.finalAdvice === 'object') {
      const fa = out.finalAdvice;
      const sameLocation = fa.file === out.file && fa.line_start === out.line_start && fa.line_end === out.line_end;
      const sameRec = fa.recommendation === undefined || (fa.recommendation ?? '') === (out.recommendation ?? '');
      if (sameLocation && sameRec) {
        delete out.finalAdvice;
      } else {
        out.finalAdvice = {
          ...(sameLocation ? {} : { file: fa.file, line_start: fa.line_start, line_end: fa.line_end }),
          ...(sameRec ? {} : { recommendation: fa.recommendation }),
        };
      }
    }
    return out;
  });
  const agents = (doc.agents || []).map((a) => ({
    stage: a.stage,
    lane: a.lane,
    implementer: a.implementer,
    model: a.model,
    ...(a.servedModel && a.servedModel !== a.model ? { servedModel: a.servedModel } : {}),
    ...(a.transport ? { transport: a.transport, provider: a.provider } : {}),
    status: a.status,
    seconds: a.seconds,
    coverage: a.coverage,
    ...(a.failureDetails ? { failureDetails: a.failureDetails } : {}),
    ...(a.supersededByFailover ? { supersededByFailover: true } : {}),
    ...(a.reusedFromAttempt ? { reusedFromAttempt: a.reusedFromAttempt } : {}),
    ...(a.sameModelAsOrchestrator === true ? { sameModelAsOrchestrator: true } : {}),
  }));
  return { ...doc, findings, agents };
}
export function codeDoc(run, extra = {}) {
  const round = currentRound(run);
  const attempt = currentAttempt(round);
  const sums = sumAgents(attempt ? attempt.agents : []);
  const earlyStopHint = codeEarlyStopHint(run, round);
  const carried = round ? (round.review ? unresolvedCarriedAfterReview(run, round) : carriedBlockersForRound(run, round.round)) : [];
  const priorBlockers = round?.review?.priorBlockers || [];
  return {
    ok: true, runId: run.runId, kind: 'code', seat: run.seat, round: round ? round.round : 0, attempt: attempt ? attempt.attempt : 0,
    status: attempt ? attempt.status : run.preflight ? run.preflight.status : run.status,
    runStatus: run.status, stopReason: run.stopReason, outcome: run.outcome, retryUsed: run.retryUsed,
    retryAvailable: run.status === 'review_failed' && !run.retryUsed,
    needsUserDecision: needsUserDecision(run), failureDetails: attempt?.failureDetails ?? null,
    baseSha: run.code.baseSha, branch: run.code.branch, candidateCommit: run.code.candidateCommit, candidateTree: run.code.candidateTree,
    adopted: run.code.adopted, commitsInRange: run.code.commitsInRange, phase: run.code.phase,
    summary: round && round.review ? round.review.summary : null,
    findings: round && round.review ? round.review.findings : [],
    ...(priorBlockers.length ? { priorBlockers } : {}),
    ...(carried.length ? { carriedBlockers: carried.map(b => b.id) } : {}),
    assumptions: [], contests: [],
    usage: sums.usage, cost: sums.cost, tokensComplete: sums.complete, seconds: attempt ? attempt.seconds : null,
    agents: attempt ? attempt.agents : [],
    ...(attempt?.failovers?.length ? { failovers: attempt.failovers } : {}),
    orchestratorModel: run.orchestratorModel ?? null,
    secretScan: run.code.secretScan, nothingToReview: run.code.nothingToReview,
    error: attempt && attempt.error ? attempt.error : run.preflight ? run.preflight.reason : null,
    artifacts: { runDir: runDir(debateHome(), run.runId), attemptDir: attempt ? path.join(runDir(debateHome(), run.runId), attempt.dir) : null },
    warnings: [...run.warnings, ...(round ? round.warnings : []), ...((attempt && attempt.warnings) || [])],
    ...(earlyStopHint ? { earlyStopHint } : {}),
    ...extra,
  };
}

// ---------- identity helpers ----------

function identityFor(cwd) {
  const identity = repoIdentity(cwd);
  if (!identity) throw usage(`${cwd} is not inside a Git work tree`);
  return identity;
}
function requireRunIdentity(run) {
  const identity = identityFor(run.cwd);
  if (identity.repoKey !== run.code.repoKey) throw usage(`run ${run.runId} belongs to a different worktree (${run.code.worktreeRoot})`);
  return identity;
}
function requireActive(home, run) {
  const ledger = loadLedger(home, run.code.repoKey);
  if (!ledger || !ledger.active || ledger.active.runId !== run.runId) throw usage(`run ${run.runId} is not the active candidate of ${run.code.worktreeRoot}${ledger && ledger.active ? ` (active: ${ledger.active.runId})` : ''}`);
  return ledger;
}
// ---------- begin / adoption ----------

export function adoptionCheck(root, { baseArg, reason }) {
  const head = headSha(root);
  if (!head) return { ok: false, status: 'unsupported_state', reason: 'unborn HEAD: nothing to adopt' };
  if (!reason || !reason.trim()) return { ok: false, status: 'missing_evidence', reason: 'adoption requires --reason with evidence that the candidate is unpublished (observed local creation without push, or explicit user confirmation)' };
  const parents = parentsOf(root, head);
  let baseSha;
  let range;
  if (!baseArg) {
    if (parents.length > 1) return { ok: false, status: 'parent_mismatch', reason: `HEAD ${head.slice(0, 12)} has ${parents.length} parents; adoption needs a root or sole-parent candidate (merge commits are unsupported)`, expectedParents: 1, actualParents: parents };
    baseSha = parents[0] || emptyTreeSha(root, true);
    range = [{ sha: head, parents }];
  } else {
    baseSha = resolveCommit(root, baseArg);
    if (!baseSha) return { ok: false, status: 'unsupported_state', reason: `--base ${baseArg} is not a commit` };
    if (parents.length === 1 && parents[0] === baseSha) range = [{ sha: head, parents }];
    else {
      if (baseSha === head) return { ok: false, status: 'parent_mismatch', reason: 'base equals HEAD: nothing to adopt', expectedParents: [baseSha], actualParents: parents };
      if (!isAncestor(root, baseSha, head)) return { ok: false, status: 'parent_mismatch', reason: `base ${baseSha.slice(0, 12)} is not an ancestor of HEAD ${head.slice(0, 12)}`, expectedParents: [baseSha], actualParents: parents };
      range = listCommits(root, baseSha, head);
      const merge = range.find(c => c.parents.length !== 1);
      if (merge) return { ok: false, status: 'unsupported_state', reason: `commit ${merge.sha.slice(0, 12)} in ${baseSha.slice(0, 7)}..HEAD has ${merge.parents.length} parents; only non-merge ranges can be adopted` };
    }
  }
  if (range.length !== 1) return { ok: false, status: 'unsupported_state', reason: 'squash the unpublished range to one commit before begin --adopt; use a root commit or one whose sole parent is the base' };
  for (const c of range) {
    const refs = remoteContains(root, c.sha);
    if (refs.length) return { ok: false, status: 'published', reason: `commit ${c.sha.slice(0, 12)} is already on remote-tracking ref ${refs[0]}; published history is never adopted or amended` };
  }
  return { ok: true, head, baseSha, commits: range.map(c => c.sha), commitsInRange: range.length };
}

/** The plan reviewers check the candidate against. A stale plan would invite false findings, so only a clear match is automatic. */
function planForCandidate(home, { seat, sessionId, root, planRun }) {
  const describe = (run, note) => ({ runId: run.runId, title: run.plan.finalBody.trim().split('\n')[0].slice(0, 120), ...(note ? { note } : {}) });
  const finished = run => run.kind === 'plan' && run.status === 'finished' && Boolean(run.plan.finalBody?.trim());
  if (planRun === 'none') return null;
  if (planRun !== undefined) {
    const run = loadRun(home, validateRunId(planRun));
    if (!finished(run)) throw usage(`--plan-run ${planRun} is not a finished plan run`);
    return describe(run);
  }
  const session = loadSession(home, seat, sessionId);
  const saved = (ids) => (ids || []).flatMap((id) => { try { return [loadRun(home, id)]; } catch { return []; } });
  const commonDir = (dir) => { try { return gitCommonDir(dir); } catch { return null; } };
  const repo = commonDir(root);
  const latest = repo && saved(session?.planRuns).reverse().find(run => commonDir(run.cwd) === repo);
  if (!latest || !finished(latest)) return null;
  const used = saved(session.codeRuns).some(run => run.code?.planRunId === latest.runId && TERMINAL_OUTCOMES.has(run.outcome));
  return used
    ? { runId: null, note: `an earlier candidate already used plan ${latest.runId}, so reviewers will not see it; if this change also implements it, review with --plan-run ${latest.runId}` }
    : describe(latest, 'reviewers check this change against this plan; if it does not implement it, review with --plan-run none');
}

const runSaved = (home, runId) => fs.existsSync(path.join(runDir(home, runId), 'run.json'));
function beginCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const seat = validateSeat(flags.seat);
  const sessionId = sessionIdFor(seat, flags.session);
  const cwd = resolveCwdArg(flags.cwd);
  const timeout = flags.timeout || DEFAULT_TIMEOUT;
  if (!parseDuration(timeout)) throw usage('--timeout must be a duration like 30m');
  const identity = identityFor(cwd);
  const root = identity.worktreeRoot;
  const existing = loadLedger(home, identity.repoKey);
  if (existing && existing.active && runSaved(home, existing.active.runId)) {
    printJson({ ok: false, status: 'candidate_busy', runId: existing.active.runId, owner: { seat: existing.active.seat, sessionId: existing.active.sessionId }, baseSha: existing.active.baseSha, candidateCommit: existing.active.candidateCommit, reason: `worktree ${root} already has an active candidate owned by run ${existing.active.runId} (session ${existing.active.sessionId}); finish or waive it first` });
    return 0;
  }
  const head = headSha(root);
  if (!head && flags.base) throw usage('--base requires an existing HEAD in an unborn repository');
  const branch = branchOf(root);
  const plan = planForCandidate(home, { seat, sessionId, root, planRun: flags.planRun });
  let run;
  let adoption = null;
  if (flags.adopt) {
    adoption = adoptionCheck(root, { baseArg: flags.base, reason: flags.reason });
    if (!adoption.ok) { printJson({ ok: false, status: adoption.status, reason: adoption.reason, expectedParents: adoption.expectedParents ?? null, actualParents: adoption.actualParents ?? null, head }); return 0; }
    if (existing && existing.publications.some(p => adoption.commits.includes(p.commitSha))) { printJson({ ok: false, status: 'published', reason: 'a commit in the range is recorded as published in this worktree ledger', head }); return 0; }
    run = newCodeRun({ seat, sessionId, cwd, identity, baseSha: adoption.baseSha, branch, adopted: true, adoptionEvidence: flags.reason, commitsInRange: adoption.commitsInRange, candidateCommit: head, candidateTree: treeOf(root, head), timeout });
    run.warnings.push(...(adoption.commitsInRange > 1 ? [`adopted ${adoption.commitsInRange} commits (${adoption.baseSha.slice(0, 7)}..HEAD); the whole range is reviewed`] : []));
  } else {
    if (flags.reason) throw usage('--reason is only used with --adopt');
    if (flags.base) {
      const base = resolveCommit(root, flags.base);
      if (base !== head) { printJson({ ok: false, status: 'base_mismatch', reason: `--base ${flags.base} must equal current HEAD ${head.slice(0, 12)} for a fresh candidate; use --adopt for an existing commit`, head }); return 0; }
    }
    run = newCodeRun({ seat, sessionId, cwd, identity, baseSha: head || emptyTreeSha(root, true), branch, adopted: false, adoptionEvidence: null, commitsInRange: null, candidateCommit: null, candidateTree: null, timeout });
  }
  run.code.planRunId = plan?.runId ?? null;
  const key = sessionKey(seat, sessionId);
  let busy = null;
  // The run is saved before the ledger names it, so an active entry always has a run that finish or waive can load.
  run.warnings.push(...scopeWarning(cwd, home));
  createRun(home, run);
  updateLedger(home, identity, (l) => {
    if (l.active && !runSaved(home, l.active.runId)) {
      auditEvent(l, { type: 'orphan_candidate_cleared', runId: l.active.runId, seat: l.active.seat, sessionId: l.active.sessionId });
      l.active = null;
    }
    if (l.active) { busy = l.active; return l; }
    l.active = { runId: run.runId, seat, sessionId, sessionKey: key, baseSha: run.code.baseSha, branch, phase: run.code.phase, candidateCommit: run.code.candidateCommit, candidateTree: run.code.candidateTree, commitsInRange: run.code.commitsInRange, adopted: run.code.adopted, createdAt: run.createdAt };
    auditEvent(l, { type: run.code.adopted ? 'candidate_adopted' : 'candidate_begun', runId: run.runId, seat, sessionId, baseSha: run.code.baseSha, candidateCommit: run.code.candidateCommit, reason: flags.reason ?? null, commitsInRange: run.code.commitsInRange });
    return l;
  });
  if (busy) fs.rmSync(runDir(home, run.runId), { recursive: true, force: true });
  if (busy) { printJson({ ok: false, status: 'candidate_busy', runId: busy.runId, owner: { seat: busy.seat, sessionId: busy.sessionId }, reason: `worktree ${root} already has an active candidate owned by run ${busy.runId}` }); return 0; }
  const session = updateSession(home, seat, sessionId, (s) => { s.codeRuns.push(run.runId); s.cwd = s.cwd || cwd; return s; });
  if (run.code.adopted) appendAuditRow(home, { type: 'candidate_adopted', eventId: newEventId(), kind: 'code', runId: run.runId, seat, sessionId, generation: session.generation, repoKey: identity.repoKey, baseSha: run.code.baseSha, candidateCommit: head, commitsInRange: run.code.commitsInRange, reason: flags.reason, at: nowIso() });
  upsertStatsRow(home, statsRowFromRun(run));
  printJson({ ok: true, runId: run.runId, status: run.code.phase, baseSha: run.code.baseSha, branch, candidateCommit: run.code.candidateCommit, adopted: run.code.adopted, commitsInRange: run.code.commitsInRange, ...(plan ? { plan } : {}), worktreeRoot: root, repoKey: identity.repoKey, warnings: run.warnings, ...(['opencode', 'cursor'].includes(seat) ? { sessionBinding: `Use the native hook session ID directly${seat === 'opencode' ? ' (the cross-agent-review reminder in your instructions names it)' : ''}, or explicitly bind this manual token with code bind-session --run <id> --seat <seat> --session <workflow-id> --hook-session <native-id> --reason <basis>. If unknown, the first denied commit will supply the native ID and exact command.` } : {}), next: run.code.adopted ? 'review --run <id>' : 'git add -A; git commit -m "<type>: <description>" (separate tool calls), then review --run <id>' });
  return 0;
}

/** The judge of a disagreement between the reviewers. A lane the user resumed with counts as turning it on for this run. */
const judgeEnabled = (run, config) => Boolean(run.laneOverrides?.final) || codeReviewJudgeEnabled(config);
function effectiveFinalLane(run, config) {
  if (!judgeEnabled(run, config)) return null;
  if (run.laneOverrides?.final) return run.laneOverrides.final;
  if (run.laneOverrides?.main && run.laneOverrides.main !== 'review-main') return null;
  return config?.lanes && Object.hasOwn(config.lanes, OPTIONAL_CODE_FINAL_LANE) ? OPTIONAL_CODE_FINAL_LANE : null;
}

// ---------- preflight ----------

export function codePreflight(home, run, { skipLanes = false } = {}) {
  const warnings = [];
  let identity;
  try { identity = requireRunIdentity(run); } catch (e) { return { ok: false, status: 'unsupported_state', reason: e.message, warnings }; }
  const root = identity.worktreeRoot;
  const ledger = loadLedger(home, run.code.repoKey);
  if (!ledger || !ledger.active || ledger.active.runId !== run.runId) return { ok: false, status: 'unsupported_state', reason: `run ${run.runId} is not the active candidate of ${root}`, warnings };
  const state = candidateStateFor(root, ledger.active);
  if (state.state === 'unborn') return { ok: false, status: 'unsupported_state', reason: 'unborn HEAD', warnings };
  if (state.state === 'awaiting') return { ok: false, status: 'unsupported_state', reason: `no candidate commit yet: HEAD is still the base ${run.code.baseSha.slice(0, 12)}; stage and commit first`, warnings };
  if (state.state === 'unrelated') return { ok: false, status: 'unsupported_state', reason: `HEAD ${state.head.slice(0, 12)} is not a child of base ${run.code.baseSha.slice(0, 12)} or a root candidate (parents: ${(state.parents || []).map(p => p.slice(0, 12)).join(', ') || 'none'})`, warnings };
  const branch = branchOf(root);
  if (branch !== run.code.branch) return { ok: false, status: 'unsupported_state', reason: `branch changed from ${run.code.branch} to ${branch}`, warnings };
  try {
    if (hasUnmerged(root)) return { ok: false, status: 'unsupported_state', reason: 'unmerged index entries', warnings };
    if (hasHiddenIndexBits(root)) return { ok: false, status: 'unsupported_state', reason: 'skip-worktree or assume-unchanged index flags; unset them before review', warnings };
    const entries = porcelainStatus(root);
    if (entries.length) return { ok: false, status: 'unsupported_state', reason: `worktree is not clean (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}: ${entries.slice(0, 5).map(e => `${e.code.trim() || '??'} ${e.path}`).join(', ')}); stage and commit or amend every intended change`, warnings };
    const dirty = dirtySubmodules(root);
    if (dirty.length) warnings.push(`dirty submodule worktree state is not part of the candidate identity: ${dirty.join(', ')}`);
  } catch (e) {
    return { ok: false, status: 'unsupported_state', reason: e.message, warnings };
  }
  const candidateCommit = state.head;
  const candidateTree = treeOf(root, candidateCommit);
  const baseTree = treeOf(root, run.code.baseSha);
  if (candidateTree === baseTree) return { ok: false, status: 'nothing_to_review', reason: 'candidate tree equals the base tree', candidateCommit, candidateTree, warnings };
  let diff;
  try { diff = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', `${run.code.baseSha}..${candidateCommit}`, '--']).stdout; } catch (e) { return { ok: false, status: 'unsupported_state', reason: `secret scan failed: ${e.message}`, warnings }; }
  const hits = scanDiffForSecrets(diff);
  if (hits.length) return { ok: false, status: 'secrets_detected', reason: `${hits.length} potential secret(s) in the outgoing diff; inspect the locations, correct the candidate, amend, and review again`, hits, candidateCommit, candidateTree, warnings };
  const reviewers = [];
  if (!skipLanes) {
    let config;
    let settings;
    try {
      config = loadLaneConfig(root);
      settings = readSettings(home);
    } catch (e) { return { ok: false, status: 'lane_config', reason: e.message, warnings }; }
    for (const lane of CODE_REVIEW_LANES) {
      const stage = lane === 'review-main' ? 'main' : 'debate';
      const chosen = run.laneOverrides?.[stage] || lane;
      try {
        const selected = resolveReviewOverride(root, chosen, { globalOnly: true, config });
        reviewers.push(selected.reviewer, ...resolveFallbackChain(root, chosen, { config, settings, primaryImplementer: selected.reviewer.implementer }));
      } catch (e) { return { ok: false, status: 'lane_config', reason: e.message, warnings }; }
    }
    const finalLane = effectiveFinalLane(run, config);
    if (finalLane) {
      try {
        const selected = resolveReviewOverride(root, finalLane, { globalOnly: true, config });
        reviewers.push(selected.reviewer, ...resolveFallbackChain(root, finalLane, { config, settings, primaryImplementer: selected.reviewer.implementer }));
      } catch (e) { return { ok: false, status: 'lane_config', reason: e.message, warnings }; }
    }
  }
  return { ok: true, candidateCommit, candidateTree, root, warnings, hits: [], reviewers };
}

// ---------- rounds, backend, ingest ----------

export function startCodeRound(home, runId, pre) {
  return updateRun(home, runId, (run) => {
    if (!['new', 'continue'].includes(run.status)) throw usage(`run ${runId} is ${run.status}; a new round needs status new or continue`);
    if (run.rounds.length >= MAX_ROUNDS) throw usage(`run ${runId} already used ${MAX_ROUNDS} rounds`);
    // A blocked finish keeps its outcome until review; an identical tree would waste a round on the same blockers.
    if (run.outcome === 'blocked') {
      if (pre.candidateTree === run.code.reviewedTree) throw usage(`run ${runId} is blocked on an unchanged candidate tree; amend the blocker fix before review --run ${runId}`);
      run.outcome = null;
      run.finishedAt = null;
      run.stopReason = null;
    }
    const roundNo = run.rounds.length + 1;
    fs.mkdirSync(path.join(runDir(home, runId), `round-${roundNo}`), { recursive: true, mode: 0o700 });
    run.rounds.push({ round: roundNo, candidateCommit: pre.candidateCommit, candidateTree: pre.candidateTree, attempts: [], review: null, verdict: null, changed: null, next: null, stopReason: null, warnings: [...pre.warnings] });
    run.code.candidateCommit = pre.candidateCommit;
    run.code.candidateTree = pre.candidateTree;
    run.code.phase = 'candidate';
    run.preflight = null;
    run.status = 'round_open';
    return run;
  });
}
export function startCodeAttempt(home, runId, { retry = false, resume = null, pid = null, native = null } = {}) {
  return updateRun(home, runId, (run) => {
    if (resume) {
      authorizeResume(run, resume, home);
      run.laneOverrides = { ...run.laneOverrides, ...resume.overrides };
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
      throw usage(`run ${runId} is ${run.status}`);
    }
    const attemptNo = round.attempts.length + 1;
    const config = loadLaneConfig(run.cwd);
    const lanes = config.lanes;
    const finalLane = effectiveFinalLane(run, config);
    const stageLanes = [
      ['main', run.laneOverrides?.main || 'review-main'],
      ['debate', run.laneOverrides?.debate || 'review-debate'],
      ...(finalLane ? [['final', finalLane]] : []),
    ];
    const reviewers = Object.fromEntries(stageLanes.map(([stage, lane]) => {
      const entry = lanes[lane];
      return [stage, { lane, implementer: entry?.implementer ?? null, model: entry?.model ?? entry?.dials?.model ?? null }];
    }));
    const dir = path.join(`round-${round.round}`, `attempt-${attemptNo}`);
    fs.mkdirSync(path.join(runDir(home, runId), dir, 'backend'), { recursive: true, mode: 0o700 });
    round.attempts.push({ attempt: attemptNo, resumed: Boolean(resume), laneOverrides: run.laneOverrides ?? null, reviewers, status: 'running', startedAt: nowIso(), finishedAt: null, pid, dir, native, agents: [], seconds: null, error: null, failure: null, warnings: [], backend: null });
    run.status = 'running';
    return run;
  });
}
/** Join main findings and debate new_findings with final dispositions; withdrawn entries are retained. */
export function joinBackendFindings(backendRun, roundNo) {
  const main = backendRun.stages && backendRun.stages.main && backendRun.stages.main.doc;
  const debate = backendRun.stages && backendRun.stages.debate && backendRun.stages.debate.doc;
  const finalStage = backendRun.stages && backendRun.stages.final && backendRun.stages.final.doc;
  if (!main || !Array.isArray(main.findings) || !debate || !Array.isArray(debate.new_findings)) return { error: 'main/debate stage documents are missing or malformed' };
  let finalDoc = finalStage;
  if (!finalDoc) {
    if (main.findings.length === 0 && debate.new_findings.length === 0) finalDoc = { summary: main.summary || 'No material findings from either reviewer.', findings: [] };
    else return { error: 'final stage document is missing although findings exist' };
  }
  if (!Array.isArray(finalDoc.findings)) return { error: 'final stage findings are not an array' };
  const dispositions = new Map(finalDoc.findings.map(f => [f.id, f]));
  const verdicts = new Map((debate.verdicts || []).map(v => [v.id, v]));
  const mainLane = backendRun.stages?.main?.who?.lane || 'review-main';
  const debateLane = backendRun.stages?.debate?.who?.lane || 'review-debate';
  const all = [...main.findings.map(f => ({ ...f, lane: mainLane })), ...debate.new_findings.map(f => ({ ...f, lane: debateLane }))];
  const findings = [];
  for (const f of all) {
    const d = dispositions.get(f.id);
    if (!d) return { error: `finding ${f.id} has no final disposition` };
    if (!['agreed', 'contested', 'withdrawn'].includes(d.status)) return { error: `finding ${f.id} has status ${d.status}` };
    const v = verdicts.get(f.id);
    const axis = f.axis ?? d.axis ?? null;
    // Efficiency is advisory: never let it block a candidate, even from a run log written before the coercion existed.
    const severity = axis === 'efficiency' ? 'non-blocking' : (d.severity || f.severity);
    const finalAdvice = { file: d.file, line_start: d.line_start, line_end: d.line_end, recommendation: d.recommendation };
    findings.push({ id: `R${roundNo}:${f.id}`, backendId: f.id, lane: f.lane, status: d.status, severity, axis, file: f.file, line_start: f.line_start, line_end: f.line_end, claim: f.claim, evidence: f.evidence ?? '', recommendation: f.recommendation ?? d.recommendation ?? '', confidence: typeof f.confidence === 'number' ? f.confidence : null, debateVerdict: v ? v.verdict : null, debateReason: v ? v.reason : null, debateNote: d.debate_note ?? null, finalClaim: d.claim ?? null, finalAdvice });
  }
  for (const id of dispositions.keys()) if (!all.some(f => f.id === id)) return { error: `final disposition ${id} has no source finding` };
  const rawPrior = finalDoc.prior_blockers;
  const priorBlockers = [];
  if (rawPrior !== undefined) {
    if (!Array.isArray(rawPrior)) return { error: 'final stage prior_blockers is not an array' };
    const seenPrior = new Set();
    for (const p of rawPrior) {
      if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id) return { error: 'malformed prior_blockers entry in final stage' };
      if (seenPrior.has(p.id)) return { error: `duplicate prior_blockers id ${p.id} in final stage` };
      seenPrior.add(p.id);
      if (!['still_present', 'fixed', 'not_applicable'].includes(p.status)) return { error: `prior blocker ${p.id} has invalid status ${p.status}` };
      if (typeof p.evidence !== 'string' || !p.evidence.trim()) return { error: `prior blocker ${p.id} has empty evidence` };
      priorBlockers.push({ id: p.id, status: p.status, evidence: p.evidence, ...(p.debate_note ? { debateNote: p.debate_note } : {}) });
    }
  }
  return { findings, summary: finalDoc.summary || main.summary || '', priorBlockers };
}
function agentRecordFromDir(stage, dir, role, secondsFallback, { supersededByFailover = false } = {}) {
  const implementer = role ? role.implementer : null;
  const parsed = readJsonIfExists(path.join(dir, 'result.json'));
  const { usage, cost, sessionId, coverage, status, ...transport } = usageFromRelayDir(implementer, dir, parsed);
  const result = parsed || {};
  const seconds = secondsFallback ?? (result.startedAt && result.finishedAt ? Math.round((Date.parse(result.finishedAt) - Date.parse(result.startedAt)) / 1000) : null);
  const failureKind = result.status === 'timeout' ? 'timeout' : 'backend';
  const requested = role?.dials?.model ?? role?.model ?? null;
  return {
    stage, lane: role ? role.lane : null, implementer,
    model: result.model ?? requested, ...modelIdentity(dir, requested, parsed),
    failureDetails: result.status !== 'completed' ? failureDetails(result, failureKind, '', stage) : null,
    dials: { effort: result.effort ?? null, variant: result.variant ?? null },
    sessionId, seconds, usage, cost, coverage, status, ...transport,
    ...(supersededByFailover ? { supersededByFailover: true } : {}),
  };
}
function agentsFromBackend(backendDir, backendRun, attempt) {
  const who = (backendRun && backendRun.who) || attempt.reviewers || {};
  const stages = [['main', 'main'], ['debate', 'debate'], ['final', who.final ? 'final' : 'main']];
  const agents = [];
  for (const [stage, roleKey] of stages) {
    const stageLog = backendRun?.stages?.[stage];
    for (const f of stageLog?.failovers || []) {
      if (!f?.artifactDir || !fs.existsSync(path.join(f.artifactDir, 'result.json'))) continue;
      agents.push(agentRecordFromDir(stage, f.artifactDir, { implementer: f.fromImplementer, lane: f.fromLane, model: f.fromModel }, f.seconds ?? null, { supersededByFailover: true }));
    }
    const dir = path.join(backendDir, stage);
    if (!fs.existsSync(path.join(dir, 'result.json'))) continue;
    const role = stageLog?.who || who[roleKey];
    const agent = agentRecordFromDir(stage, dir, role, stageLog?.seconds ?? null);
    agents.push(stageLog?.reusedFromAttempt ? { ...agent, usage: null, cost: null, reusedFromAttempt: stageLog.reusedFromAttempt } : agent);
  }
  return agents;
}
export function ingestCodeReview(home, runId, roundNo, attemptNo, backendDir, { exitCode = null, seconds = null, stderrTail = '' } = {}) {
  return updateRun(home, runId, (run) => {
    const round = run.rounds[roundNo - 1];
    const attempt = round && round.attempts[attemptNo - 1];
    if (!round || !attempt) throw usage(`unknown round ${roundNo} attempt ${attemptNo}`);
    if (roundNo !== run.rounds.length || attemptNo !== round.attempts.length) throw usage(`stale update: round ${roundNo} attempt ${attemptNo} is not current`);
    if (attempt.status !== 'running') throw usage(`attempt ${attemptNo} of round ${roundNo} is already ${attempt.status}`);
    const backendRun = readJsonIfExists(path.join(backendDir, 'run.json'));
    attempt.agents = agentsFromBackend(backendDir, backendRun, attempt).map(a => ({ ...a, sameModelAsOrchestrator: run.orchestratorModel && a.servedModel ? run.orchestratorModel === a.servedModel : null }));
    if (backendRun?.failovers?.length) {
      attempt.failovers = backendRun.failovers;
      for (const f of backendRun.failovers) {
        run.warnings.push(`round ${roundNo}: ${f.stage}: ${f.fromLane || f.fromImplementer} hit rate limit (${f.resetHint || 'no reset hint'}); fell back to ${f.toLane || f.toImplementer}`);
      }
    }
    for (const w of backendRun?.warnings || []) {
      if (/reviewer diversity is reduced|^author intent:/i.test(w)) run.warnings.push(`round ${roundNo}: ${w}`);
    }
    const skipped = backendRun?.stages?.debate?.skipped;
    if (skipped) run.warnings.push(`round ${roundNo}: only one reviewer ran, because the change only touches ${skipped}`);
    run.warnings.push(...nativeWarnings(attempt.agents).map(warning => `round ${roundNo}: ${warning}`));
    attempt.seconds = seconds;
    attempt.backend = { dir: backendDir, exitCode, baseSha: backendRun && backendRun.base ? backendRun.base.sha : null, snapshotCommit: backendRun ? backendRun.snapshotCommit ?? null : null, finishedAt: backendRun ? backendRun.finishedAt ?? null : null };
    if (attempt.agents.some(a => a.coverage === 'violation')) { failAttempt(run, round, attempt, 'read_only_violation', 'a reviewer relay reported a read-only violation; output rejected'); return run; }
    for (const a of attempt.agents) {
      if (a.coverage === 'incomplete') attempt.warnings.push(`${a.stage}: read-only tripwire coverage incomplete (readOnlyViolation null)`);
      if (a.coverage === 'unreported') attempt.warnings.push(`${a.stage}: read-only tripwire coverage unreported`);
    }
    const failedAgent = attempt.agents.find(a => !a.supersededByFailover && a.failureDetails);
    if (failedAgent) attempt.failureDetails = failedAgent.failureDetails;
    // A completed relay can still fail the backend's JSON/output contract.
    const unparsed = !failedAgent && exitCode !== 0 && attempt.agents.find(a => !a.supersededByFailover && !backendRun?.stages?.[a.stage]?.doc);
    if (unparsed) {
      const result = readJsonIfExists(path.join(backendDir, unparsed.stage, 'result.json')) || {};
      attempt.failureDetails = failureDetails({ ...result, stderrTail }, 'bad_output', 'reviewer output did not produce a parsed stage', unparsed.stage);
    }
    if (exitCode !== 0 || failedAgent) { failAttempt(run, round, attempt, unparsed ? 'bad_output' : 'backend', `review backend exited ${exitCode}${failedAgent ? `; ${failedAgent.stage}: ${failedAgent.failureDetails.failureClass}` : ''}${stderrTail ? `: ${stderrTail.split('\n').filter(Boolean).slice(-3).join(' | ')}` : ''}`); return run; }
    if (!backendRun || backendRun.schema !== 'debate-review.run.v1') { failAttempt(run, round, attempt, 'bad_output', 'backend wrote no debate-review.run.v1 run.json'); return run; }
    if (!backendRun.base || backendRun.base.sha !== run.code.baseSha) { failAttempt(run, round, attempt, 'bad_output', `backend base ${backendRun.base ? backendRun.base.sha : 'missing'} does not match candidate base ${run.code.baseSha}`); return run; }
    if (backendRun.snapshotCommit !== round.candidateCommit) { failAttempt(run, round, attempt, 'bad_output', `backend snapshot ${backendRun.snapshotCommit} does not match candidate ${round.candidateCommit}`); return run; }
    const joined = joinBackendFindings(backendRun, roundNo);
    if (joined.error) { failAttempt(run, round, attempt, 'bad_output', joined.error); return run; }
    attempt.status = 'completed';
    attempt.finishedAt = nowIso();
    round.review = { findings: joined.findings, summary: joined.summary, attempt: attemptNo, ...(joined.priorBlockers.length ? { priorBlockers: joined.priorBlockers } : {}) };
    run.code.reviewedTree = round.candidateTree;
    run.code.reviewedCommit = round.candidateCommit;
    if (run.code.commitsInRange > 1) attempt.warnings.push(`candidate spans ${run.code.commitsInRange} commits; the whole ${run.code.baseSha.slice(0, 7)}..HEAD range was reviewed`);
    try { const head = headSha(run.code.worktreeRoot); if (head && head !== round.candidateCommit) attempt.warnings.push(`HEAD moved to ${head.slice(0, 12)} during review; the reviewed candidate is ${round.candidateCommit.slice(0, 12)}`); } catch { /* observational */ }
    run.status = 'awaiting_verdict';
    return run;
  });
}
/**
 * Earlier attempts of this round whose finished stages a new attempt may reuse, newest first. A read-only violation
 * rejects all output, so nothing from that attempt or before it counts.
 */
function reusableAttempts(home, run, round, attemptNo) {
  const earlier = round.attempts.filter(a => a.attempt < attemptNo).reverse();
  const violation = earlier.findIndex(a => a.failure === 'read_only_violation' || (a.agents || []).some(agent => agent.coverage === 'violation'));
  return (violation < 0 ? earlier : earlier.slice(0, violation))
    .map(a => ({ attempt: a.attempt, dir: path.join(runDir(home, run.runId), a.dir, 'backend') }));
}
export async function runCodeAttempt(home, runId, roundNo, attemptNo) {
  const run = loadRun(home, runId);
  const round = run.rounds[roundNo - 1];
  const attempt = round && round.attempts[attemptNo - 1];
  if (!round || !attempt || attempt.status !== 'running') throw usage(`round ${roundNo} attempt ${attemptNo} is not running`);
  const attemptDir = path.join(runDir(home, runId), attempt.dir);
  const backendDir = path.join(attemptDir, 'backend');
  let native = null;
  try {
    native = openNative(home, run, attempt, roundNo);
    const config = loadLaneConfig(run.code.worktreeRoot);
    const finalLane = effectiveFinalLane(run, config);
    const kind = roundNo === 1 ? changeKind(changedFiles(run.code.worktreeRoot, run.code.baseSha, round.candidateCommit)) : 'code';
    let plan = null;
    if (run.code.planRunId) {
      try { plan = { runId: run.code.planRunId, body: loadRun(home, run.code.planRunId).plan.finalBody }; } catch (e) {
        updateRun(home, runId, (cur) => { cur.warnings.push(`round ${roundNo}: author intent: reviewers did not see the plan: ${e.message}`); return cur; });
      }
    }
    const reviewOpts = {
      local: true,
      repoDir: run.code.worktreeRoot,
      base: run.code.baseSha,
      mainLane: run.laneOverrides?.main || 'review-main',
      debateLane: run.laneOverrides?.debate || 'review-debate',
      ...(finalLane ? { finalLane } : {}),
      globalLanesOnly: true,
      candidate: { judge: judgeEnabled(run, config), singleReviewer: kind === 'code' ? null : kind },
      outDir: backendDir,
      reuseFrom: reusableAttempts(home, run, round, attemptNo),
      timeout: run.timeout,
      native,
      plan,
    };
    if (roundNo >= 2) {
      const incEnabled = incrementalCodeReviewEnabled(home);
      const carried = carriedBlockersForRound(run, roundNo);
      if (incEnabled || carried.length > 0) {
        const priorDoc = buildPriorRoundsDoc(run, roundNo);
        const priorPath = path.join(attemptDir, 'prior-rounds.json');
        fs.writeFileSync(priorPath, JSON.stringify(priorDoc, null, 2), { mode: 0o600 });
        reviewOpts.priorRounds = priorPath;
        if (incEnabled && priorDoc.prevTree && priorDoc.prevCoverageComplete) {
          reviewOpts.prevTree = priorDoc.prevTree;
        }
      }
    }
    const { runReview } = await import('./review.mjs');
    const started = Date.now();
    let exitCode = 0;
    let stdout = '';
    let stderr = '';
    try {
      const res = await runReview(reviewOpts, { quiet: true });
      exitCode = res?.exitCode ?? 0;
      stdout = res?.stdout || '';
      stderr = res?.stderr || '';
    } catch (err) {
      exitCode = typeof err?.exitCode === 'number' ? err.exitCode : 1;
      stderr = `${err?.capturedStderr || ''}debate-review: ${err?.message || String(err)}\n`;
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    fs.writeFileSync(path.join(attemptDir, 'backend-stdout.txt'), stdout, { mode: 0o600 });
    fs.writeFileSync(path.join(attemptDir, 'backend-stderr.txt'), stderr, { mode: 0o600 });
    return ingestCodeReview(home, runId, roundNo, attemptNo, backendDir, { exitCode, seconds, stderrTail: stderr.split('\n').slice(-20).join('\n') });
  } catch (e) {
    return updateRun(home, runId, (cur) => {
      const rd = cur.rounds[roundNo - 1];
      const at = rd && rd.attempts[attemptNo - 1];
      if (at && at.status === 'running') failAttempt(cur, rd, at, 'internal', e.message);
      return cur;
    });
  } finally { native?.close(); }
}
export function waitForCodeRun(home, runId, maxWaitMs) {
  return waitForReview(home, runId, maxWaitMs, { wake: () => hasNewRequests(home, runId) });
}

async function reviewCommand(flags) {
  if ((flags.mainLane !== undefined || flags.debateLane !== undefined || flags.finalLane !== undefined) && !flags.resume) throw usage('lane overrides require a user-authorized resume');
  const home = debateHome();
  requireWritableHome(home);
  const run = loadRun(home, validateRunId(flags.run));
  if (run.kind !== 'code') throw usage(`run ${run.runId} is a ${run.kind} run`);
  if (flags.resume) {
    validateResume(run, flags, home);
    flags.overrides = {};
    if (flags.mainLane !== undefined) {
      if (!flags.mainLane.trim()) throw usage('--main-lane requires a lane name');
      flags.overrides.main = flags.mainLane;
    }
    if (flags.debateLane !== undefined) {
      if (!flags.debateLane.trim()) throw usage('--debate-lane requires a lane name');
      flags.overrides.debate = flags.debateLane;
    }
    if (flags.finalLane !== undefined) {
      if (!flags.finalLane.trim()) throw usage('--final-lane requires a lane name');
      flags.overrides.final = flags.finalLane;
    }
    run.laneOverrides = { ...run.laneOverrides, ...flags.overrides };
  }
  if (flags.timeout) { if (!parseDuration(flags.timeout)) throw usage('--timeout must be a duration like 30m'); updateRun(home, run.runId, (r) => { r.timeout = flags.timeout; return r; }); }
  requireActive(home, run);
  const plan = flags.planRun === undefined ? undefined : planForCandidate(home, { planRun: flags.planRun });
  // Saved before preflight, so a rerun after a failed check keeps the choice.
  if (plan !== undefined) updateRun(home, run.runId, (r) => { r.code.planRunId = plan?.runId ?? null; return r; });
  if (flags.native) { nativeReviewers(flags, []); run.native = true; }
  const pre = codePreflight(home, run);
  if (!pre.ok) {
    const cur = updateRun(home, run.runId, (r) => {
      r.preflight = { status: pre.status, reason: pre.reason, at: nowIso() };
      if (pre.status === 'secrets_detected') r.code.secretScan = { at: nowIso(), clean: false, hits: pre.hits, candidateCommit: pre.candidateCommit };
      if (pre.status === 'nothing_to_review') { r.code.nothingToReview = true; r.code.candidateCommit = pre.candidateCommit; r.code.candidateTree = pre.candidateTree; }
      if (pre.candidateCommit) { r.code.candidateCommit = pre.candidateCommit; r.code.candidateTree = pre.candidateTree; r.code.phase = 'candidate'; }
      return r;
    });
    if (pre.candidateCommit) updateLedger(home, { repoKey: run.code.repoKey, worktreeRoot: run.code.worktreeRoot, gitDir: run.code.gitDir }, (l) => { if (l.active && l.active.runId === run.runId) { l.active.candidateCommit = pre.candidateCommit; l.active.candidateTree = pre.candidateTree; l.active.phase = 'candidate'; } return l; });
    printJson(codeDoc(cur, { status: pre.status, error: pre.reason, secretHits: pre.hits ?? [], roundConsumed: false }));
    return 0;
  }
  const native = nativeReviewers({ native: run.native }, pre.reviewers);
  updateRun(home, run.runId, (r) => { r.code.secretScan = { at: nowIso(), clean: true, hits: [], candidateCommit: pre.candidateCommit }; if (run.native) r.native = true; return r; });
  if (!flags.retry && !flags.resume) startCodeRound(home, run.runId, pre);
  else updateRun(home, run.runId, (r) => { const rd = currentRound(r); if (rd && rd.candidateCommit !== pre.candidateCommit) throw usage(`candidate moved to ${pre.candidateCommit.slice(0, 12)} since round ${rd.round} started; the retry must review the same commit`); return r; });
  updateLedger(home, { repoKey: run.code.repoKey, worktreeRoot: run.code.worktreeRoot, gitDir: run.code.gitDir }, (l) => { if (l.active && l.active.runId === run.runId) { l.active.candidateCommit = pre.candidateCommit; l.active.candidateTree = pre.candidateTree; l.active.phase = 'candidate'; } return l; });
  const started = startCodeAttempt(home, run.runId, { retry: flags.retry === true, resume: flags.resume ? flags : null, pid: flags.detach || native ? null : process.pid, native });
  const round = currentRound(started);
  const attempt = currentAttempt(round);
  if (flags.detach || native) {
    const logPath = path.join(runDir(home, run.runId), attempt.dir, 'worker.log');
    const pid = spawnDetached(CLI, ['code', '_worker', '--run', run.runId, '--round', String(round.round), '--attempt', String(attempt.attempt)], logPath);
    setAttemptPid(home, run.runId, round.round, attempt.attempt, pid);
    printJson(codeDoc(loadRun(home, run.runId), { status: 'running', pid, wait: cliCommand(`code wait --run ${run.runId} --max-wait 180s --compact`) }));
    return 0;
  }
  printJson(codeDoc(await runCodeAttempt(home, run.runId, round.round, attempt.attempt)));
  return 0;
}
function waitCommand(flags) {
  const maxWait = parseDuration(flags.maxWait || '180s');
  if (!maxWait) throw usage('--max-wait must be a duration like 180s');
  const run = waitForCodeRun(debateHome(), validateRunId(flags.run), maxWait);
  const doc = codeDoc(run, handOutRequests(debateHome(), run.runId));
  printJson(flags.compact ? compactCodeDoc(doc) : doc, Boolean(flags.compact));
  return 0;
}

// ---------- verdict ----------

export function unfixedBlockers(round) {
  if (!round.review || !round.verdict) return [];
  const verdictOf = new Map(round.verdict.verdicts.map(v => [v.id, v]));
  return round.review.findings.filter(f => { const v = verdictOf.get(f.id); return f.severity === 'blocking' && v && (v.verdict === 'confirm' || v.verdict === 'modify') && v.fixed !== true; }).map(f => f.id);
}
/** Why an amended candidate needs no other round, or null. */
function agreementReason(root, round, doc, run) {
  if (!round.changed || missedDeclaresChange(doc)) return null;
  if (run && unresolvedCarriedAfterReview(run, round).length > 0) return null;
  const rulings = new Map(doc.verdicts.map(v => [v.id, v]));
  const blockers = round.review.findings.filter(f => f.severity === 'blocking');
  if (blockers.some(f => {
    const ruling = rulings.get(f.id);
    return ruling.verdict !== 'discard' || ruling.fixed || ruling.change?.trim();
  })) return null;
  const trees = [round.candidateTree, round.headAfter.tree];
  let amendDiff;
  try { amendDiff = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=none', ...trees, '--']).stdout; } catch { return null; }
  if (scanDiffForSecrets(amendDiff).length) return null;
  const files = changedFiles(root, ...trees);
  if (changeKind(files) === 'docs') {
    if (!blockers.every(f => rulings.get(f.id).evidence?.trim())) return null;
    const discarded = blockers.length ? `; discarded with evidence: ${blockers.map(f => f.id).join(', ')}` : '';
    return `Only docs changed after a review without blocking problems: ${files.map(f => f.path).join(', ')}${discarded}`;
  }
  if (!doc.no_further_review) return null;
  if (files.some(f => isAgentInstructionPath(f.path) || /\.(?:md|markdown|mdx)$/i.test(f.path))) return null;
  const hasAdvisoryFix = round.review.findings.some(f => {
    const ruling = rulings.get(f.id);
    return f.severity === 'non-blocking' && ruling.verdict !== 'discard' && (ruling.fixed || ruling.change?.trim());
  });
  return hasAdvisoryFix && blockers.every(f => f.status === 'withdrawn') ? 'Addressed non-blocking findings' : null;
}
export function applyCodeVerdict(home, runId, roundNo, doc) {
  const run = loadRun(home, runId);
  const identity = requireRunIdentity(run);
  const ledger = requireActive(home, run);
  const state = candidateStateFor(identity.worktreeRoot, ledger.active);
  if (state.state !== 'candidate') throw usage(`HEAD ${String(state.head).slice(0, 12)} is not on the candidate lineage of base ${run.code.baseSha.slice(0, 12)}; restore the candidate before recording a verdict`);
  if (branchOf(identity.worktreeRoot) !== run.code.branch) throw usage(`branch changed from ${run.code.branch}`);
  const headTree = treeOf(identity.worktreeRoot, state.head);
  const updated = updateRun(home, runId, (cur) => {
    if (cur.status !== 'awaiting_verdict') throw usage(`run ${runId} is ${cur.status}; verdict needs a completed review awaiting a verdict`);
    const round = cur.rounds[roundNo - 1];
    if (!round || roundNo !== cur.rounds.length) throw usage(`round ${roundNo} is not the current round (${cur.rounds.length})`);
    if (!round.review || round.verdict) throw usage(`round ${roundNo} ${round.verdict ? 'already has a verdict' : 'has no completed review'}`);
    const validation = validateVerdictDoc(doc, { findingIds: round.review.findings.map(f => f.id), contestedIds: [], assumptionIds: new Set(), code: true });
    if (!validation.ok) throw usage('invalid verdict file', validation.errors);
    if (headTree === round.candidateTree && verdictDeclaresChange(doc)) throw usage('verdict declares a correction but the candidate tree is unchanged; amend the actual fix first');
    const changed = headTree !== round.candidateTree;
    round.verdict = { review_rating: doc.review_rating, verdicts: doc.verdicts, contest_rulings: doc.contest_rulings, assumptions: doc.assumptions, missed: doc.missed, checks: doc.checks || [], no_further_review: doc.no_further_review === true, at: nowIso() };
    round.changed = changed;
    round.headAfter = { commit: state.head, tree: headTree };
    round.unfixedBlockers = unfixedBlockers(round);
    round.agreementReason = agreementReason(identity.worktreeRoot, round, doc, cur);
    round.agreed = Boolean(round.agreementReason);
    cur.code.checks.push(...(doc.checks || []).map(c => ({ ...c, round: roundNo })));
    let decision;
    if (roundNo >= MAX_ROUNDS) decision = { next: 'stop', stopReason: 'round_limit' };
    else if (!changed) decision = { next: 'stop', stopReason: 'no_changes' };
    else if (round.agreed) decision = { next: 'stop', stopReason: 'agreed' };
    else decision = { next: 'continue', stopReason: null };
    round.next = decision.next;
    round.stopReason = decision.stopReason;
    cur.status = decision.next === 'continue' ? 'continue' : 'stopped';
    cur.stopReason = decision.stopReason;
    cur.code.candidateCommit = state.head;
    cur.code.candidateTree = headTree;
    return cur;
  });
  updateLedger(home, identity, (l) => { if (l.active && l.active.runId === runId) { l.active.candidateCommit = state.head; l.active.candidateTree = headTree; } return l; });
  return updated;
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
  const run = applyCodeVerdict(home, runId, roundNo, doc);
  const round = run.rounds[roundNo - 1];
  printJson({ ok: true, runId, round: roundNo, next: round.next, stopReason: round.stopReason, changed: round.changed, agreed: round.agreed, agreementReason: round.agreementReason, unfixedBlockers: round.unfixedBlockers, candidateCommit: run.code.candidateCommit, reviewedCommit: run.code.reviewedCommit, changedAfterReview: run.code.candidateTree !== run.code.reviewedTree, runStatus: run.status, roundsUsed: run.rounds.length, maxRounds: MAX_ROUNDS });
  return 0;
}

// ---------- finish / waive / defer / approve-push ----------

export function computeOutcome(run, currentTree) {
  const last = currentRound(run);
  if (!last) {
    if (run.code.nothingToReview) return 'nothing_to_review';
    if (run.preflight && run.preflight.status === 'secrets_detected') return 'secrets_detected';
    if (run.preflight) return 'unsupported_state';
    return null;
  }
  const attempt = currentAttempt(last);
  if (attempt && attempt.status === 'failed') return attempt.failure === 'bad_output' ? 'bad_output' : 'failed';
  if (!last.verdict) return null;
  const verdictTree = last.headAfter?.tree ?? (last.changed ? null : run.code.reviewedTree);
  if (currentTree !== verdictTree) return 'changed_after_review';
  if (last.stopReason !== 'agreed' && currentTree !== run.code.reviewedTree) return 'changed_after_review';
  if (unresolvedBlockers(run).length) return last.round >= MAX_ROUNDS ? 'exhausted_with_blockers' : 'blocked';
  return 'passed';
}
function closeCandidate(home, run, identity, outcome, extra = {}) {
  const key = run.sessionKey;
  updateLedger(home, identity, (l) => {
    // A repeated finish reconciles a ledger left behind by an interrupted one without duplicating its receipt.
    const recorded = TERMINAL_OUTCOMES.has(outcome) && l.receipts.some(r => r.runId === run.runId && r.outcome === outcome);
    const owns = l.active && l.active.runId === run.runId;
    if (recorded && !owns) return l;
    if (!recorded) l.receipts.push({ runId: run.runId, sessionKey: key, seat: run.seat, sessionId: run.sessionId, commitSha: run.code.candidateCommit, treeId: run.code.candidateTree, baseSha: run.code.baseSha, outcome, finishedAt: run.finishedAt, ...extra });
    if (TERMINAL_OUTCOMES.has(outcome) && owns) l.active = null;
    auditEvent(l, { type: outcome === 'waived' ? 'candidate_waived' : 'candidate_finished', runId: run.runId, seat: run.seat, sessionId: run.sessionId, outcome, commitSha: run.code.candidateCommit });
    return l;
  });
}
function finishCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const runId = validateRunId(flags.run);
  if (flags.selfReview) updateRun(home, runId, r => { recordSelfReview(r, { report: flags.selfReview, reason: flags.reason }); return r; });
  const run = loadRun(home, runId);
  requireFinishDecision(run);
  if (run.kind !== 'code') throw usage(`run ${run.runId} is a ${run.kind} run`);
  if (run.status === 'finished' || (run.status === 'continue' && run.outcome === 'blocked')) {
    const identity = TERMINAL_OUTCOMES.has(run.outcome) ? repoIdentity(run.cwd) : null;
    if (identity && identity.repoKey === run.code.repoKey) closeCandidate(home, run, identity, run.outcome, { ...(run.code.unreviewedAmendment ? { unreviewedAmendment: true, reviewedCommit: run.code.reviewedCommit } : {}), ...nativeReceipt(run) });
    printJson({ ok: true, runId: run.runId, outcome: run.outcome, candidateCommit: run.code.candidateCommit, unreviewedAmendment: run.code.unreviewedAmendment === true, ...nativeReceipt(run), repeated: true, warnings: run.warnings }); upsertStatsRow(home, statsRowFromRun(run)); return 0; }
  if (['running', 'awaiting_verdict', 'round_open', 'continue'].includes(run.status)) throw usage(`run ${run.runId} is ${run.status}; ${run.status === 'awaiting_verdict' ? 'record the verdict first' : 'a review attempt is open'}`);
  const identity = requireRunIdentity(run);
  const ledger = requireActive(home, run);
  const root = identity.worktreeRoot;
  const state = candidateStateFor(root, ledger.active);
  if (state.state !== 'candidate') throw usage(`HEAD ${String(state.head).slice(0, 12)} is not the candidate lineage of base ${run.code.baseSha.slice(0, 12)}`);
  if (branchOf(root) !== run.code.branch) throw usage(`branch changed from ${run.code.branch}`);
  const entries = porcelainStatus(root);
  if (entries.length) throw usage(`worktree is not clean (${entries.length} entries); stage and amend before finishing`);
  const tree = treeOf(root, state.head);
  if (run.selfReview && run.selfReview.snapshot !== state.head) throw usage('self-review snapshot differs from HEAD; review the changed candidate separately');
  const outcome = computeOutcome(run, tree);
  if (!outcome) throw usage(`run ${run.runId} has no completed review and verdict; run review first`);
  // an agreed stop passes a tree the reviewer never saw; the receipt, report and push request all say so
  const unreviewedAmendment = outcome === 'passed' && tree !== run.code.reviewedTree;
  const session = loadSession(home, run.seat, run.sessionId);
  const now = nowIso();
  const finished = updateRun(home, run.runId, (cur) => {
    cur.status = outcome === 'blocked' ? 'continue' : 'finished';
    cur.outcome = outcome;
    cur.finishedAt = now;
    cur.code.candidateCommit = state.head;
    cur.code.candidateTree = tree;
    cur.code.unreviewedAmendment = unreviewedAmendment;
    if (unreviewedAmendment) cur.warnings.push(`agreed stop: finished tree ${tree.slice(0, 12)} amends the reviewed tree ${cur.code.reviewedTree.slice(0, 12)} (commit ${cur.code.reviewedCommit.slice(0, 12)}) without a further review round`);
    cur.orchestratorUsage = orchestratorUsageFromTranscript(session ? session.transcriptPath : null, cur.createdAt, now);
    return cur;
  });
  closeCandidate(home, finished, identity, outcome, { ...(unreviewedAmendment ? { unreviewedAmendment: true, reviewedCommit: finished.code.reviewedCommit } : {}), ...nativeReceipt(finished) });
  upsertStatsRow(home, statsRowFromRun(finished));
  const last = currentRound(finished);
  printJson({ ok: true, runId: run.runId, outcome, candidateCommit: state.head, candidateTree: tree, baseSha: run.code.baseSha, branch: run.code.branch, adopted: run.code.adopted, commitsInRange: run.code.commitsInRange, rounds: finished.rounds.length, unresolvedFindings: unresolvedBlockers(finished), checks: finished.code.checks, unreviewedAmendment, ...nativeReceipt(finished), candidateClosed: TERMINAL_OUTCOMES.has(outcome), warnings: [...finished.warnings, ...(last ? last.warnings : [])], note: 'the candidate commit remains local; pushing requires approve-push after explicit user approval' });
  return 0;
}
function waiveCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const run = loadRun(home, validateRunId(flags.run));
  if (run.kind !== 'code') throw usage(`run ${run.runId} is a ${run.kind} run`);
  if (!flags.reason || !flags.reason.trim()) throw usage('--reason <text> is required');
  if (!/user (approved|authorized)/i.test(flags.reason)) throw usage('--reason must quote explicit user approval as "user approved: <instruction>"');
  if (run.outcome && TERMINAL_OUTCOMES.has(run.outcome)) throw usage(`run ${run.runId} already finished with outcome ${run.outcome}`);
  if (['running', 'awaiting_verdict'].includes(run.status)) throw usage(`run ${run.runId} is ${run.status}; wait for the review or record the verdict before waiving`);
  const identity = requireRunIdentity(run);
  const ledger = requireActive(home, run);
  const root = identity.worktreeRoot;
  const state = candidateStateFor(root, ledger.active);
  const abandoned = state.state === 'awaiting';
  if (state.state !== 'candidate' && !abandoned) throw usage(`HEAD ${String(state.head).slice(0, 12)} is not a candidate commit of base ${run.code.baseSha.slice(0, 12)}; restore the candidate or its unchanged base before waiving`);
  if (porcelainStatus(root).length) throw usage('worktree is not clean; stage and commit or amend before waiving');
  const tree = abandoned ? null : treeOf(root, state.head);
  const session = loadSession(home, run.seat, run.sessionId);
  const now = nowIso();
  const waiver = { eventId: newEventId(), reason: flags.reason, at: now, seat: run.seat, sessionId: run.sessionId, generation: session ? session.generation : 0, waivedFrom: run.outcome || run.status, commitSha: state.head };
  const finished = updateRun(home, run.runId, (cur) => {
    cur.status = 'finished';
    cur.outcome = abandoned ? 'abandoned' : 'waived';
    cur.finishedAt = cur.finishedAt || now;
    cur.waiver = waiver;
    cur.code.candidateCommit = abandoned ? null : state.head;
    cur.code.candidateTree = abandoned ? null : tree;
    if (abandoned) cur.code.phase = 'abandoned';
    return cur;
  });
  if (!abandoned) closeCandidate(home, finished, identity, 'waived', { waiverEventId: waiver.eventId, ...nativeReceipt(finished) });
  updateLedger(home, identity, (l) => {
    if (abandoned && l.active?.runId === run.runId) {
      l.active = null;
      auditEvent(l, { type: 'candidate_abandoned', runId: run.runId, reason: flags.reason, baseSha: state.head });
    }
    l.waivers.push({ ...waiver, runId: run.runId });
    return l;
  });
  appendAuditRow(home, { type: 'waiver', eventId: waiver.eventId, kind: 'code', runId: run.runId, seat: run.seat, sessionId: run.sessionId, generation: waiver.generation, repoKey: identity.repoKey, commitSha: state.head, waivedFrom: waiver.waivedFrom, reason: flags.reason, at: now });
  upsertStatsRow(home, statsRowFromRun(finished));
  printJson({ ok: true, runId: run.runId, outcome: finished.outcome, waivedFrom: waiver.waivedFrom, candidateCommit: finished.code.candidateCommit, waiver, ...nativeReceipt(finished), candidateClosed: true, note: abandoned ? 'unchanged candidate abandoned; no review receipt or publication approval was created' : 'a waiver never authorizes a push' });
  return 0;
}
function bindSessionCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const seat = validateSeat(flags.seat);
  const sessionId = sessionIdFor(seat, flags.session);
  const hookSessionId = validateSessionId(flags.hookSession);
  if (!flags.reason || !flags.reason.trim()) throw usage('--reason <text> is required');
  const run = loadRun(home, validateRunId(flags.run));
  if (run.kind !== 'code' || run.seat !== seat || run.sessionId !== sessionId) throw usage('binding requires the run original seat/session; this declares the same originating session, not a transfer');
  const identity = requireRunIdentity(run);
  if (flags.cwd && identityFor(resolveCwdArg(flags.cwd)).repoKey !== identity.repoKey) throw usage('binding requires the same worktree');
  let event;
  const ledger = updateLedger(home, identity, l => {
    if (l.active?.runId !== run.runId || l.active.sessionKey !== sessionKey(seat, sessionId)) throw usage('binding requires the still-active original candidate');
    if (l.active.hookSessionId) {
      if (l.active.hookSessionId !== hookSessionId) throw usage('active candidate already has a conflicting native session binding');
      return l;
    }
    l.active.hookSessionId = hookSessionId;
    l.active.hookSessionKey = sessionKey(seat, hookSessionId);
    event = auditEvent(l, { type: 'candidate_session_bound', runId: run.runId, seat, sessionId, hookSessionId, reason: flags.reason });
    return l;
  });
  if (event) appendAuditRow(home, { ...event, kind: 'code', repoKey: identity.repoKey });
  printJson({ ok: true, runId: run.runId, sessionId, hookSessionId: ledger.active.hookSessionId, idempotent: !event, declaration: 'Both IDs identify this same originating session; original workflow and recovery IDs are unchanged.' });
  return 0;
}
function deferCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const seat = validateSeat(flags.seat);
  const sessionId = sessionIdFor(seat, flags.session);
  const cwd = resolveCwdArg(flags.cwd);
  if (!flags.reason || !flags.reason.trim()) throw usage('--reason <text> is required');
  const identity = identityFor(cwd);
  const session = loadSession(home, seat, sessionId);
  const generation = session ? session.generation : 0;
  const key = sessionKey(seat, sessionId);
  const deferral = { eventId: newEventId(), sessionKey: key, seat, sessionId, generation, reason: flags.reason, at: nowIso(), consumed: false, consumedAt: null };
  let activeRun;
  updateLedger(home, identity, (l) => {
    if (!ownsCandidate(l.active, key)) throw usage(`this session has no unfinished review in ${identity.worktreeRoot}; if Stop blocked this session, pass the worktree that Stop named as --cwd`);
    if (l.active.sessionKey === key && l.active.hookSessionId) {
      const native = l.active.hookSessionId;
      Object.assign(deferral, { workflowSessionId: sessionId, workflowSessionKey: key, sessionId: native, sessionKey: l.active.hookSessionKey, generation: loadSession(home, seat, native)?.generation ?? 0 });
    }
    l.deferrals = l.deferrals.filter(d => !(d.sessionKey === deferral.sessionKey && !d.consumed));
    l.deferrals.push(deferral);
    auditEvent(l, { type: 'deferral', ...deferral });
    activeRun = l.active.runId;
    return l;
  });
  try { const run = updateRun(home, activeRun, (r) => { r.operations.deferrals.push({ eventId: deferral.eventId, generation: deferral.generation, reason: flags.reason, at: deferral.at }); return r; }); upsertStatsRow(home, statsRowFromRun(run)); } catch (e) { log(`could not record deferral on run ${activeRun}: ${e.message}`); }
  appendAuditRow(home, { type: 'deferral', ...deferral, kind: 'code', runId: activeRun, repoKey: identity.repoKey });
  printJson({ ok: true, deferral, scope: 'this prompt generation only; consumed by the next Stop', note: 'a deferral cannot accompany a completion claim and never permits a push' });
  return 0;
}
function approvePushCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const run = loadRun(home, validateRunId(flags.run));
  if (run.kind !== 'code') throw usage(`run ${run.runId} is a ${run.kind} run`);
  if (run.status !== 'finished' || !TERMINAL_OUTCOMES.has(run.outcome)) throw usage(`run ${run.runId} is ${run.status}/${run.outcome}; approve-push needs a finished run with outcome passed or waived`);
  if (!flags.remote || flags.remote.startsWith('-') || /[\s:]/.test(flags.remote)) throw usage('--remote <name> is required');
  const ref = flags.ref || '';
  const branchMatch = /^refs\/heads\/([^\s:+~^?*[\\]+)$/.exec(ref);
  if (!branchMatch || ref.endsWith('/') || ref.includes('..') || ref.endsWith('.lock')) throw usage('--ref must be a single refs/heads/<branch> destination');
  const branch = branchMatch[1];
  if (!flags.reason || !/user approved/i.test(flags.reason) || flags.reason.trim().length < 20) throw usage('--reason must quote the explicit user approval, e.g. "user approved: push it to origin main"');
  const identity = requireRunIdentity(run);
  const root = identity.worktreeRoot;
  const head = headSha(root);
  if (head !== run.code.candidateCommit) throw usage(`HEAD ${String(head).slice(0, 12)} is not the finished candidate ${run.code.candidateCommit.slice(0, 12)}; a different commit needs its own review and approval`);
  if (porcelainStatus(root).length) throw usage('worktree is not clean');
  if (treeOf(root, head) !== run.code.candidateTree) throw usage('HEAD tree differs from the finished candidate tree');
  const pushUrl = singlePushUrl(root, flags.remote, 'approve-push');
  const session = loadSession(home, run.seat, run.sessionId);
  const approval = { approvalId: crypto.randomUUID(), runId: run.runId, sessionId: run.sessionId, seat: run.seat, generation: session ? session.generation : 0, commitSha: head, treeId: run.code.candidateTree, remote: flags.remote, pushUrl, destinationRef: ref, reason: flags.reason, at: nowIso(), consumedAt: null, ...(scopeWarning(root, home).length ? { ungated: true } : {}) };
  const pending = gitText(root, ['log', '--format=%H%x00%s', head, '--not', '--remotes']).split('\n').filter(Boolean).map(l => { const [sha, subject] = l.split('\0'); return { sha, subject }; });
  const ledger = updateLedger(home, identity, (l) => {
    for (const a of l.approvals) if (a.consumedAt === null && a.runId === run.runId) a.consumedAt = `superseded:${approval.at}`;
    l.approvals.push(approval);
    auditEvent(l, { type: 'push_approved', approvalId: approval.approvalId, runId: run.runId, seat: run.seat, sessionId: run.sessionId, commitSha: head, remote: flags.remote, pushUrl, destinationRef: ref, reason: flags.reason });
    return l;
  });
  const updated = updateRun(home, run.runId, (cur) => { cur.approvals.push(approval); return cur; });
  // The push can carry earlier candidates, each with a receipt of its own.
  const nativeCommits = pending.map(({ sha }) => sha).filter(sha => ledger.receipts.some(({ transport, commitSha }) => transport === 'native' && commitSha === sha));
  appendAuditRow(home, { type: 'push_approved', eventId: approval.approvalId, kind: 'code', runId: run.runId, seat: run.seat, sessionId: run.sessionId, generation: approval.generation, repoKey: identity.repoKey, commitSha: head, remote: flags.remote, destinationRef: ref, reason: flags.reason, at: approval.at });
  upsertStatsRow(home, statsRowFromRun(updated));
  printJson({ ok: true, approval, command: pushCommand(flags.remote, head, branch, root), unreviewedAmendment: run.code.unreviewedAmendment === true, ...nativeReceipt(run), ...(nativeCommits.length ? { transport: 'native', nativeCommits } : {}), warnings: scopeWarning(root, home), publicationScope: { commitsNotOnAnyRemote: pending.length, commits: pending.slice(0, 50) }, note: 'execute exactly the returned command; when guards are active the approval is consumed by that single attempt and a failed or ambiguous attempt needs a new approval. Never amend the candidate after this approval.' });
  return 0;
}
const NETWORK_TIMEOUT_MS = 30_000;
const PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;
function singlePushUrl(root, remote, command = 'approve-delete') {
  const urls = remotePushUrls(root, remote);
  if (!urls || urls.length === 0) throw usage(`remote ${remote} has no push URL`);
  if (urls.length !== 1) throw usage(`remote ${remote} has ${urls.length} push URLs; ${command} requires exactly one destination`);
  if (remoteIsMirror(root, remote)) throw usage(`remote ${remote} is configured as a mirror; refusing`);
  return urls[0];
}
/** Branch tip and default branch as the push destination reports them (not the fetch URL). */
function readPushDestination(root, url, ref) {
  let r;
  try { r = git(root, ['ls-remote', '--symref', url, 'HEAD', ref], { allowFail: true, timeout: NETWORK_TIMEOUT_MS, env: { GIT_TERMINAL_PROMPT: '0' } }); }
  catch (e) { throw usage(`cannot read ${url}: ${e.message}`); }
  if (r.status !== 0) throw usage(`cannot read ${url}: ${String(r.stderr || '').trim() || `exit ${r.status}`}`);
  const rows = r.stdout.split('\n').map(l => l.split('\t'));
  const symref = rows.find(([left, name]) => name === 'HEAD' && left.startsWith('ref: '));
  const tip = rows.find(([sha, name]) => name === ref && SHA_RE.test(sha));
  return { defaultRef: symref ? symref[0].slice('ref: '.length) : null, tip: tip ? tip[0] : null };
}
function readPullRequest(url) {
  const r = spawnSync('gh', ['pr', 'view', url, '--json', 'state,headRefName,headRefOid,headRepository,headRepositoryOwner'], { encoding: 'utf8', timeout: NETWORK_TIMEOUT_MS });
  if (r.error || r.status !== 0) throw usage(`gh pr view ${url} failed: ${r.error ? r.error.message : String(r.stderr || '').trim() || `exit ${r.status}`}`);
  try { return JSON.parse(r.stdout); } catch { throw usage(`gh pr view ${url} returned invalid JSON`); }
}
function approveDeleteCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  const remote = flags.remote;
  if (!remote || remote.startsWith('-') || /[\s:]/.test(remote)) throw usage('--remote <name> is required');
  const ref = flags.ref || '';
  if (!/^refs\/heads\/[A-Za-z0-9._/-]+$/.test(ref) || ref.endsWith('/') || ref.includes('..') || ref.endsWith('.lock')) throw usage('--ref must be a single refs/heads/<branch> using only letters, digits, ".", "_", "/" and "-"');
  const branch = ref.slice('refs/heads/'.length);
  if (!flags.reason || !/user approved/i.test(flags.reason) || flags.reason.trim().length < 20) throw usage('--reason must quote the explicit user approval, e.g. "user approved: delete the merged branch"');
  if (!PR_URL_RE.test(flags.pr || '')) throw usage('--pr must be a https://github.com/<owner>/<repo>/pull/<n> URL');
  const identity = repoIdentity(resolveCwdArg(flags.cwd));
  if (!identity) throw usage(`${flags.cwd} is not inside a Git work tree`);
  const root = identity.worktreeRoot;
  // Network lookups run before the scope lock: the gate takes that lock for every push decision.
  const pushUrl = singlePushUrl(root, remote);
  const headRepo = githubRepoFromUrl(pushUrl);
  if (!headRepo) throw usage(`push URL ${pushUrl} of ${remote} is not a GitHub repository URL`);
  const dest = readPushDestination(root, pushUrl, ref);
  if (!dest.tip) throw usage(`${ref} does not exist on ${pushUrl}`);
  if (!dest.defaultRef) throw usage(`cannot determine the default branch of ${pushUrl}; refusing`);
  if (dest.defaultRef === ref) throw usage(`${ref} is the default branch of ${pushUrl}; refusing`);
  const pr = readPullRequest(flags.pr);
  if (pr.state !== 'MERGED') throw usage(`${flags.pr} is ${pr.state}, not MERGED`);
  if (pr.headRefName !== branch) throw usage(`${flags.pr} head branch is ${pr.headRefName}, not ${branch}`);
  if (pr.headRefOid !== dest.tip) throw usage(`${ref} on ${pushUrl} is at ${dest.tip.slice(0, 12)} but ${flags.pr} merged ${String(pr.headRefOid).slice(0, 12)}; the branch changed after the merge`);
  const prRepo = `${pr.headRepositoryOwner?.login}/${pr.headRepository?.name}`;
  if (prRepo.toLowerCase() !== headRepo.toLowerCase()) throw usage(`${flags.pr} head repository is ${prRepo}, but ${remote} pushes to ${headRepo}; update the remote URL if the repository was renamed`);
  return withRepositoryScopeLock(root, () => {
    if (singlePushUrl(root, remote) !== pushUrl) throw usage(`remote ${remote} push URL changed during approval`);
    const approval = { approvalId: crypto.randomUUID(), kind: 'delete', runId: null, sessionId: null, seat: null, commitSha: dest.tip, remote, pushUrl, destinationRef: ref, prUrl: flags.pr, reason: flags.reason, at: nowIso(), consumedAt: null, ...(scopeWarning(root, home).length ? { ungated: true } : {}) };
    updateLedger(home, identity, (l) => {
      for (const a of l.approvals) if (a.consumedAt === null && a.kind === 'delete' && a.remote === remote && a.destinationRef === ref) a.consumedAt = `superseded:${approval.at}`;
      l.approvals.push(approval);
      auditEvent(l, { type: 'delete_approved', approvalId: approval.approvalId, commitSha: dest.tip, remote, pushUrl, destinationRef: ref, prUrl: flags.pr, reason: flags.reason });
      return l;
    });
    appendAuditRow(home, { type: 'delete_approved', eventId: approval.approvalId, kind: 'code', runId: null, seat: null, sessionId: null, repoKey: identity.repoKey, commitSha: dest.tip, remote, destinationRef: ref, prUrl: flags.pr, reason: flags.reason, at: approval.at });
    printJson({ ok: true, approval, command: deleteCommand(remote, dest.tip, ref, root), warnings: scopeWarning(root, home), note: 'execute exactly the returned command; when guards are active the approval is consumed by that single attempt, and git refuses the delete if the branch moved after approval' });
    return 0;
  }, home);
}
async function workerCommand(flags) {
  await runCodeAttempt(debateHome(), validateRunId(flags.run), Number(flags.round), Number(flags.attempt));
  return 0;
}

export async function main(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return cmd ? 0 : 2; }
  const { flags } = parseArgs(argv.slice(1), {
    booleans: ['adopt', 'detach', 'native', 'retry', 'json', 'compact'],
    values: ['cwd', 'seat', 'session', 'base', 'reason', 'run', 'timeout', 'maxWait', 'round', 'verdicts', 'remote', 'ref', 'kind', 'since', 'attempt', 'mainLane', 'debateLane', 'finalLane', 'selfReview', 'pr', 'hookSession', 'planRun'],
  });
  if (flags.help) { process.stdout.write(HELP); return 0; }
  if (flags.compact && cmd !== 'wait') throw usage('--compact requires code wait');
  ensureHome(debateHome());
  switch (cmd) {
    case 'begin': return withRepositoryScopeLock(resolveCwdArg(flags.cwd), () => beginCommand(flags));
    case 'review': return reviewCommand(flags);
    case 'resume': return reviewCommand({ ...flags, resume: true });
    case 'wait': return waitCommand(flags);
    case 'verdict': return verdictCommand(flags);
    case 'finish': return finishCommand(flags);
    case 'defer': return deferCommand(flags);
    case 'bind-session': return bindSessionCommand(flags);
    case 'waive': return waiveCommand(flags);
    case 'approve-push': return withRepositoryScopeLock(loadRun(debateHome(), validateRunId(flags.run)).cwd, () => approvePushCommand(flags));
    case 'approve-delete': return approveDeleteCommand(flags);
    case 'stats': return statsCommand(flags, debateHome());
    case '_worker': return workerCommand(flags);
    default: throw usage(`unknown command ${cmd}`);
  }
}
