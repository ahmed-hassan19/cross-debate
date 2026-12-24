// hooks.mjs — `debate.mjs hook <agent> <event>`: one dispatcher for every host's hooks (JSON payload on stdin).
// Host adapters normalize each payload and render each decision in that host's own output format.
// Never launches a reviewer, never returns an allow decision, fails open on errors/timeouts with a stderr note.
// Guardrail, not a security boundary. Importing this module has no side effects.

import fs from 'node:fs';
import path from 'node:path';
import {
  SESSION_RE, SHELLS, SKILL_DIR, CLI, usage, nowIso, log, newEventId, debateHome, ensureHome, automationOff, readStdin, cliCommand,
  loadRun, loadSession, updateSession, loadLedger, updateLedger, auditEvent, sessionKey, ownsCandidate, repoIdentity, candidateStateFor,
  porcelainStatus, splitPlan, checkReceipt, planPathFromTranscript, agyTurnFromTranscript, extractProposedPlan, gitGateDecision, analyzeCommand, tokenizeShell, parseArgs, isPidAlive,
  repositoryScope, worktreeRoots, appendAuditRow,
} from './lib/common.mjs';
import { activeApp, appForPushTool, appPushDecision } from './lib/apps.mjs';
import { needsUserDecision } from './lib/recovery.mjs';
import { claimReviewerSession, isReviewerSession, pendingRequests } from './lib/reviewers/native.mjs';

const PLAN_GUIDE = path.join(SKILL_DIR, 'references', 'plan.md');
const CODE_GUIDE = path.join(SKILL_DIR, 'references', 'code.md');
const plan = (args) => cliCommand(`plan ${args}`);
const code = (args) => cliCommand(`code ${args}`);
const DEADLINE_MS = 8000;

// ---------- host adapters ----------
// parse(payload) → { sessionId, cwd, permissionMode, tool: 'shell'|'app_push'|'exit_plan'|null, command, toolCwd, transcriptPath,
// toolName and toolInput for app_push (a desktop app's own push tool, see lib/apps.mjs),
// subagent, stopHookActive, lastMessage }, plus prompt (null: no new user prompt) from hosts whose reminder event fires
// per model call, promptText (what the user or another agent wrote), and unsettled when a Stop is not the end of a turn. render(event, { kind: 'deny'|'block'|'context', text }) → host output.

