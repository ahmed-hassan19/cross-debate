// native.mjs — reviewers the agent starts itself: T3 Code threads, Orca workers, its own subagents.
// The review worker writes a request under DEBATE_HOME/native and waits. `wait` hands it to the agent, which starts one
// reviewer and returns its final message with `native submit`; the worker then validates that like any other answer.
// The agent carries the answer and the app decides what the reviewer may do, so this is weaker evidence than a
// background reviewer. Only the user's config turns it on, and receipts say that it was used.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  UsageError, usage, nowIso, printJson, readStdin, readJsonIfExists, writeJson, withLock, isPidAlive, debateHome, requireWritableHome,
  cliCommand, extractJson, loadLedger, loadSession, ownsCandidate, parseArgs, readSettings, repoIdentity, reviewerInstalled, sessionKey, settingsPath, sha256, shellQuote,
} from '../common.mjs';
import { RESULT_SCHEMA, parseDurationMs, writeJsonAtomic, watchTrees, gitTouchedFiles } from '../runner.mjs';
import { diagnostic, requireAuthorization } from '../recovery.mjs';
import { activeApp } from '../apps.mjs';

const REQUEST_SCHEMA = 'debate.native-request.v1';
const REQUEST_ID = /\bnative-[0-9a-f]{32}\b/;
const REPORTED_NAME = /^[\w.:@~/#[\]() -]{1,200}$/;
const MAX_ANSWER_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 500;

const HELP = `debate.mjs native — hand back the answer of a reviewer you started for a request from plan wait or code wait

Usage:
  native submit --request <id> --provider <used> --model <used> --answer <file|-> [--reason "user authorized: <quote>"]
  native submit --request <id> --failed "<why the reviewer could not start>"

--answer takes the reviewer's complete final message. Write the file with your file tool, outside the repository. A provider or model other than
the requested one needs --reason. After --failed the reviewer runs in the background when its CLI is installed.
`;

// ---------- requests ----------

const requestsDir = home => path.join(home, 'native');
const requestPath = (home, id) => path.join(requestsDir(home), `${id}.json`);
const isPending = request => !request.answer && Date.parse(request.expiresAt) > Date.now() && isPidAlive(request.pid);

function allRequests(home) {
  let names;
  try { names = fs.readdirSync(requestsDir(home)); } catch { return []; }
  return names.flatMap((name) => {
    const id = /^(native-[0-9a-f]{32})\.json$/.exec(name)?.[1];
    if (!id) return [];
    let request;
    // A damaged file is no request. Failing here would fail the hooks, and a hook that fails lets everything pass.
    try { request = readJsonIfExists(requestPath(home, id)); } catch { return []; }
    return request?.schema === REQUEST_SCHEMA ? [{ ...request, id }] : [];
  });
}
/** Requests that still wait for an answer, for one run or for all. A request ends when it is answered, expires, or loses its worker. */
export function pendingRequests(home, runId = null) {
  return allRequests(home).filter(request => (!runId || request.runId === runId) && isPending(request)).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}
export const hasNewRequests = (home, runId) => pendingRequests(home, runId).some(request => !request.handedOutAt);
function updateRequest(home, id, fn, lockOptions) {
  const file = requestPath(home, id);
  return withLock(`${file}.lock`, () => {
    const request = readJsonIfExists(file);
    if (!request || !isPending(request)) throw usage(`request ${id} is not pending: it was already answered, has expired, or never existed`);
    const next = fn(request);
    writeJson(file, next);
    return next;
  }, lockOptions);
}

/**
 * Which reviewers of an attempt the agent starts: { all: true } for every lane, { all: false } for `native` lanes only,
 * null for none. An agent cannot choose this weaker route by itself: without the user's option, --native is refused.
 */
export function nativeReviewers(flags, reviewers, { settings = readSettings(), env = process.env } = {}) {
  const enabled = settings.nativeReviewers === true;
  if (flags.native && !enabled) throw usage(`native mode, which --native turned on for this run, needs "nativeReviewers": true under options in ${settingsPath()}; only the user turns it on`);
  if (enabled && (flags.native || activeApp(env))) return { all: true };
  return reviewers.some(reviewer => reviewer?.implementer === 'native') ? { all: false } : null;
}
/** Make a private folder, and remove those of workers that died. The name holds the worker's process ID, because a worker can die between two requests. */
function makeArea(parent) {
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    const pid = /^\.debate-native-(\d+)-\w{6}$/.exec(entry.name)?.[1];
    if (!pid || !entry.isDirectory() || isPidAlive(Number(pid))) continue;
    try { fs.rmSync(path.join(parent, entry.name), { recursive: true, force: true }); } catch { /* another user's, in a shared temporary directory */ }
  }
  return fs.mkdtempSync(path.join(parent, `.debate-native-${process.pid}-`));
}
/**
 * Context for the reviewers of one attempt that nativeReviewers() turned on, else null. Call close() when it ends.
 * Its area holds the briefs and the code snapshot. It lies inside the checkout, because an app may stop a read-only
 * reviewer that reads elsewhere, and is hidden from Git: in the Git directory, or ignoring itself in a linked worktree,
 * whose Git directory is elsewhere. The agent saves the answers outside the repository, where they cannot look like a
 * change the reviewer made.
 */
export function openNative(home, run, attempt, round) {
  if (!attempt.native) return null;
  const identity = repoIdentity(run.cwd);
  const checkout = identity?.worktreeRoot ?? run.cwd;
  const parent = !identity ? os.tmpdir() : isInside(checkout, identity.gitDir) ? identity.gitDir : checkout;
  const area = makeArea(parent), answers = makeArea(os.tmpdir());
  fs.writeFileSync(path.join(area, '.gitignore'), '*\n');
  return { ...attempt.native, home, area, answers, checkout, repoKey: identity?.repoKey ?? null, runId: run.runId, kind: run.kind, seat: run.seat, sessionId: run.sessionId, round, attempt: attempt.attempt, close: () => [area, answers].forEach(dir => fs.rmSync(dir, { recursive: true, force: true })) };
}

/** Hand a run's pending requests to the agent. `new` marks those it has not been given before. */
export function handOutRequests(home, runId) {
  const requests = [];
  for (const { id } of pendingRequests(home, runId)) {
    let isNew = false;
    let request;
    try {
      request = updateRequest(home, id, (current) => { isNew = !current.handedOutAt; return isNew ? { ...current, handedOutAt: nowIso() } : current; });
    } catch (error) { if (error instanceof UsageError) continue; throw error; } // answered meanwhile
    const { role, provider, model, effort, task, expiresAt, answerFile } = request;
    requests.push({
      id, new: isNew, role, provider, model: model ?? 'provider default', effort: effort ?? 'provider default', task, expiresAt,
      submit: cliCommand(`native submit --request ${id} --provider ${provider} --model ${model ? shellQuote(model) : '"<model it ran>"'} --answer ${shellQuote(answerFile)}`),
      ifItCannotStart: cliCommand(`native submit --request ${id} --failed "<reason>"`),
    });
  }
  return requests.length ? { nativeRequests: requests, nativeNext: 'Start one fresh read-only reviewer for each request marked new, send it the task text unchanged, and save its complete final message with your file tool to the file that submit names, never through a heredoc or echo, which could run what the reviewer wrote. Then run submit and wait again. Details: references/native.md.' } : {};
}

/**
 * Tie the pending requests whose task a prompt contains to the session that got the prompt. App-started reviewers are
 * full sessions, and the plan reminder would tell them to cross-review themselves. Naming a request is not enough, and
 * the session that owns the run is never tied.
 */
export function claimReviewerSession(home, { promptText, seat, sessionId, ownRunId = null }) {
  const words = text => String(text ?? '').split(/\s+/).join(' ').trim(); // an app may wrap or indent the task
  const prompt = words(promptText);
  const ids = !REQUEST_ID.test(prompt) ? [] : pendingRequests(home).filter(request => request.task && prompt.includes(words(request.task))).map(({ id }) => id);
  if (!ids.length) return;
  const key = sessionKey(seat, sessionId);
  // Hooks can know the owner of a candidate under another ID than its run does.
  const ownsAlias = ({ runId, repoKey }) => { const active = repoKey && loadLedger(home, repoKey)?.active; return active?.runId === runId && ownsCandidate(active, key); };
  const ownRuns = new Set([ownRunId, ...(loadSession(home, seat, sessionId)?.planRuns ?? [])]);
  for (const id of ids) {
    try {
      updateRequest(home, id, request => (request.reviewer || ownRuns.has(request.runId) || ownsAlias(request) || (request.seat === seat && request.sessionId === sessionId)
        ? request : { ...request, reviewer: { seat, sessionId } }), { waitMs: 1000 });
    } catch (error) { if (!(error instanceof UsageError)) throw error; }
  }
}
export const isReviewerSession = (home, seat, sessionId) => pendingRequests(home).some(({ reviewer }) => reviewer?.seat === seat && reviewer.sessionId === sessionId);