function commandFromToolInput(input) {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return null;
  const c = input.command;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && c.every(x => typeof x === 'string')) {
    if (c.length >= 3 && SHELLS.has(path.basename(c[0])) && /^-l?c$/.test(c[1])) return c[2];
    return c.map(x => (/[\s'"$`\;&|<>()]/.test(x) ? `'${x.replace(/'/g, "'\\''")}'` : x)).join(' ');
  }
  return null;
}
const str = (v) => (typeof v === 'string' && v ? v : null);
function agentParse(agent, payload, subagent, { includeBackgroundTasks = false } = {}) {
  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : null;
  const input = toolInput ?? {};
  const tool = payload.tool_name === 'Bash' ? 'shell' : payload.tool_name === 'ExitPlanMode' ? 'exit_plan' : appForPushTool(agent, payload.tool_name) ? 'app_push' : null;
  return {
    sessionId: payload.session_id, cwd: str(payload.cwd), permissionMode: payload.permission_mode ?? null, tool, toolName: payload.tool_name, toolInput,
    command: tool === 'shell' ? commandFromToolInput(payload.tool_input) : null, toolCwd: str(input.cwd) || str(input.workdir),
    transcriptPath: str(payload.transcript_path), subagent, stopHookActive: Boolean(payload.stop_hook_active),
    lastMessage: payload.last_assistant_message ?? null, promptText: str(payload.prompt),
    backgroundTasks: includeBackgroundTasks && Array.isArray(payload.background_tasks) ? payload.background_tasks : [],
  };
}
function agentRender(event, { kind, text }) {
  if (kind === 'deny') return { hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: text } };
  if (kind === 'block') return { decision: 'block', reason: text };
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}
const AGENT_EVENTS = { SessionStart: 'SessionStart', UserPromptSubmit: 'UserPromptSubmit', PreToolUse: 'PreToolUse', Stop: 'Stop' };
const denyOnly = (render) => (event, result) => (result.kind === 'deny' ? render(result.text) : null);
/** planGate: where a finished plan is enforced ('tool' = ExitPlanMode, 'stop' = the final proposed_plan). */
export const HOSTS = {
  claude: { events: AGENT_EVENTS, planGate: 'tool', parse: p => agentParse('claude', p, Boolean(p.agent_id), { includeBackgroundTasks: true }), render: agentRender },
  codex: { events: AGENT_EVENTS, planGate: 'stop', parse: p => agentParse('codex', p, Boolean(p.subagent)), render: agentRender },
  // Experimental: the Git commit/push gate only.
  cursor: {
    events: { beforeShellExecution: 'PreToolUse' }, planGate: null,
    parse: p => ({ sessionId: p.conversation_id, cwd: str(p.cwd) || str(p.workspace_roots?.[0]), permissionMode: null, tool: 'shell', command: str(p.command), toolCwd: str(p.cwd), transcriptPath: null, subagent: false, stopHookActive: false, lastMessage: null }),
    render: denyOnly(text => ({ permission: 'deny', user_message: text, agent_message: text })),
  },
  // The generated plugin throws on deny, admits a block reason as a synthetic message and appends context to the system
  // prompt. OpenCode 1.x and 2.x builds without session hooks send tool.execute.before only: the Git commit/push gate.
  // 1.x names its shell tool bash; 2.x names it shell. cwdUnknown: the 2.x plugin could not resolve the shell's directory.
  opencode: {
    events: { 'session.start': 'SessionStart', 'session.prompt': 'UserPromptSubmit', 'tool.execute.before': 'PreToolUse', 'session.idle': 'Stop' },
    planGate: 'stop',
    parse: p => ({ sessionId: p.sessionID, cwd: str(p.directory), permissionMode: p.agent === 'plan' ? 'plan' : null, tool: p.tool === 'bash' || p.tool === 'shell' ? 'shell' : null, cwdUnknown: p.cwdUnknown === true, command: commandFromToolInput(p.args), toolCwd: str(p.args?.workdir), transcriptPath: null, subagent: Boolean(p.parentID), stopHookActive: p.stopHookActive === true, lastMessage: str(p.lastMessage), promptText: str(p.promptText) }),
    render: (_event, { kind, text }) => (kind === 'deny' ? { deny: true, reason: text } : kind === 'block' ? { block: true, reason: text } : { context: text }),
  },
  // Experimental. PreInvocation runs before every model call and its counter also restarts when a subagent reports back,
  // so the transcript names the prompt. Plan mode only shows as a /plan prefix on the prompt.
  agy: {
    events: { SessionStart: 'SessionStart', PreInvocation: 'UserPromptSubmit', PreToolUse: 'PreToolUse', Stop: 'Stop' },
    planGate: 'stop',
    parse: p => {
      const subagent = Boolean(p.rootConversationId) && p.rootConversationId !== p.conversationId;
      const { prompt, lastMessage, delegated } = !subagent && (p.hookEventName === 'PreInvocation' || p.hookEventName === 'Stop') ? agyTurnFromTranscript(p.transcriptPath) : {};
      return {
        sessionId: p.conversationId, cwd: str(p.cwd) || str(p.workspacePaths?.[0]), permissionMode: /^\/plan(?:\s|$)/.test(p.lastUserInput ?? '') ? 'plan' : null,
        tool: p.toolCall?.name === 'run_command' ? 'shell' : null, command: str(p.toolCall?.args?.CommandLine), toolCwd: str(p.toolCall?.args?.Cwd), transcriptPath: str(p.transcriptPath),
        subagent, stopHookActive: p.continuationActive === true,
        // agy stops again when background work ends, but a dev server never does: only a subagent's work is waited for.
        unsettled: (p.fullyIdle === false && delegated === true) || Boolean(p.error) || ['ERROR', 'USER_CANCELED'].includes(p.terminationReason), prompt, promptText: str(p.lastUserInput), lastMessage: lastMessage ?? null,
      };
    },
    render: (_event, { kind, text }) => (kind === 'deny' ? { decision: 'deny', reason: text } : kind === 'block' ? { decision: 'continue', reason: text } : { injectSteps: [{ systemMessage: { systemMessage: text } }] }),
  },
};
const deny = (text) => ({ kind: 'deny', text });
const block = (text) => ({ kind: 'block', text });
const context = (text) => ({ kind: 'context', text });

// ---------- event handlers ----------

function onSessionStart({ seat, sessionId, cwd, input, home }) {
  updateSession(home, seat, sessionId, (s) => { s.transcriptPath = input.transcriptPath || s.transcriptPath; s.cwd = cwd; return s; });
  return { output: null, note: 'session recorded' };
}
function planReminder(host, seat, sessionId, cwd) {
  return `debate-plan: this session is in plan mode. Before presenting the final plan${host.planGate === 'tool' ? ' (ExitPlanMode is gated)' : ' (put the finished plan inside <proposed_plan> tags in your final message; it is gated at Stop)'}, cross-review it with two reviewer lanes by following ${PLAN_GUIDE}. Seat: ${seat}. Session ID: ${sessionId}. cwd: ${cwd}. Command: ${plan('<subcommand>')}.`;
}
function appPlanReminder(app, seat, sessionId, cwd) {
  return `debate-plan: ${app.label} has no plan mode, so nothing checks a plan in this session. Before presenting a plan for approval, cross-review it by following ${PLAN_GUIDE}. Seat: ${seat}. Session ID: ${sessionId}. cwd: ${cwd}. Command: ${plan('<subcommand>')}.`;
}
function codeReminder(seat, sessionId, cwd, active) {
  return `debate-code: before reporting implementation complete, review the local candidate commit by following ${CODE_GUIDE}. Seat: ${seat}. Session ID: ${sessionId}. cwd: ${cwd}.${active ? ` This session owns active candidate run ${active.runId} (base ${active.baseSha.slice(0, 12)}); corrections must amend that candidate.` : ''} Command: ${code('<subcommand>')}. Never push without explicit user approval.`;
}
function onUserPromptSubmit({ host, seat, sessionId, cwd, input, home, env, gitOpts }) {
  if (input.prompt !== undefined && (input.prompt === null || loadSession(home, seat, sessionId)?.prompt === input.prompt)) return { output: null, note: 'no new user prompt' };
  const session = updateSession(home, seat, sessionId, (s) => { s.generation += 1; if (input.prompt) s.prompt = input.prompt; s.transcriptPath = input.transcriptPath || s.transcriptPath; s.cwd = cwd; return s; });
  const scope = repositoryScope(cwd, { home, ...gitOpts });
  if (!scope.effective) return { output: null, note: 'outside automatic scope' };
  const key = sessionKey(seat, sessionId);
  const { identity } = scope;
  let active = null;
  if (identity) {
    const ledger = updateLedger(home, identity, (l) => {
      l.deferrals = l.deferrals.filter(d => !(d.sessionKey === key && d.generation < session.generation));
      return l;
    });
    if (ownsCandidate(ledger.active, key)) active = ledger.active;
  }
  // A reviewer another agent started must not cross-review the plan it is reviewing.
  claimReviewerSession(home, { promptText: input.promptText, seat, sessionId, ownRunId: active?.runId });
  const reviewing = isReviewerSession(home, seat, sessionId);
  const planMode = input.permissionMode === 'plan';
  if (planMode && reviewing) return { output: null, note: 'reviewer session: no plan reminder' };
  if (planMode) return { output: context(planReminder(host, seat, sessionId, cwd)), note: 'plan reminder' };
  const app = activeApp(env);
  const reminders = [...(app && !app.hasPlanMode && !reviewing ? [appPlanReminder(app, seat, sessionId, cwd)] : []), codeReminder(seat, sessionId, cwd, active)];
  return { output: context(reminders.join('\n')), note: 'code reminder' };
}
function exitPlanGate({ seat, sessionId, cwd, input, home, now }) {
  if (input.permissionMode !== 'plan') return { output: null, note: 'not plan mode' };
  if (isReviewerSession(home, seat, sessionId)) return { output: null, note: 'reviewer session: no plan gate' };
  const session = loadSession(home, seat, sessionId);
  const generation = session ? session.generation : 0;
  const runs = session ? session.planRuns : [];
  const denial = (reason) => {
    return { output: deny(`debate-plan: ${reason}. Before ExitPlanMode: if this plan is unchanged and already finished, re-stamp with: ${plan('finish --run <run-id>')}; otherwise run review --new / verdict / finish as described in ${PLAN_GUIDE} (seat ${seat}, session ${sessionId}, cwd ${cwd}). Use DEBATE=off only for an explicit user opt-out.`), note: 'denied' };
  };
  if (!runs.length) return denial('no debate-plan run exists for this session');
  const transcriptPlan = planPathFromTranscript(input.transcriptPath);
  let lastReason = 'no finished run matched';
  for (const runId of [...runs].reverse()) {
    let run;
    try { run = loadRun(home, runId); } catch (e) { lastReason = e.message; continue; }
    const file = run.plan.sourcePath || transcriptPlan;
    if (transcriptPlan && run.plan.sourcePath && transcriptPlan !== run.plan.sourcePath) { lastReason = `run ${runId} reviewed ${run.plan.sourcePath}, the current plan file is ${transcriptPlan}`; continue; }
    if (!file) { lastReason = `run ${runId} has no registered plan file`; continue; }
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { lastReason = `cannot read ${file}: ${e.message}`; continue; }
    const check = checkReceipt(run, { seat, sessionId, generation, planText: text, now });
    if (check.ok) return { output: null, note: check.warning ? `receipt ok with warning: ${check.warning}` : `receipt ok for run ${runId}` };
    lastReason = check.reason;
  }
  return denial(lastReason);
}
function onPreToolUse(ctx) {
  const { host, input, cwd, home, env, gitOpts, seat, sessionId } = ctx;
  if (host.planGate === 'tool' && input.tool === 'exit_plan') return repositoryScope(cwd, { home, ...gitOpts }).effective ? exitPlanGate(ctx) : { output: null, note: 'outside automatic scope' };
  if (input.tool === 'app_push') {
    // The app pushes from the directory it started the session in; Claude's cwd also follows cd and EnterWorktree.
    const startedIn = (seat === 'claude' && env.CLAUDE_PROJECT_DIR) || cwd;
    const decision = appPushDecision({ app: appForPushTool(seat, input.toolName), toolName: input.toolName, input: input.toolInput, cwd: startedIn, home, gitOpts });
    return decision.decision === 'deny' ? { output: deny(decision.reason), note: 'denied' } : { output: null, note: 'pass' };
  }
  if (input.tool !== 'shell') return { output: null, note: 'not a shell tool' };
  if (!input.command) return { output: null, note: 'no command' };
  if (input.cwdUnknown && analyzeCommand(input.command).mutations.length) {
    return { output: deny('debate-code: the directory this Git command would run in is unknown: OpenCode resolves a relative workdir against the session\'s current directory, which the gate cannot see. Pass an absolute workdir.'), note: 'denied: unknown directory' };
  }
  const decision = gitGateDecision({ command: input.command, cwd: input.toolCwd || cwd, home, caller: { seat, sessionId }, gitOpts });
  if (decision.decision === 'deny') return { output: deny(decision.reason), note: 'denied' };
  return { output: null, note: decision.approvalId ? `push permitted under approval ${decision.approvalId}` : 'pass' };
}
function planStopGate({ seat, sessionId, input, home, now }) {
  if (isReviewerSession(home, seat, sessionId)) return { output: null, note: 'reviewer session: no plan gate' };
  const once = (reason) => (input.stopHookActive ? { output: null, note: `already blocked once: ${reason}` } : { output: block(`debate-plan: ${reason}. Finish the plan with ${plan('finish --run <run-id> --plan -')} (see ${PLAN_GUIDE}) and emit the finished body with its review block inside proposed_plan.`), note: 'blocked' });
  const extracted = extractProposedPlan(input.lastMessage);
  if (extracted.error) return once(extracted.error);
  if (extracted.body === null) return { output: null, note: 'no proposed_plan in the final message' };
  const split = splitPlan(extracted.body);
  if (split.error) return once(split.error);
  if (!split.block) return once('the proposed plan carries no debate-plan review block');
  let run;
  try { run = loadRun(home, split.block.runId); } catch (e) { return once(`unknown run ${split.block.runId}`); }
  const session = loadSession(home, seat, sessionId);
  const check = checkReceipt(run, { seat, sessionId, generation: session ? session.generation : 0, planText: extracted.body, now });
  if (!check.ok) return once(check.reason);
  return { output: null, note: check.warning ? `receipt ok with warning: ${check.warning}` : 'receipt ok' };
}
/** Every unfinished candidate this session owns, in any worktree of the repository. */
function ownedCandidates(home, root, key, gitOpts) {
  let roots = [];
  try { roots = worktreeRoots(root, gitOpts); } catch { /* check the current worktree alone */ }
  // Git lists a submodule under another path, and the folder of a deleted worktree belongs to the worktree around it.
  const owned = new Map();
  for (const wt of [root, ...roots]) {
    try {
      const identity = repoIdentity(wt, gitOpts);
      const ledger = identity && loadLedger(home, identity.repoKey);
      if (ownsCandidate(ledger?.active, key)) owned.set(identity.repoKey, { identity, ledger });
    } catch { /* an unreadable worktree or ledger must not hide the others */ }
  }
  return [...owned.values()];
}
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
function isCurrentCli(scriptPath) {
  if (typeof scriptPath !== 'string' || !path.isAbsolute(scriptPath)) return false;
  try { return fs.realpathSync(scriptPath) === fs.realpathSync(CLI); } catch { return false; }
}
/** Return `{ action: 'review'|'resume', retry }` if a running Claude shell background task invokes this CLI for `runId` without `--detach`. */
function matchingReviewBackgroundTask(backgroundTasks, runId, home) {
  if (!Array.isArray(backgroundTasks) || !backgroundTasks.length) return null;
  const resolvedHome = path.resolve(home);
  for (const task of backgroundTasks) {
    if (!task || typeof task !== 'object' || task.type !== 'shell' || task.status !== 'running') continue;
    if (typeof task.command !== 'string' || !task.command.trim()) continue;
    const tok = tokenizeShell(task.command);
    if (tok.error || tok.substitution || !tok.tokens.length) continue;
    const segments = [[]];
    const ops = [];
    for (const t of tok.tokens) {
      if (t.op) { ops.push(t.op); segments.push([]); }
      else if (t.word !== undefined) segments.at(-1).push(t.word);
    }
    let cmdWords = null;
    if (segments.length === 1) cmdWords = segments[0];
    else if (segments.length === 2 && ops[0] === '&&' && segments[0][0] === 'cd' && (segments[0].length === 2 || (segments[0].length === 3 && segments[0][1] === '--'))) {
      cmdWords = segments[1];
    }
    if (!cmdWords?.length) continue;
    let i = 0;
    let homeMismatch = false;
    while (i < cmdWords.length && ENV_ASSIGN_RE.test(cmdWords[i])) {
      if (cmdWords[i].startsWith('DEBATE_HOME=') && path.resolve(cmdWords[i].slice('DEBATE_HOME='.length)) !== resolvedHome) homeMismatch = true;
      i++;
    }
    if (homeMismatch) continue;
    const argv = cmdWords.slice(i);
    if (argv.length < 4) continue;
    const cmdBase = path.basename(argv[0]).toLowerCase();
    if (cmdBase !== 'node' && cmdBase !== 'node.exe') continue;
    if (!isCurrentCli(argv[1]) || argv[2] !== 'code') continue;
    const action = argv[3];
    if (action !== 'review' && action !== 'resume') continue;
    let parsed;
    try {
      const schema = action === 'review'
        ? { booleans: ['detach', 'retry'], values: ['run', 'timeout', 'planRun'] }
        : { booleans: ['detach'], values: ['run', 'timeout', 'seat', 'session', 'reason', 'mainLane', 'debateLane', 'finalLane'] };
      parsed = parseArgs(argv.slice(4), schema);
    } catch { continue; }
    if (parsed.positional.length || parsed.flags.help || parsed.flags.detach || parsed.flags.run !== runId) continue;
    return { action, retry: parsed.flags.retry === true };
  }
  return null;
}
/**
 * Allow a turn to pause while the active review runs elsewhere: in a background shell task Claude manages, or in
 * reviewers the agent started, once it has been given every request that is waiting for an answer.
 */
function backgroundReviewPass(home, active, sessionKeyValue, backgroundTasks) {
  if (!active?.runId || !ownsCandidate(active, sessionKeyValue)) return null;
  const requests = pendingRequests(home, active.runId);
  if (requests.length) return requests.every(request => request.handedOutAt) ? { output: null, note: 'waiting for reviewers the agent started' } : null;
  if (!backgroundTasks?.length) return null;
  let run;
  try { run = loadRun(home, active.runId); } catch { return null; }
  if (!run || run.kind !== 'code') return null;
  const task = matchingReviewBackgroundTask(backgroundTasks, run.runId, home);
  if (!task) return null;
  const round = run.rounds?.at(-1) || null;
  const attempt = round?.attempts?.at(-1) || null;
  if (run.status === 'running' && attempt?.status === 'running') {
    if (Number.isInteger(attempt.pid) && !isPidAlive(attempt.pid)) return null;
    return { output: null, note: 'background review task running' };
  }
  if ((run.status === 'new' || run.status === 'continue') && task.action === 'review' && !task.retry) {
    return { output: null, note: 'background review task starting' };
  }
  if (run.status === 'round_open') {
    return { output: null, note: 'background review task starting' };
  }
  if (run.status === 'review_failed' && task.action === 'review' && task.retry && !run.retryUsed) {
    return { output: null, note: 'background review retry starting' };
  }
  if (needsUserDecision(run) && task.action === 'resume') {
    return { output: null, note: 'background review resume starting' };
  }
  return null;
}

/** Give the Stop hook lifecycle-aware guidance for the active code candidate. */
function activeCodeRunHint(home, active, isAwaitingCommit) {
  let run;
  try { run = loadRun(home, active.runId); } catch { return null; }
  if (!run || run.kind !== 'code') return null;
  const round = run.rounds?.at(-1) || null;
  const attempt = round?.attempts?.at(-1) || null;
  const label = `active candidate run ${run.runId} (this session)`;

  if (run.status === 'running' && attempt?.status === 'running') {
    if (isPidAlive(attempt.pid) && attempt.native) {
      return {
        reason: `${label} needs reviewers that you start. Get the next request with ${code(`wait --run ${run.runId} --max-wait 180s --compact`)}, start its reviewer and submit the answer. You may end the turn once wait has given you every pending request; do not start another review.`,
        note: 'blocked: native reviewer to start',
      };
    }
    if (isPidAlive(attempt.pid)) {
      return {
        reason: `${label} has a review attempt running in the background (round ${round.round}, attempt ${attempt.attempt}). Wait for that review to complete; do not start another review or use defer to bypass the active review.`,
        note: 'blocked: review running',
      };
    }
    return {
      reason: `${label} is marked as running, but its worker is no longer alive. Reap the result with ${code(`wait --run ${run.runId} --max-wait 1s`)}, then follow the recorded recovery state.`,
      note: 'blocked: review worker needs reaping',
    };
  }
  if (run.status === 'awaiting_verdict') {
    return {
      reason: `${label} has completed its review and is awaiting a verdict (round ${round?.round ?? '?'}). Record the verdict before finishing; do not start another review.`,
      note: 'blocked: verdict required',
    };
  }
  if (run.status === 'continue') {
    return {
      reason: `${label} requires its next review round. Amend the candidate if needed, then run review --run ${run.runId}; do not begin a second candidate.`,
      note: 'blocked: next review round required',
    };
  }
  if (run.status === 'review_failed' || needsUserDecision(run) || run.stopReason === 'reviewer_failed') {
    return {
      reason: needsUserDecision(run) || run.retryUsed
        ? `${label} has a failed review requiring a user decision. Follow the reviewer-failure recovery in ${CODE_GUIDE}; do not finish it as reviewed.`
        : `${label} has a failed review. Investigate the failure, then use the one automatic retry: ${code(`review --run ${run.runId} --retry`)}; follow ${CODE_GUIDE}.`,
      note: 'blocked: reviewer recovery required',
    };
  }
  if (run.status === 'stopped') {
    return {
      reason: `${label} has a completed review and verdict but no terminal receipt. Run finish --run ${run.runId} before reporting completion.`,
      note: 'blocked: finish required',
    };
  }
  if (run.status === 'finished') return {
    reason: `${label} remains active with outcome ${run.outcome}. Follow its recorded recovery in ${CODE_GUIDE}; an unresolved outcome is not a completed review.`,
    note: 'blocked: unresolved candidate outcome',
  };
  return {
    reason: isAwaitingCommit
      ? `${label} is awaiting its candidate commit. Commit the intended changes, then run ${code(`review --run ${run.runId}`)}; keep this existing candidate.`
      : `${label} needs review. Amend any outstanding intended changes, then run ${code(`review --run ${run.runId}`)} and follow verdict/finish in ${CODE_GUIDE}.`,
    note: 'blocked: existing candidate needs review',
  };
}
/** Nothing to review yet: the candidate was begun, but its worktree still matches the base. */
function isUntouched(home, active, root, gitOpts) {
  try { return ['new', 'round_open'].includes(loadRun(home, active.runId)?.status) && !porcelainStatus(root, gitOpts).length; } catch { return false; }
}
function candidateStop({ identity, ledger }, { home, key, generation, input, gitOpts }) {
  const { active } = ledger;
  const root = identity.worktreeRoot;
  if (ledger.deferrals.some(d => d.sessionKey === key && !d.consumed && d.generation === generation)) {
    let consumed = false;
    updateLedger(home, identity, (l) => {
      const d = l.deferrals.find(x => x.sessionKey === key && !x.consumed && x.generation === generation);
      if (d) { d.consumed = true; d.consumedAt = nowIso(); consumed = true; auditEvent(l, { type: 'deferral_consumed', seat: d.seat, sessionId: d.sessionId, generation, deferralEventId: d.eventId }); }
      return l;
    });
    if (consumed) return { output: null, note: 'deferral consumed' };
  }
  if (input.stopHookActive) return { output: null, note: 'stop_hook_active: already blocked this turn' };
  const bgPass = backgroundReviewPass(home, active, key, input.backgroundTasks);
  if (bgPass) return bgPass;
  let isAwaitingCommit = false;
  try { isAwaitingCommit = candidateStateFor(root, active, gitOpts).state === 'awaiting'; } catch { /* unreadable history still blocks */ }
  if (isAwaitingCommit && isUntouched(home, active, root, gitOpts)) return { output: null, note: 'candidate has no changes yet' };
  const hint = activeCodeRunHint(home, active, isAwaitingCommit);
  const reason = hint?.reason || `this session owns active candidate ${active.runId}; continue review --run ${active.runId} per ${CODE_GUIDE}.`;
  return { output: block(`debate-code: ${reason} Worktree: ${root}.`), note: hint?.note || 'blocked: active candidate' };
}
/**
 * Block a turn that ends while a review this session began is unfinished. Changes without a candidate pass: Git cannot
 * tell which session made them. The reminder asks for their review, and the push gate requires it.
 */
function codeStopGate({ seat, sessionId, input, home, gitOpts, identity }) {
  if (!identity) return { output: null, note: 'not a repository' };
  const key = sessionKey(seat, sessionId);
  const generation = loadSession(home, seat, sessionId)?.generation ?? 0;
  let note = 'no unfinished review of this session';
  for (const candidate of ownedCandidates(home, identity.worktreeRoot, key, gitOpts)) {
    const result = candidateStop(candidate, { home, key, generation, input, gitOpts });
    if (result.output) return result;
    ({ note } = result);
  }
  return { output: null, note };
}
function onStop(ctx) {
  if (ctx.input.unsettled) return { output: null, note: 'turn failed, was cancelled, or still has a subagent running' };
  const scope = repositoryScope(ctx.cwd, { home: ctx.home, ...ctx.gitOpts });
  if (!scope.effective) return { output: null, note: 'outside automatic scope' };
  if (ctx.input.permissionMode === 'plan') return ctx.host.planGate === 'stop' ? planStopGate(ctx) : { output: null, note: 'plan mode: ExitPlanMode is the gate' };
  return codeStopGate({ ...ctx, identity: scope.identity });
}

/** Tools the Git gate checks, in subagents too; every other subagent event is skipped. */
const isGitGateTool = (tool) => tool === 'shell' || tool === 'app_push';

/**
 * Dispatch one hook event for a host. Returns { output, note }; output null means pass-through with no stdout.
 * `emit` receives the rendered output before the gate decision is recorded, so a slow stats write cannot hold it back.
 */
export function handleHook(agent, event, payload, { home = debateHome(), env = process.env, now = Date.now(), emit = null } = {}) {
  const host = Object.hasOwn(HOSTS, agent) ? HOSTS[agent] : null;
  if (!host) throw usage(`agent must be one of ${Object.keys(HOSTS).join('|')}`);
  const internal = Object.hasOwn(host.events, event) ? host.events[event] : null;
  if (!internal) return { output: null, note: `unmapped event ${event}` };
  if (env.DEBATE_CHILD === '1') return { output: null, note: 'child session' };
  if (env.DEBATE === 'off' || automationOff(home)) return { output: null, note: 'automation off' };
  if (!payload || typeof payload !== 'object') return { output: null, note: 'no payload' };
  const input = host.parse(payload);
  if (input.subagent && !(internal === 'PreToolUse' && isGitGateTool(input.tool))) return { output: null, note: 'subagent' };
  const { sessionId } = input;
  if (typeof sessionId !== 'string' || !SESSION_RE.test(sessionId)) return { output: null, note: 'payload has no valid session_id' };
  const cwd = input.cwd || process.cwd();
  const deadline = now + DEADLINE_MS;
  const gitOpts = { timeout: Math.max(500, deadline - Date.now()) };
  ensureHome(home);
  const ctx = { host, seat: agent, event: internal, sessionId, cwd, input, home, env, now, deadline, gitOpts };
  const handlers = { SessionStart: onSessionStart, UserPromptSubmit: onUserPromptSubmit, PreToolUse: onPreToolUse, Stop: onStop };
  const { output, note } = handlers[internal](ctx);
  const rendered = output ? host.render(event, output) : null;
  if (rendered && emit) emit(rendered);
  if (output && output.kind !== 'context') recordGate(ctx, output, note);
  return { output: rendered, note };
}
/**
 * Count deny/block decisions in stats. The rendered text is not stored: it can echo a push remote with credentials.
 * Runs after the decision is emitted and spends only what is left of the hook deadline (at most 500ms of lock wait);
 * a failed or skipped write is logged. A host that kills the hook on timeout still has the decision on stdout, but
 * whether it honours output from a killed hook is up to the host (the OpenCode plugin does).
 */
function recordGate({ seat, sessionId, event, cwd, home, deadline }, { kind, text }, note) {
  const budgetMs = deadline - Date.now();
  if (budgetMs <= 0) { log('gate decision not recorded: hook deadline passed'); return; }
  try {
    appendAuditRow(home, { type: 'gate', kind: text.startsWith('debate-plan:') ? 'plan' : 'code', seat, sessionId, cwd, event, decision: kind, note, eventId: newEventId(), at: nowIso() }, { waitMs: Math.min(500, budgetMs) });
  } catch (e) {
    log(`could not record gate decision: ${e.message}`);
  }
}

/** `hook <agent> <event>`: always exits 0 so a hook failure never blocks the host; errors pass with a stderr note. */
export function main(argv) {
  if (argv[0] === '--help' || argv[0] === '-h' || !argv.length) {
    process.stdout.write(`debate.mjs hook <${Object.keys(HOSTS).join('|')}> <event>  (JSON payload on stdin)\n`);
    return argv.length ? 0 : 2;
  }
  const [agent, event] = argv;
  let payload;
  try { payload = JSON.parse(readStdin() || '{}'); } catch (e) { log(`invalid payload JSON: ${e.message}; passing`); return 0; }
  try {
    // Synchronous write: stdout to a pipe is asynchronous on macOS, and recording may block right after.
    const { note } = handleHook(agent, event, payload, { emit: output => fs.writeSync(1, `${JSON.stringify(output)}\n`) });
    if (note) log(`${agent} ${event}: ${note}`);
  } catch (e) {
    log(`${agent} ${event}: hook error, passing: ${e && e.message ? e.message : e}`);
  }
  return 0;
}