// ---------- adapter ----------

function isInside(dir, target) {
  const relative = path.relative(fs.realpathSync(dir), target);
  return relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative);
}
function taskText({ id, briefPath, cwd, web }) {
  return [
    `Cross-debate review request ${id}. You are a read-only reviewer with no other task.`,
    `Read the whole brief at ${briefPath} and follow it. Review the directory ${cwd}: resolve every relative path in the brief from there, whatever directory you start in.`,
    `Never edit, create or delete files, change Git state, or start another agent or review.${web === 'off' ? ' Do not use web search or any other network tool.' : ''}`,
    'End with the JSON block the brief asks for, alone in your final message.',
  ].join('\n');
}

/**
 * Ask the agent for one review and wait for its answer. Resolves like the other adapters, or to { notStarted: reason }
 * when the agent could not start the reviewer and the lane's own CLI can take over.
 */
export async function runNative({ implementer, dials = {}, briefPath, cwd, outDir, timeout, web, native }) {
  const { home, area, answers, role, runId, kind, round, attempt, seat, sessionId, checkout, repoKey } = native;
  if (isInside(cwd, requestsDir(fs.realpathSync(home)))) throw new Error('reviewers started by the agent need DEBATE_HOME outside the directory under review');
  const started = Date.now();
  const provider = dials.provider ?? implementer, model = dials.model ?? null, effort = dials.effort ?? dials.variant ?? null;
  const id = `native-${crypto.randomBytes(16).toString('hex')}`;
  const file = requestPath(home, id);
  for (const dead of allRequests(home).filter(({ pid }) => !isPidAlive(pid))) fs.rmSync(requestPath(home, dead.id), { force: true });
  const readableBrief = path.join(area, `${id}.md`);
  fs.copyFileSync(briefPath, readableBrief);
  // A code review reads a snapshot, but the reviewer may work in the checkout around it.
  const hasChanged = watchTrees(kind === 'code' ? [cwd, checkout] : [cwd]);
  writeJson(file, {
    schema: REQUEST_SCHEMA, id, runId, kind, round, attempt, role, seat, sessionId, repoKey, provider, model, effort, cwd, checkout,
    task: taskText({ id, briefPath: readableBrief, cwd, web }), createdAt: new Date(started).toISOString(),
    expiresAt: new Date(started + (parseDurationMs(timeout) ?? DEFAULT_TIMEOUT_MS)).toISOString(),
    answerFile: path.join(answers, `${id}.md`), pid: process.pid, handedOutAt: null, reviewer: null, answer: null,
  });
  let request;
  do {
    await sleep(POLL_MS);
    request = readJsonIfExists(file);
  } while (request && isPending(request));
  // Closing under the lock settles a submit that races the deadline.
  request = withLock(`${file}.lock`, () => { const last = readJsonIfExists(file); fs.rmSync(file, { force: true }); return last; });
  const { text = null, failed = null, ...answered } = request?.answer ?? {};
  writeJsonAtomic(path.join(outDir, 'request.json'), { ...request, answer: request?.answer ? { ...answered, failed, digest: text === null ? null : sha256(text) } : null });
  const readOnlyViolation = hasChanged();
  // A background reviewer would take the changed files as its starting point, so a violation ends the attempt here.
  if (failed && !readOnlyViolation && implementer !== 'native' && reviewerInstalled(implementer)) return { notStarted: failed };
  const status = text !== null ? 'completed' : failed ? 'failed' : 'timeout';
  const error = status === 'completed' ? null : failed ? `the agent could not start this reviewer: ${failed}`
    : `no answer was submitted within --timeout ${timeout}${request?.handedOutAt ? '' : '; wait never handed the request to the agent'}`;
  const result = {
    schema: RESULT_SCHEMA, tool: 'native', transport: 'native', requestId: id, workdir: cwd, timeout, effort,
    requestedProvider: provider, provider: answered.provider ?? null, model, servedModel: answered.model ?? null, authorization: answered.authorization ?? null,
    status, exitCode: status === 'completed' ? 0 : 1, signal: null, finalMessage: text ?? '', ...(error ? { error } : {}),
    startedAt: new Date(started).toISOString(), finishedAt: nowIso(), briefPath,
    touchedFiles: gitTouchedFiles(cwd), readOnlyViolation,
  };
  writeJsonAtomic(path.join(outDir, 'result.json'), result);
  return { exitCode: result.exitCode, signal: null, stderrTail: '', result, seconds: Math.round((Date.now() - started) / 1000) };
}

// ---------- what runs and receipts say about it ----------

/** Warnings for one attempt's agents. */
export function nativeWarnings(agents) {
  const answered = agents.filter(agent => agent.transport === 'native' && agent.status === 'completed');
  return [
    ...(answered.length ? [`${answered.map(agent => agent.stage).join(', ')}: started by the agent, which carried the answer; not an isolated reviewer`] : []),
    ...answered.filter(agent => agent.authorization).map(agent => `${agent.stage}: answered by ${agent.provider} ${agent.servedModel} instead of ${agent.requestedProvider} ${agent.requestedModel ?? '(provider default)'} (${agent.authorization})`),
    ...agents.filter(agent => agent.nativeFailure).map(agent => `${agent.stage}: the agent could not start this reviewer (${agent.nativeFailure}); it ran in the background instead`),
  ];
}
/** Receipt fields when any review that counted came from a reviewer the agent started; otherwise empty. */
export function nativeReceipt(run) {
  const nativeReviewers = run.rounds.flatMap(round => [...round.attempts, ...(round.judge?.attempts ?? [])].filter(attempt => attempt.status === 'completed')
    .flatMap(attempt => attempt.agents.filter(agent => agent.transport === 'native' && agent.status === 'completed'))
    .map(agent => ({ round: round.round, stage: agent.stage, requestedProvider: agent.requestedProvider, requestedModel: agent.requestedModel ?? null, provider: agent.provider, model: agent.servedModel })));
  return nativeReviewers.length ? { transport: 'native', nativeReviewers } : {};
}

// ---------- commands ----------

function readAnswer(source, request) {
  let text;
  if (source === '-') text = readStdin();
  else {
    let file;
    try { file = fs.realpathSync(path.resolve(source)); } catch (error) { throw usage(`cannot read --answer: ${error.message}`); }
    if ([request.checkout, request.cwd].some(dir => isInside(dir, file))) throw usage('keep the answer file outside the repository, where it would look like a change the reviewer made; the submit command names a place for it');
    text = fs.readFileSync(file, 'utf8');
  }
  if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) throw usage('the answer is larger than 1 MiB');
  if (extractJson(text) === null) throw usage('the answer has no complete JSON block; pass the reviewer\'s whole final message, unshortened');
  return text;
}
/** The authorization that lets another provider or model answer; null when the requested one did. */
function checkIdentity(request, { provider, model, reason }) {
  if (![provider, model].every(value => REPORTED_NAME.test(value ?? ''))) throw usage('--provider and --model must name what answered');
  if (provider === request.provider && (!request.model || model === request.model)) return null;
  if (reason === undefined) throw usage(`request ${request.id} asks for ${request.provider} ${request.model ?? '(any model)'}, not ${provider} ${model}; start the requested reviewer, report --failed, or pass --reason "user authorized: <instruction>" once the user has chosen this one`);
  requireAuthorization(reason);
  return reason;
}
function submitCommand(flags) {
  const home = debateHome();
  requireWritableHome(home);
  if (!new RegExp(`^${REQUEST_ID.source}$`).test(flags.request ?? '')) throw usage('--request must be a request ID from plan wait or code wait');
  if ((flags.answer === undefined) === (flags.failed === undefined)) throw usage('pass either --answer or --failed');
  if (flags.failed !== undefined && !flags.failed.trim()) throw usage('--failed needs the reason');
  const request = pendingRequests(home).find(({ id }) => id === flags.request);
  const text = request && flags.answer !== undefined ? readAnswer(flags.answer, request) : null;
  const { kind, runId, answerFile } = updateRequest(home, flags.request, current => ({
    ...current,
    answer: { at: nowIso(), ...(text === null ? { failed: diagnostic(flags.failed.trim()) } : { provider: flags.provider, model: flags.model, authorization: checkIdentity(current, flags), text }) },
  }));
  fs.rmSync(answerFile, { force: true });
  printJson({ ok: true, request: flags.request, runId, accepted: text === null ? 'failure' : 'answer', wait: cliCommand(`${kind} wait --run ${runId} --max-wait 180s --compact`) });
  return 0;
}
export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return cmd ? 0 : 2; }
  const { flags } = parseArgs(rest, { values: ['request', 'provider', 'model', 'answer', 'failed', 'reason'] });
  if (flags.help) { process.stdout.write(HELP); return 0; }
  if (cmd !== 'submit') throw usage(`unknown command ${cmd}`);
  return submitCommand(flags);
}
