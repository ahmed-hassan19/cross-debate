// Offline workflow tests for the plan, code and hook commands. No network, no model CLIs: relays are only reached
// through a PATH that lacks codex/claude, so they fail fast with *_unavailable. Run: node --test tests/*.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const SKILL = path.resolve(HERE, '..', 'skills', 'cross-debate');
const SCRIPTS = path.join(SKILL, 'scripts');
const CLI = path.join(SCRIPTS, 'debate.mjs');
const SCRATCH = fs.mkdtempSync(path.join(process.env.DEBATE_TEST_SCRATCH || os.tmpdir(), 'debate-test-'));
const HOME = path.join(SCRATCH, 'home');
const XDG = path.join(SCRATCH, 'xdg');
const BIN = path.join(SCRATCH, 'bin');

// environment: scratch HOME/DEBATE_HOME, scratch lane config, isolated git config, no codex/claude on PATH,
// and no installed delegate-skills: relays and delegate-setup resolve from the pinned vendor copy.
process.env.HOME = path.join(SCRATCH, 'user-home');
fs.mkdirSync(process.env.HOME, { recursive: true });
for (const name of ['DELEGATE_SKILLS_DIR', 'CODEX_HOME', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', ...Object.keys(process.env).filter(key => /^(T3CODE|ORCA)_/.test(key))]) delete process.env[name];
process.env.DEBATE_HOME = HOME;
process.env.XDG_CONFIG_HOME = XDG;
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_SYSTEM = '/dev/null';
delete process.env.DEBATE_CHILD;
delete process.env.DEBATE;
fs.mkdirSync(path.join(XDG, 'cross-debate'), { recursive: true });
fs.copyFileSync(path.join(FIX, 'lane-config.json'), path.join(XDG, 'cross-debate', 'config.json'));
fs.mkdirSync(BIN, { recursive: true });
for (const tool of ['git', 'sh', 'bash', 'zsh', 'env', 'ls']) {
  const r = spawnSync('which', [tool], { encoding: 'utf8' });
  if (r.status === 0) fs.symlinkSync(r.stdout.trim(), path.join(BIN, tool));
}
fs.symlinkSync(process.execPath, path.join(BIN, 'node'));
process.env.PATH = `${BIN}:/usr/bin:/bin`;

const common = await import(path.join(SCRIPTS, 'lib', 'common.mjs'));
const plan = await import(path.join(SCRIPTS, 'plan.mjs'));
const code = await import(path.join(SCRIPTS, 'code.mjs'));
const hooks = await import(path.join(SCRIPTS, 'hooks.mjs'));
const local = await import(path.join(SCRIPTS, 'lib', 'local.mjs'));
const recovery = await import(path.join(SCRIPTS, 'lib', 'recovery.mjs'));

before(() => { common.ensureHome(HOME); });
after(() => { fs.rmSync(SCRATCH, { recursive: true, force: true }); });

// ---------- helpers ----------

function sh(cwd, cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, ...(opts.env || {}) }, input: opts.input });
  if (r.status !== 0 && !opts.allowFail) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
  return r;
}
function gitc(cwd, ...args) { return sh(cwd, 'git', args).stdout.trim(); }
let repoCounter = 0;
function makeRepo(name = `repo${++repoCounter}`, { enrolled = true } = {}) {
  const dir = path.join(SCRATCH, name);
  fs.mkdirSync(dir, { recursive: true });
  gitc(dir, 'init', '-q', '-b', 'main');
  gitc(dir, 'config', 'user.email', 'test@example.com');
  gitc(dir, 'config', 'user.name', 'Test');
  gitc(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'app.py'), 'def avg(items):\n    total = sum(items)\n    return total / len(items)\n');
  gitc(dir, 'add', '-A');
  gitc(dir, 'commit', '-q', '-m', 'chore: init');
  if (enrolled) common.changeRepositoryScope(dir, true, HOME);
  return fs.realpathSync(dir);
}
/** Run `debate.mjs <command> ...args`; opts.cli selects another copy of the entrypoint. */
function cli(command, args, opts = {}) {
  const r = spawnSync(process.execPath, [opts.cli || CLI, command, ...args], { encoding: 'utf8', env: { ...process.env, ...(opts.env || {}) }, input: opts.input, cwd: opts.cwd || SCRATCH });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { json = null; }
  return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
}
function readFix(name) { return JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8')); }
function writeRelayResult(dir, { status = 'completed', doc, readOnlyViolation, extra = {} }) {
  fs.mkdirSync(dir, { recursive: true });
  const finalMessage = doc ? `Here you go\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n` : '';
  const result = { schema: 'delegate-relay.result.v1', status, finalMessage, threadId: 'thread-1', startedAt: '2026-09-10T10:00:00.000Z', finishedAt: '2026-09-10T10:04:00.000Z', ...extra };
  if (readOnlyViolation !== undefined) result.readOnlyViolation = readOnlyViolation;
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(result));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50 } })}\n`);
  return dir;
}
const PLAN_BODY = '# Plan\n\nStep 1: load files.\nStep 2: hash them.\n';
const PLAN_REVISED = '# Plan\n\nStep 1: load files.\nStep 2: normalize CRLF, then hash them.\n';
const SEAT = 'claude';
const SESSION = 'sess-plan-1';
function newPlanRun(overrides = {}) {
  const run = plan.newPlanRun({ seat: SEAT, sessionId: SESSION, cwd: SCRATCH, sourcePath: null, origin: 'stdin', timeout: '20m', ...overrides });
  common.createRun(HOME, run);
  return run.runId;
}
const REVIEWER = { implementer: 'codex', lane: 'plan-main-claude', model: 'model-a', effort: 'high', source: 'global' };
const SECOND_REVIEWER = { implementer: 'claude', lane: 'plan-debate', model: 'model-c', effort: 'high', source: 'global', role: 'secondary-1' };
function attemptRelayDir(runId) {
  const run = common.loadRun(HOME, runId);
  const round = run.rounds[run.rounds.length - 1];
  const attempt = round.attempts[round.attempts.length - 1];
  return { relayDir: path.join(common.runDir(HOME, runId), attempt.dir, 'relay'), round: round.round, attempt: attempt.attempt };
}
function runReviewRound(runId, body, doc, ingestOpts = {}) {
  plan.startRound(HOME, runId, body);
  plan.startAttempt(HOME, runId, REVIEWER);
  const { relayDir, round, attempt } = attemptRelayDir(runId);
  writeRelayResult(relayDir, { doc, ...ingestOpts });
  return plan.ingestPlanReview(HOME, runId, round, attempt, relayDir, { exitCode: 0 });
}
function runPairedReviewRound(runId, body, primaryDoc, secondaryDoc) {
  plan.startRound(HOME, runId, body);
  plan.startAttempt(HOME, runId, [REVIEWER, SECOND_REVIEWER]);
  const run = common.loadRun(HOME, runId);
  const round = run.rounds.at(-1);
  const attempt = round.attempts.at(-1);
  const attemptDir = path.join(common.runDir(HOME, runId), attempt.dir);
  const primaryRelay = path.join(attemptDir, 'relay');
  const secondaryRelay = path.join(attemptDir, 'relay-secondary-1');
  writeRelayResult(primaryRelay, { doc: primaryDoc, readOnlyViolation: false });
  writeRelayResult(secondaryRelay, { doc: secondaryDoc, readOnlyViolation: null });
  return plan.ingestPlanReview(HOME, runId, round.round, attempt.attempt, [
    { role: 'primary', reviewer: REVIEWER, relayDir: primaryRelay, exitCode: 0, seconds: 240 },
    { role: 'secondary-1', reviewer: SECOND_REVIEWER, relayDir: secondaryRelay, exitCode: 0, seconds: 240 },
  ]);
}
function installPairedCli(binDir, implementer, doc) {
  fs.mkdirSync(binDir, { recursive: true });
  const message = ['Here you go', '```json', JSON.stringify(doc, null, 2), '```', ''].join('\n');
  const script = implementer === 'codex'
    ? `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
const outFile = args[args.indexOf('-o') + 1];
const out = path.dirname(outFile);
const me = 'codex', peer = 'claude';
const marker = name => path.join(path.dirname(out), name);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(name) {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(marker(name))) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + name);
    await sleep(20);
  }
}
(async () => {
  fs.writeFileSync(marker(me + '.started'), '');
  await waitFor(peer + '.started');
  if (me !== process.env.FIRST_RELAY) {
    await waitFor(peer + '.finished');
    if (process.env.HOLD_RELAY) await waitFor('release');
  }
  const failed = process.env.FAIL_RELAY === me;
  if (!failed) {
    fs.writeFileSync(outFile, ${JSON.stringify(message)});
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-paired' }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 10 } }));
  } else {
    process.stderr.write('Reviewer unavailable\\n');
  }
  fs.appendFileSync(marker('finished-order'), me + '\\n');
  fs.writeFileSync(marker(me + '.finished'), '');
  process.exit(failed ? 1 : 0);
})();
`
    : `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const out = path.dirname(args[args.indexOf('--settings') + 1]);
const me = 'claude', peer = 'codex';
const marker = name => path.join(path.dirname(out), name);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(name) {
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(marker(name))) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + name);
    await sleep(20);
  }
}
(async () => {
  fs.writeFileSync(marker(me + '.started'), '');
  await waitFor(peer + '.started');
  if (me !== process.env.FIRST_RELAY) {
    await waitFor(peer + '.finished');
    if (process.env.HOLD_RELAY) await waitFor('release');
  }
  const failed = process.env.FAIL_RELAY === me;
  if (!failed) {
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-paired', result: ${JSON.stringify(message)} }));
  } else {
    process.stderr.write('Reviewer unavailable\\n');
  }
  fs.appendFileSync(marker('finished-order'), me + '\\n');
  fs.writeFileSync(marker(me + '.finished'), '');
  process.exit(failed ? 1 : 0);
})();
`;
  fs.writeFileSync(path.join(binDir, implementer), script, { mode: 0o755 });
}
function hookPayload(sessionId, cwd, extra = {}) { return { session_id: sessionId, cwd, transcript_path: path.join(SCRATCH, 'transcript.jsonl'), permission_mode: 'default', hook_event_name: 'Stop', ...extra }; }
function hook(seat, event, payload, opts = {}) { return hooks.handleHook(seat, event, payload, { home: HOME, env: { ...process.env, ...(opts.env || {}) }, now: opts.now }); }

// ---------- entry points ----------

test('failure diagnostics classify and redact results, while served-model identity requires runtime evidence', () => {
  const details = recovery.failureDetails({ status: 'failed', error: 'claude returned an error result (success)', finalMessage: 'Rate limit reached. Resets at 03:00 UTC\napi_key=private-value', stderrTail: 'https://user:password@example.test' });
  assert.equal(details.failureClass, 'rate_limited');
  assert.match(details.resetHint, /03:00 UTC/);
  assert.doesNotMatch(JSON.stringify(details), /private-value|user:password/);
  assert.equal(recovery.failureDetails({ status: 'codex_unavailable' }).failureClass, 'cli_unavailable');
  assert.equal(recovery.failureDetails({ status: 'timeout' }).failureClass, 'timeout');
  for (const stderrTail of ['permission requested: external_directory (/tmp/*); auto-rejecting', 'auto-rejecting']) {
    const denied = recovery.failureDetails({ stderrTail }, 'backend');
    assert.equal(denied.failureClass, 'sandbox_denied');
    assert.match(denied.resetHint, /external_directory can block reads too/);
  }
  const eventsPath = path.join(SCRATCH, 'no-route-events.jsonl');
  fs.writeFileSync(eventsPath, `${JSON.stringify({ type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: agent-platform/m' } })}\n`);
  const noRoute = { status: 'failed', finalMessage: '', eventsPath, isolated: true };
  assert.match(recovery.failureDetails(noRoute, 'relay').resetHint, /opencodeKeepPlugins in .*config\.json/);
  assert.equal(recovery.failureDetails({ ...noRoute, isolated: false }, 'relay').resetHint, null, 'only an isolated run gets the keep-plugin hint');
  assert.equal(recovery.diagnostic('x'.repeat(3000)).length, 2048);
  const dir = path.join(SCRATCH, 'identity');
  writeRelayResult(dir, { extra: { model: 'requested-alias' } });
  assert.deepEqual(recovery.modelIdentity(dir), { requestedModel: 'requested-alias', servedModel: null });
  fs.writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ type: 'system', subtype: 'init', model: 'actual-model' }));
  assert.equal(recovery.modelIdentity(dir).servedModel, 'actual-model');
});

test('resume audits authorization, rejects cross-session and changed input, preserves attempts and spends no new automatic retry', () => {
  const file = path.join(SCRATCH, 'resume-plan.md');
  fs.writeFileSync(file, PLAN_BODY);
  const runId = newPlanRun({ sourcePath: file, origin: 'file' });
  plan.startRound(HOME, runId, PLAN_BODY);
  for (let n = 1; n <= 2; n++) {
    plan.startAttempt(HOME, runId, REVIEWER, { retry: n === 2 });
    const loc = attemptRelayDir(runId);
    writeRelayResult(loc.relayDir, { status: 'failed', extra: { finalMessage: 'Reviewer relay crashed' } });
    plan.ingestPlanReview(HOME, runId, 1, n, loc.relayDir);
  }
  const auth = { seat: SEAT, session: SESSION, reason: 'user authorized: retry now' };
  assert.equal(plan.reviewDoc(common.loadRun(HOME, runId)).needsUserDecision, true);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { resume: { ...auth, session: 'different' } }), /original seat\/session/);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { resume: { ...auth, reason: 'retry' } }), /actual choice/);
  fs.appendFileSync(file, 'new input');
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { resume: auth }), /plan file changed/);
  fs.writeFileSync(file, PLAN_BODY);
  plan.startAttempt(HOME, runId, REVIEWER, { resume: auth });
  let loc = attemptRelayDir(runId);
  writeRelayResult(loc.relayDir, { status: 'failed' });
  let run = plan.ingestPlanReview(HOME, runId, 1, 3, loc.relayDir);
  assert.equal(run.status, 'stopped');
  assert.equal(run.rounds.length, 1);
  assert.equal(run.retryUsed, true);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { retry: true }), /retry/);
  plan.startAttempt(HOME, runId, { ...REVIEWER, implementer: 'claude', lane: 'selected' }, { resume: { ...auth, reviewerLane: 'selected' } });
  loc = attemptRelayDir(runId);
  writeRelayResult(loc.relayDir, { doc: readFix('plan-review-round1.json'), readOnlyViolation: false });
  run = plan.ingestPlanReview(HOME, runId, 1, 4, loc.relayDir);
  assert.equal(run.status, 'awaiting_verdict');
  assert.equal(run.recoveries.length, 2);
  assert.equal(run.warnings.some(w => (w.match(/Historical failure/g) || []).length > 1), false);
  assert.equal(run.recoveries[1].overrides.reviewer, 'selected');
  assert.equal(run.rounds[0].attempts.length, 4);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { resume: auth }), /exhausted failed/);
  plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
  const fin = plan.finishPlan(HOME, runId);
  assert.equal(fin.outcome, 'completed');
  assert.doesNotMatch(fin.reviewSection, /reviewer claude/);
  assert.doesNotMatch(fin.reviewSection, /This round is unreviewed/);
  assert.equal(common.statsRowFromRun(common.loadRun(HOME, runId)).agents.length, 4);
});

test('a finished failure in a later round resumes despite an old completed outcome and expires the old receipt', () => {
  const runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  plan.startRound(HOME, runId, PLAN_REVISED);
  for (let n = 1; n <= 2; n++) {
    plan.startAttempt(HOME, runId, REVIEWER, { retry: n === 2 });
    const loc = attemptRelayDir(runId);
    writeRelayResult(loc.relayDir, { status: 'failed' });
    plan.ingestPlanReview(HOME, runId, 2, n, loc.relayDir);
  }
  common.updateRun(HOME, runId, r => { r.status = 'finished'; r.outcome = 'completed'; r.finishedAt = '2020-01-01T00:00:00Z'; r.plan.firstFinishedAt = r.finishedAt; r.plan.receipt = { digest: 'legacy' }; return r; });
  const run = plan.startAttempt(HOME, runId, REVIEWER, { resume: { seat: SEAT, session: SESSION, reason: 'user authorized: try again' } });
  assert.equal(run.plan.receipt, null);
  assert.equal(run.plan.firstFinishedAt, null);
  assert.equal(run.finishedAt, null);
  assert.equal(run.outcome, null);
  assert.equal(run.recoveries[0].priorReceipt.digest, 'legacy');
  assert.equal(run.rounds.length, 2);
});

test('later plan recovery validates that round’s file or stdin snapshot, not the original source file', () => {
  for (const origin of ['file', 'stdin']) {
    const original = path.join(SCRATCH, `original-${origin}.md`);
    const revised = path.join(SCRATCH, `revised-${origin}.md`);
    fs.writeFileSync(original, PLAN_BODY);
    fs.writeFileSync(revised, PLAN_REVISED);
    const runId = newPlanRun({ sourcePath: original, origin: 'file' });
    runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
    plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
    plan.startRound(HOME, runId, PLAN_REVISED, { sourcePath: origin === 'file' ? revised : null, origin });
    for (let n = 1; n <= 2; n++) {
      plan.startAttempt(HOME, runId, REVIEWER, { retry: n === 2 });
      const loc = attemptRelayDir(runId);
      writeRelayResult(loc.relayDir, { status: 'failed' });
      plan.ingestPlanReview(HOME, runId, 2, n, loc.relayDir);
    }
    const run = common.loadRun(HOME, runId);
    const auth = { seat: SEAT, session: SESSION, reason: 'user authorized: retry the unchanged revised input' };
    fs.unlinkSync(original);
    assert.doesNotThrow(() => recovery.validateResume(run, auth, HOME));
    fs.appendFileSync(revised, 'changed live source');
    if (origin === 'file') assert.throws(() => recovery.validateResume(run, auth, HOME), /plan file changed/);
    else assert.doesNotThrow(() => recovery.validateResume(run, auth, HOME));
  }
});

test('scope transitions support live worktrees backed by bare repositories but still reject missing worktrees', () => {
  const seed = makeRepo();
  const bare = path.join(SCRATCH, 'scope-bare.git');
  const worktree = path.join(SCRATCH, 'scope-bare-worktree');
  gitc(SCRATCH, 'clone', '--quiet', '--bare', seed, bare);
  gitc(SCRATCH, '--git-dir', bare, 'worktree', 'add', '--quiet', worktree, 'main');
  const disabled = common.changeRepositoryScope(worktree, false, HOME);
  assert.deepEqual(disabled.worktrees, [fs.realpathSync(worktree)]);
  assert.equal(common.repositoryScope(worktree).enabled, false);
  assert.equal(common.changeRepositoryScope(worktree, true, HOME).enabled, true);
  const other = path.join(SCRATCH, 'scope-bare-other');
  gitc(worktree, 'worktree', 'add', '--quiet', '-b', 'other', other);
  fs.renameSync(other, `${other}-moved`);
  assert.throws(() => common.changeRepositoryScope(worktree, false, HOME), /cannot inspect 1 linked worktree\(s\).*worktree prune -v.*worktree repair <new-path>/);
  assert.equal(common.repositoryScope(worktree).enabled, true);
});

test('scope transitions revoke approvals across worktrees, refuse active or uncheckable worktrees, and preserve disabled target routing', () => {
  const repo = makeRepo();
  const linked = path.join(SCRATCH, 'transition-linked');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'linked', linked);
  const ids = [common.repoIdentity(repo), common.repoIdentity(linked)];
  for (const id of ids) common.updateLedger(HOME, id, l => { l.approvals.push({ approvalId: id.repoKey, consumedAt: null }); return l; });
  const disabled = common.changeRepositoryScope(repo, false, HOME);
  assert.equal(disabled.supersededApprovals, 2);
  for (const id of ids) assert.match(common.loadLedger(HOME, id.repoKey).approvals[0].consumedAt, /scope-disable/);
  common.updateLedger(HOME, ids[1], l => { l.approvals.push({ approvalId: 'while-off', consumedAt: null }); return l; });
  assert.equal(common.changeRepositoryScope(repo, true, HOME).supersededApprovals, 1);
  common.updateLedger(HOME, ids[1], l => { l.active = { runId: 'active' }; return l; });
  assert.throws(() => common.changeRepositoryScope(repo, false, HOME), /active candidates/);
  assert.equal(common.repositoryScope(repo).enabled, true);
  common.updateLedger(HOME, ids[1], l => { l.active = null; return l; });
  fs.renameSync(linked, `${linked}-moved`);
  const gone = path.join(SCRATCH, 'transition-gone');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'gone', gone);
  fs.rmSync(gone, { recursive: true });
  assert.throws(() => common.changeRepositoryScope(repo, false, HOME), /cannot inspect 2 linked worktree\(s\).*git worktree prune -v/);
  fs.renameSync(`${linked}-moved`, linked);
  gitc(repo, 'worktree', 'prune');
  common.changeRepositoryScope(repo, false, HOME);
  const enabled = makeRepo();
  const decide = (command, cwd = enabled) => common.gitGateDecision({ command, cwd, home: HOME });
  assert.equal(decide(`git -C '${repo}' push origin main`).decision, 'pass');
  assert.equal(decide(`cd '${repo}' && git push origin main`).decision, 'pass');
  assert.equal(decide(`git -C '${enabled}' push origin main`, repo).decision, 'deny');
  for (const cmd of ['env GIT_DIR=.git git push origin main', 'sudo git push origin main', 'git push origin main | tee log', 'git --git-dir=.git push origin main']) assert.equal(decide(cmd, repo).decision, 'deny', cmd);
  assert.equal(decide(`git -C '${repo}' push origin main && git -C '${enabled}' push origin main`).decision, 'deny');
  for (const seat of ['claude', 'codex']) assert.equal(hook(seat, 'PreToolUse', hookPayload('target-test', enabled, { tool_name: 'Bash', tool_input: { command: 'git push origin main', workdir: repo } })).output, null);
});

test('repository scope defaults on, and explicit opt-out applies to linked worktrees', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  assert.equal(common.repositoryScope(repo).configured, null);
  assert.equal(common.repositoryScope(repo).enabled, true);
  assert.equal(common.repositoryScope(SCRATCH).enabled, false);
  assert.equal(cli('scope', ['disable', '--cwd', repo]).status, 0);
  for (const seat of ['claude', 'codex']) {
    const sid = `scope-${seat}`;
    const payload = hookPayload(sid, repo, { permission_mode: 'plan', last_assistant_message: '<proposed_plan>unreviewed</proposed_plan>' });
    assert.equal(hook(seat, 'SessionStart', payload).output, null);
    assert.equal(hook(seat, 'UserPromptSubmit', payload).output, null);
    assert.equal(hook(seat, 'Stop', payload).output, null);
    assert.equal(hook(seat, 'PreToolUse', { ...payload, tool_name: 'ExitPlanMode', tool_input: {} }).output, null);
    assert.equal(hook(seat, 'PreToolUse', { ...payload, tool_name: 'Bash', tool_input: { command: 'git push origin main' } }).output, null);
    assert.equal(common.loadSession(HOME, seat, sid).generation, 1);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey), null);
  }
  const linked = path.join(SCRATCH, 'scope-linked');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'linked', linked);
  assert.equal(common.repositoryScope(linked).enabled, false);
  assert.equal(cli('scope', ['enable', '--cwd', linked]).status, 0);
  assert.equal(common.repositoryScope(repo).enabled, true);
  assert.equal(common.repositoryScope(linked).enabled, true);
  assert.equal(cli('scope', ['disable', '--cwd', repo]).status, 0);
  assert.equal(common.repositoryScope(linked).enabled, false);
  gitc(repo, 'config', '--local', 'debate.enabled', 'invalid');
  const invalid = common.repositoryScope(repo);
  assert.equal(invalid.configured, null);
  assert.equal(invalid.enabled, false);
  assert.equal(invalid.effective, false);
  assert.equal(invalid.warnings.length, 1);
  assert.match(invalid.warnings[0], /defaulting to disabled/);
});

test('fresh init and clones of enabled repositories default on', () => {
  const fresh = path.join(SCRATCH, 'fresh-init');
  fs.mkdirSync(fresh);
  gitc(fresh, 'init', '-q');
  const seed = makeRepo();
  const clone = path.join(SCRATCH, 'fresh-clone');
  gitc(SCRATCH, 'clone', '--quiet', seed, clone);
  for (const repo of [fresh, clone]) {
    const scope = common.repositoryScope(repo);
    assert.notEqual(scope.identity, null);
    assert.equal(scope.configured, null);
    assert.equal(scope.effective, true);
  }
  assert.equal(common.repositoryScope(seed).enabled, true);
});

test('an unborn Git session reviews its root commit and can approve that commit for push', () => {
  const repo = path.join(SCRATCH, 'root-candidate');
  fs.mkdirSync(repo);
  gitc(repo, 'init', '-q', '-b', 'main');
  gitc(repo, 'config', 'user.email', 'test@example.com');
  gitc(repo, 'config', 'user.name', 'Test');
  const sid = 'root-session';
  assert.equal(hook('codex', 'SessionStart', hookPayload(sid, repo)).output, null);
  const base = common.loadLedger(HOME, common.repoIdentity(repo).repoKey).baselines[common.sessionKey('codex', sid)].headSha;
  assert.equal(base, common.emptyTreeSha(repo));
  const first = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', repo]).json;
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(cli('code', ['waive', '--run', first.runId, '--reason', 'user approved: abandon before first commit']).json.outcome, 'abandoned');
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active, null);
  assert.equal(cli('scope', ['disable', '--cwd', repo]).status, 0);
  assert.equal(cli('scope', ['enable', '--cwd', repo]).status, 0);
  const begun = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', repo]).json;
  assert.equal(begun.ok, true, JSON.stringify(begun));
  fs.writeFileSync(path.join(repo, 'app.py'), 'print(1)\n');
  const root = commitAll(repo, 'feat: root');
  assert.equal(code.adoptionCheck(repo, { reason: 'observed local root commit' }).baseSha, base);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, begun.runId), { skipLanes: true }).ok, true);
  const snapshot = local.snapshotWorkingTree(repo, { base });
  assert.equal(snapshot.pr.emptyBase, true);
  assert.match(gitc(snapshot.dir, 'diff', `${base}..HEAD`), /app\.py/);
  snapshot.cleanup();
  startCodeRoundAndAttempt(begun.runId);
  ingestFixture(begun.runId, 'backend-clean.json');
  const verdict = path.join(common.runDir(HOME, begun.runId), 'root-verdict.json');
  fs.writeFileSync(verdict, JSON.stringify({ review_rating: 9, verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [] }));
  assert.equal(cli('code', ['verdict', '--run', begun.runId, '--round', '1', '--verdicts', verdict]).json.next, 'stop');
  assert.equal(cli('code', ['finish', '--run', begun.runId]).json.outcome, 'passed');
  assert.equal(hook('codex', 'Stop', hookPayload(sid, repo)).output, null);
  const remote = path.join(SCRATCH, 'github.com', 'owner', 'root.git');
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  gitc(SCRATCH, 'init', '--bare', '-q', remote);
  gitc(repo, 'remote', 'add', 'origin', remote);
  const approval = cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push root commit to origin main']).json;
  assert.equal(approval.ok, true, JSON.stringify(approval));
  assert.equal(approval.approval.commitSha, root);
});

test('unreadable local config read disables automation with a diagnostic', () => {
  const repo = makeRepo();
  const configPath = path.join(repo, '.git', 'config');
  const before = fs.readFileSync(configPath, 'utf8');
  const shimBin = path.join(SCRATCH, 'config-read-failure-bin');
  fs.mkdirSync(shimBin);
  const realGit = fs.realpathSync(path.join(BIN, 'git'));
  fs.writeFileSync(path.join(shimBin, 'git'), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] === 'config' && args.includes('--local') && args.includes('--get-all')) {
  process.stderr.write('fatal: unable to read local config\\n');
  process.exit(128);
}
const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });
process.exit(r.status ?? 1);
`, { mode: 0o700 });
  const result = cli('scope', ['status', '--cwd', repo], { env: { PATH: `${shimBin}:${process.env.PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(result.json.identity, null);
  assert.equal(result.json.configured, null);
  assert.equal(result.json.enabled, false);
  assert.equal(result.json.effective, false);
  assert.deepEqual(result.json.warnings, ['invalid or unreadable local debate.enabled; defaulting to disabled']);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
});

test('scope status is read-only, ignores global/system/includes, accepts Git booleans and symlinks, and mid-session activation has no invented baseline', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  const isolated = path.join(SCRATCH, 'status-only-home');
  const configPath = path.join(repo, '.git', 'config');
  const before = fs.readFileSync(configPath, 'utf8');
  const result = cli('scope', ['status', '--cwd', repo], { env: { DEBATE_HOME: isolated } });
  assert.equal(result.json.effective, true);
  assert.equal(fs.existsSync(isolated), false);
  assert.equal(fs.readFileSync(configPath, 'utf8'), before);
  const global = path.join(SCRATCH, 'ignored-config');
  fs.writeFileSync(global, '[debate]\n enabled = true\n');
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    const r = cli('scope', ['status', '--cwd', repo], { env: { [key]: global } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.enabled, true);
  }
  gitc(repo, 'config', 'include.path', global);
  assert.equal(common.repositoryScope(repo).enabled, true);
  gitc(repo, 'config', 'debate.enabled', 'yes');
  assert.equal(common.repositoryScope(repo).enabled, true);
  gitc(repo, 'config', 'debate.enabled', 'no');
  assert.equal(common.repositoryScope(repo).configured, false);
  assert.equal(common.repositoryScope(repo).enabled, false);
  const symlink = path.join(SCRATCH, 'repo-link');
  fs.symlinkSync(repo, symlink);
  assert.equal(common.repositoryScope(symlink).enabled, false);
  const sid = 'mid-session-scope';
  hook('codex', 'SessionStart', hookPayload(sid, repo));
  common.changeRepositoryScope(repo, true, HOME);
  hook('codex', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'continue' }));
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).baselines[common.sessionKey('codex', sid)], undefined);
  assert.equal(hook('codex', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  const nonrepo = hookPayload('nonrepo-metadata', SCRATCH, { permission_mode: 'plan' });
  for (const seat of ['claude', 'codex']) {
    assert.equal(hook(seat, 'SessionStart', nonrepo).output, null);
    assert.equal(hook(seat, 'UserPromptSubmit', nonrepo).output, null);
    assert.equal(common.loadSession(HOME, seat, 'nonrepo-metadata').generation, 1);
  }
});

test('explicit plan and code workflows remain available without enrollment in both seats', () => {
  for (const seat of ['claude', 'codex']) {
    const repo = makeRepo(undefined, { enrolled: false });
    common.changeRepositoryScope(repo, false, HOME);
    const sid = `explicit-unenrolled-${seat}`;
    const id = newPlanRun({ seat, sessionId: sid, cwd: repo });
    runReviewRound(id, PLAN_BODY, readFix('plan-review-round1.json'));
    plan.applyVerdict(HOME, id, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
    assert.equal(plan.finishPlan(HOME, id).outcome, 'completed');
    const begun = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]);
    assert.equal(begun.status, 0, begun.stderr);
    assert.equal(begun.json.ok, true);
    const payload = hookPayload(sid, repo);
    fs.appendFileSync(path.join(repo, 'app.py'), '# unreviewed change\n');
    assert.equal(hook(seat, 'UserPromptSubmit', payload).output, null);
    assert.equal(hook(seat, 'Stop', payload).output, null);
    for (const command of ['git commit --amend --no-edit', 'git push origin main']) {
      assert.equal(hook(seat, 'PreToolUse', { ...payload, tool_name: 'Bash', tool_input: { command } }).output, null);
    }
    assert.equal(common.repositoryScope(repo).configured, false);
  }
});

test('review routing follows lane bindings and code preflight accepts the configured implementer', () => {
  const repo = makeRepo();
  const selected = plan.planPreflight('codex', repo, 'plan-main-claude');
  assert.equal(selected.ok, true, selected.reason);
  assert.equal(selected.reviewer.implementer, 'codex');
  assert.deepEqual(selected.reviewers.map(r => [r.role, r.implementer, r.lane]), [['primary', 'codex', 'plan-main-claude'], ['secondary-1', 'claude', 'plan-debate']]);
  assert.equal(selected.reviewers[1].model, 'model-c');
  assert.equal(selected.reviewers[1].effort, 'high');
  assert.equal(plan.planPreflight('codex', repo).reviewer.lane, 'plan-main');
  assert.equal(plan.planPreflight('codex', repo).reviewer.implementer, 'claude');
  assert.equal(plan.planPreflight('claude', repo).reviewer.lane, 'plan-main-claude');
  assert.equal(plan.planPreflight('codex', repo, 'missing-lane').ok, false);
  assert.match(plan.buildBrief(plan.newPlanRun({ seat: 'codex', sessionId: 'test', cwd: repo }), 1, PLAN_BODY, { implementer: 'opencode' }), /OpenCode plan agent/);
  const laneConfig = common.loadLaneConfig(repo);
  assert.equal(laneConfig.lanes['review-main'].source, 'global');
  assert.equal(recovery.resolveReviewOverride(repo, 'plan-main-claude', { globalOnly: true }).reviewer.source, 'global');

  const fleetFile = path.join(XDG, 'cross-debate', 'config.json');
  const originalFleet = fs.readFileSync(fleetFile, 'utf8');
  try {
    const fleet = JSON.parse(originalFleet);
    fleet.lanes['plan-main'] = { cli: 'codex', model: 'model-d', effort: 'medium' };
    fleet.lanes['plan-debate'] = { cli: 'opencode', model: 'provider/model-e', variant: 'high' };
    fs.writeFileSync(fleetFile, JSON.stringify(fleet));
    const rerouted = plan.planPreflight('codex', repo);
    assert.equal(rerouted.ok, true, rerouted.reason);
    assert.deepEqual(rerouted.reviewers.map(r => [r.lane, r.implementer, r.model, r.effort]), [
      ['plan-main', 'codex', 'model-d', 'medium'],
      ['plan-debate', 'opencode', 'provider/model-e', 'high'],
    ]);
  } finally {
    fs.writeFileSync(fleetFile, originalFleet);
  }

  const codeRepo = makeRepo();
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', 'dynamic-code-lanes', '--cwd', codeRepo]).json;
  fs.writeFileSync(path.join(codeRepo, 'candidate.txt'), 'review me\n');
  commitAll(codeRepo, 'feat: candidate');
  const codePreflight = code.codePreflight(HOME, common.loadRun(HOME, begun.runId));
  assert.equal(codePreflight.ok, true, JSON.stringify(codePreflight));

  // Repo-local .delegate or .cross-debate config files are ignored (global-only config)
  fs.mkdirSync(path.join(repo, '.delegate'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.delegate', 'config.json'), JSON.stringify({ version: 'delegate-fleet.v1', lanes: { 'plan-main-claude': { implementer: 'claude', model: 'rogue' } } }));
  assert.equal(recovery.resolveReviewOverride(repo, 'plan-main-claude', { globalOnly: true }).reviewer.model, 'model-a');
  assert.equal(recovery.resolveReviewOverride(repo, 'plan-main-claude').reviewer.source, 'global');
  const transcript = path.join(SCRATCH, 'runtime-model.jsonl');
  const run = plan.newPlanRun({ seat: 'claude', sessionId: 'model-observed', cwd: repo });
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { model: 'observed-model' } }));
  common.updateSession(HOME, run.seat, run.sessionId, s => { s.transcriptPath = transcript; return s; });
  assert.equal(recovery.orchestratorModel(HOME, run), 'observed-model');
  fs.appendFileSync(transcript, '\n' + JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { model: 'other-model' } }));
  assert.equal(recovery.orchestratorModel(HOME, run), null);
});

test('--help never launches a model and exits 0; helper imports have no CLI side effects', async () => {
  const beforeRuns = fs.readdirSync(path.join(HOME, 'runs'));
  const helps = [[], ['plan'], ['code'], ['review'], ['hook'], ['setup']];
  for (const args of helps) {
    const r = spawnSync(process.execPath, [CLI, ...args, '--help'], { encoding: 'utf8', cwd: SCRATCH });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stdout, /Usage|hook </);
  }
  assert.deepEqual(fs.readdirSync(path.join(HOME, 'runs')), beforeRuns);
  assert.equal(typeof plan.main, 'function');
  assert.equal(typeof code.main, 'function');
  for (const name of ['mergeClaudeSettings', 'mergeCodexHooks', 'mergeTomlWritableRoots']) assert.equal(name in common, false);
  const spaced = path.join(SCRATCH, 'home with spaces', 'debate');
  fs.cpSync(SKILL, spaced, { recursive: true });
  for (const command of ['plan', 'code', 'hook']) {
    const r = spawnSync(process.execPath, [path.join(spaced, 'scripts', 'debate.mjs'), command, '--help'], { encoding: 'utf8', cwd: SCRATCH });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Usage|hook </);
  }
  const codeSkill = fs.readFileSync(path.join(SKILL, 'references', 'code.md'), 'utf8');
  const resetAt = codeSkill.indexOf('git reset --soft');
  const beginAt = codeSkill.indexOf('debate.mjs" code begin');
  assert.ok(resetAt >= 0 && beginAt >= 0);
  assert.ok(resetAt < beginAt);
  assert.match(codeSkill, /take the result from wait --run "<run>" --max-wait 1s --compact: it prints the recorded/);
  assert.match(fs.readFileSync(path.join(SKILL, 'references', 'plan.md'), 'utf8'), /wait --run "<run>" --max-wait 1s --compact/);
  const brief = plan.buildBrief(plan.newPlanRun({ seat: SEAT, sessionId: SESSION, cwd: SCRATCH }), 1, PLAN_BODY, REVIEWER);
  assert.match(brief, /Do not write files anywhere, including temp directories; do not run tests or builds/);
  assert.doesNotMatch(brief, /summary names the finding IDs/);
  const stubBin = path.join(SCRATCH, 'stub-clis');
  fs.mkdirSync(stubBin, { recursive: true });
  const capPath = (impl) => path.join(SCRATCH, `cap-args-${impl}.json`);
  fs.writeFileSync(path.join(stubBin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(capPath('codex'))}, JSON.stringify({ args, advisorDisabled: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL }));
fs.writeFileSync(args[args.indexOf('-o') + 1], 'ok');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-1' }));
`, { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, 'opencode'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.17.13'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(capPath('opencode'))}, JSON.stringify({ args, advisorDisabled: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL }));
console.log(JSON.stringify({ type: 'text', sessionID: 'ses-1', part: { id: 'p1', type: 'text', text: 'ok' } }));
`, { mode: 0o755 });
  fs.writeFileSync(path.join(stubBin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(capPath('claude'))}, JSON.stringify({ args, advisorDisabled: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-1', result: 'ok' }));
`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  const oldAdvisor = process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL;
  process.env.PATH = `${stubBin}:/usr/bin:/bin`;
  process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '0';
  common.resetOpencodeMajor();
  try {
    for (const implementer of ['codex', 'opencode', 'claude']) {
      const dials = implementer === 'opencode' ? { model: 'prov/m' } : {};
      const relay = await common.runRelay({ implementer, dials, briefPath: plan.TEMPLATE_PATH, cwd: SCRATCH, outDir: path.join(SCRATCH, `args-${implementer}`), timeout: '10s' });
      assert.equal(relay.exitCode, 0, relay.stderrTail);
      const cap = JSON.parse(fs.readFileSync(capPath(implementer), 'utf8'));
      assert.equal(cap.advisorDisabled, '1');
      assert.equal(process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, '0');
      if (implementer === 'codex') {
        assert.equal(cap.args.includes('--ignore-user-config'), true);
        assert.equal(cap.args.includes('project_doc_max_bytes=0'), true);
        assert.equal(cap.args[cap.args.indexOf('-s') + 1], 'read-only');
      } else if (implementer === 'claude') {
        assert.equal(cap.args[cap.args.indexOf('--permission-mode') + 1], 'plan');
      } else {
        assert.equal(cap.args[cap.args.indexOf('--agent') + 1], 'plan');
      }
    }
  } finally {
    process.env.PATH = oldPath;
    if (oldAdvisor === undefined) delete process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL; else process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = oldAdvisor;
    common.resetOpencodeMajor();
  }

});

test('plan review pairs the seat-specific reviewer with plan-debate and combines both reports', () => {
  const runId = newPlanRun();
  const primary = readFix('plan-review-round1.json');
  const secondary = { ...primary, plan_rating: 9, summary: 'The plan is strong, with the same two actionable observations.' };
  const run = runPairedReviewRound(runId, PLAN_BODY, primary, secondary);
  const round = run.rounds[0];
  const attempt = round.attempts[0];
  assert.equal(attempt.status, 'completed');
  assert.equal(attempt.reviewers.length, 2);
  assert.deepEqual(attempt.agents.map(a => [a.stage, a.lane]), [['primary', 'plan-main-claude'], ['secondary-1', 'plan-debate']]);
  assert.equal(round.review.reviews.length, 2);
  assert.equal(round.review.rating, 6, 'combined rating is conservative');
  assert.deepEqual(round.review.findings.map(f => f.id), ['F1', 'F2', 'S1', 'S2']);
  assert.deepEqual(round.review.assumptions.map(a => a.id), ['A1', 'B1']);
  assert.equal(round.review.reviews[1].findings[0].sourceId, 'F1');
  assert.equal(plan.reviewDoc(run).reviewerCount, 2);
  const verdict = {
    review_rating: 6,
    no_further_review: false,
    verdicts: round.review.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Validated by the orchestrator' })),
    contest_rulings: [],
    assumptions: round.review.assumptions.map(a => ({ id: a.id, resolution: 'kept_default', changed_plan: false })),
    missed: [],
  };
  const stopped = plan.applyVerdict(HOME, runId, 1, PLAN_BODY, verdict);
  assert.equal(stopped.stopReason, 'no_changes');
});

test('detached plan wait joins overlapping reviewers and merges the secondary-first results in role order', async () => {
  const binDir = path.join(SCRATCH, 'paired-clis');
  const primary = readFix('plan-review-round1.json');
  installPairedCli(binDir, 'codex', primary);
  installPairedCli(binDir, 'claude', { ...primary, summary: 'Secondary review finished first.' });
  const source = path.join(SCRATCH, 'parallel-plan.md');
  fs.writeFileSync(source, PLAN_BODY);
  const started = cli('plan', ['review', '--new', '--seat', SEAT, '--session', 'parallel-wait', '--cwd', SCRATCH, '--plan', source, '--detach'],
    { env: { PATH: `${binDir}:/usr/bin:/bin`, DEBATE_CODEX_ISOLATE: '0', FIRST_RELAY: 'claude', HOLD_RELAY: '1' } });
  assert.equal(started.json?.status, 'running', started.stdout + started.stderr);
  assert.match(started.json.wait, /--compact/);
  const { runId, artifacts: { attemptDir } } = started.json;
  try {
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(path.join(attemptDir, 'claude.finished'))) {
      assert.ok(Date.now() < deadline, 'secondary must finish while primary is running');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(cli('plan', ['wait', '--run', runId, '--max-wait', '1s']).json.status, 'running');
  } finally {
    fs.writeFileSync(path.join(attemptDir, 'release'), '');
  }
  const waited = cli('plan', ['wait', '--run', runId, '--max-wait', '10s']);
  assert.equal(waited.json?.runStatus, 'awaiting_verdict', waited.stdout + waited.stderr);
  assert.deepEqual(waited.json.reviews.map(r => [r.role, r.summary]), [['primary', primary.summary], ['secondary-1', 'Secondary review finished first.']]);
  assert.deepEqual(waited.json.findings.map(f => f.id), ['F1', 'F2', 'S1', 'S2']);
  const { json: compact, stdout } = cli('plan', ['wait', '--run', runId, '--compact']);
  assert.equal(stdout.trim(), JSON.stringify(compact));
  assert.deepEqual(compact.reviews[1].findingIds, ['S1', 'S2']);
  assert.deepEqual(compact.reviews[1].assumptionIds, ['B1']);
  assert.equal(compact.findings[2].sourceId, 'F1');
  assert.equal(compact.assumptions[1].sourceId, 'A1');
  for (const review of compact.reviews) {
    assert.ok(!('findings' in review || 'assumptions' in review));
    review.findings = review.findingIds.map(id => compact.findings.find(f => f.id === id));
    review.assumptions = review.assumptionIds.map(id => compact.assumptions.find(a => a.id === id));
    delete review.findingIds;
    delete review.assumptionIds;
  }
  assert.deepEqual(compact, waited.json);
  assert.deepEqual(cli('plan', ['wait', '--run', runId]).json, waited.json);
  assert.equal(fs.readFileSync(path.join(attemptDir, 'finished-order'), 'utf8'), 'claude\ncodex\n');
  const done = common.loadRun(HOME, runId);
  const attempt = done.rounds[0].attempts[0];
  assert.equal(attempt.status, 'completed');
  assert.equal(attempt.promptSizes.length, 2);
  for (const [i, name] of ['brief.md', 'brief-secondary-1.md'].entries()) {
    const brief = fs.readFileSync(path.join(attemptDir, name), 'utf8');
    assert.equal(attempt.promptSizes[i].briefBytes, Buffer.byteLength(brief));
    assert.equal(attempt.promptSizes[i].planBytes, Buffer.byteLength(PLAN_BODY));
    assert.ok(brief.includes(PLAN_BODY.trimEnd()));
    assert.doesNotMatch(brief, /promptSizes|planBytes|historyBytes|briefBytes/);
  }
  assert.equal(common.statsRowFromRun(done).promptSizes.length, 2);
  assert.equal(fs.existsSync(path.join(attemptDir, 'relay', 'result.json')), true);
  assert.equal(fs.existsSync(path.join(attemptDir, 'relay-secondary-1', 'result.json')), true);
});

test('paired review uses the saved snapshot and waits for the other relay after an early primary failure', () => {
  const binDir = path.join(SCRATCH, 'paired-failure-clis');
  for (const name of ['codex', 'claude']) installPairedCli(binDir, name, readFix('plan-review-round1.json'));
  const source = path.join(SCRATCH, 'saved-snapshot.md');
  fs.writeFileSync(source, PLAN_BODY);
  const runId = newPlanRun({ sourcePath: source, origin: 'file' });
  plan.startRound(HOME, runId, fs.readFileSync(source, 'utf8'));
  plan.startAttempt(HOME, runId, [REVIEWER, SECOND_REVIEWER]);
  fs.writeFileSync(source, PLAN_REVISED);
  const worker = cli('plan', ['_worker', '--run', runId, '--round', '1', '--attempt', '1'],
    { env: { PATH: `${binDir}:/usr/bin:/bin`, DEBATE_CODEX_ISOLATE: '0', FIRST_RELAY: 'codex', FAIL_RELAY: 'codex' } });
  assert.equal(worker.status, 0, worker.stdout + worker.stderr);
  const result = cli('plan', ['wait', '--run', runId, '--max-wait', '1s']);
  assert.equal(result.json?.runStatus, 'review_failed', result.stdout + result.stderr);
  assert.deepEqual(cli('plan', ['wait', '--run', runId, '--compact']).json, result.json);
  assert.equal(result.json.retryAvailable, true);
  assert.equal(result.json.reviewerFailures[0].stage, 'primary');
  assert.equal(result.json.failureDetails.failureClass, 'service_error', 'a silent nonzero exit is not a timeout');
  const round = common.loadRun(HOME, result.json.runId).rounds[0];
  assert.deepEqual(round.attempts[0].agents.map(a => [a.stage, a.status]), [['primary', 'failed'], ['secondary-1', 'completed']]);
  assert.equal(round.review, null);
  assert.equal(fs.readFileSync(path.join(result.json.artifacts.attemptDir, 'finished-order'), 'utf8'), 'codex\nclaude\n');
  for (const name of ['brief.md', 'brief-secondary-1.md']) {
    const brief = fs.readFileSync(path.join(result.json.artifacts.attemptDir, name), 'utf8');
    assert.ok(brief.includes(PLAN_BODY.trimEnd()));
    assert.ok(!brief.includes(PLAN_REVISED.trimEnd()));
  }
  fs.writeFileSync(path.join(common.runDir(HOME, runId), round.planPath), PLAN_REVISED);
  const retry = cli('plan', ['review', '--run', runId, '--retry'], { env: { PATH: `${binDir}:/usr/bin:/bin`, DEBATE_CODEX_ISOLATE: '0' } }).json;
  assert.match(retry.error, /stored plan snapshot changed/);
  assert.deepEqual(fs.readdirSync(retry.artifacts.attemptDir), [], 'neither reviewer launched');
});

test('bundled read-only reviewers distinguish in-worktree review artifacts from source edits', () => {
  const repo = makeRepo(), bin = path.join(SCRATCH, 'tripwire-cli'), xdg = path.join(bin, 'config');
  fs.mkdirSync(path.join(xdg, 'cross-debate'), { recursive: true });
  fs.writeFileSync(path.join(xdg, 'cross-debate', 'config.json'), JSON.stringify({ version: 'cross-debate.config.v1', lanes: {
    'plan-main': { cli: 'claude', model: 'primary' }, 'plan-debate': { cli: 'codex', model: 'secondary' },
  } }));
  const finalMessage = JSON.stringify(readFix('plan-review-round1.json'));
  const claudeScript = `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
if (process.argv.includes('--version')) { console.log('2.1.0'); process.exit(0); }
const runs = path.join(process.env.DEBATE_HOME, 'runs'), id = fs.readdirSync(runs)[0];
const attempt = path.join(runs, id, 'round-1', 'attempt-1'), ready = path.join(process.env.XDG_CONFIG_HOME, id);
function waitFor(file) {
  const end = Date.now() + 10000;
  while (!fs.existsSync(file) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  if (!fs.existsSync(file)) process.exit(2);
}
fs.writeFileSync(ready, '');
waitFor(ready + '.done');
if (process.env.EDIT) {
  const target = path.resolve(attempt, process.env.EDIT);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'unexpected');
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-tw', result: ${JSON.stringify(finalMessage)} }));
`;
  const codexScript = `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
const runs = path.join(process.env.DEBATE_HOME, 'runs'), id = fs.readdirSync(runs)[0];
const ready = path.join(process.env.XDG_CONFIG_HOME, id);
function waitFor(file) {
  const end = Date.now() + 10000;
  while (!fs.existsSync(file) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  if (!fs.existsSync(file)) process.exit(2);
}
waitFor(ready);
fs.writeFileSync(args[args.indexOf('-o') + 1], ${JSON.stringify(finalMessage)});
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-tw' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 10 } }));
fs.writeFileSync(ready + '.done', '');
`;
  fs.writeFileSync(path.join(bin, 'claude'), claudeScript, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), codexScript, { mode: 0o755 });
  for (const [name, edit] of [['visible', ''], ['source', path.join(repo, 'app.py')], ['sibling', 'relay-secondary-1/unexpected.txt']]) {
    const home = path.join(repo, name);
    const options = { input: PLAN_BODY, env: { DEBATE_HOME: home, XDG_CONFIG_HOME: xdg, PATH: `${bin}:/usr/bin:/bin`, DEBATE_CODEX_ISOLATE: '0', EDIT: edit } };
    const started = cli('plan', ['review', '--new', '--plan', '-', '--seat', 'claude', '--session', name, '--cwd', repo, '--detach'], options);
    assert.equal(started.json?.status, 'running', started.stdout + started.stderr);
    const result = cli('plan', ['wait', '--run', started.json.runId, '--max-wait', '15s'], options);
    assert.equal(result.json?.status, edit ? 'failed' : 'completed', result.stdout + result.stderr);
    if (edit) assert.equal(result.json.failureDetails.failureClass, 'read_only_violation');
    const { attemptDir } = result.json.artifacts;
    for (const dir of ['relay', 'relay-secondary-1']) {
      const artifact = common.readJson(path.join(attemptDir, dir, 'result.json'));
      assert.equal(path.dirname(artifact.eventsPath), path.join(attemptDir, dir));
      assert.ok(fs.existsSync(artifact.eventsPath));
    }
  }
});

test('a failed secondary plan reviewer fails the paired attempt and remains retryable', () => {
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, [REVIEWER, SECOND_REVIEWER]);
  const run = common.loadRun(HOME, runId);
  const attempt = run.rounds[0].attempts[0];
  const attemptDir = path.join(common.runDir(HOME, runId), attempt.dir);
  const primaryRelay = path.join(attemptDir, 'relay');
  const secondaryRelay = path.join(attemptDir, 'relay-secondary-1');
  writeRelayResult(primaryRelay, { doc: readFix('plan-review-round1.json'), readOnlyViolation: false });
  writeRelayResult(secondaryRelay, { status: 'failed', extra: { error: 'OpenCode reviewer unavailable' } });
  const failed = plan.ingestPlanReview(HOME, runId, 1, 1, [
    { role: 'primary', reviewer: REVIEWER, relayDir: primaryRelay, exitCode: 0 },
    { role: 'secondary-1', reviewer: SECOND_REVIEWER, relayDir: secondaryRelay, exitCode: 1 },
  ]);
  assert.equal(failed.status, 'review_failed');
  assert.equal(failed.rounds[0].review, null);
  assert.equal(failed.rounds[0].attempts[0].agents.length, 2);
  assert.equal(failed.rounds[0].attempts[0].failureDetails.stage, 'secondary-1');
  assert.equal(plan.reviewDoc(failed).retryAvailable, true);
});

test('two failed relays retain both diagnoses and honor rate limit and read-only recovery rules', () => {
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, [REVIEWER, SECOND_REVIEWER]);
  const { relayDir } = attemptRelayDir(runId);
  writeRelayResult(relayDir, { readOnlyViolation: true });
  writeRelayResult(relayDir + '-secondary-1', { status: 'failed', extra: { error: 'Rate limit reached' } });
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, [{ relayDir }, { relayDir: relayDir + '-secondary-1' }]);
  const doc = plan.reviewDoc(run);
  assert.deepEqual(doc.reviewerFailures.map(f => [f.stage, f.failureClass]), [['primary', 'read_only_violation'], ['secondary-1', 'rate_limited']]);
  assert.equal(doc.retryAvailable, false);
  assert.equal(doc.needsUserDecision, true);
  assert.throws(() => recovery.validateResume(run, { seat: SEAT, session: SESSION, reason: 'user authorized: retry' }, HOME), /remediate/);
});

for (const [label, report, diagnosis] of [
  ['invalid JSON review', { doc: { summary: 'Add tests for the quota reset.' } }, 'bad_output'],
  ['non-JSON review', { extra: { finalMessage: 'Test the quota reset.' } }, 'bad_output'],
  ['watchdog timeout', { status: 'timeout', extra: { finalMessage: 'Test the quota reset.' } }, 'timeout'],
  ['changed report', { doc: readFix('plan-review-round1.json') }, 'read_only_violation'],
]) {
  test(`${label} cannot spend the retry for a failed peer`, () => {
    const runId = newPlanRun();
    plan.startRound(HOME, runId, PLAN_BODY);
    plan.startAttempt(HOME, runId, [REVIEWER, SECOND_REVIEWER]);
    const { relayDir } = attemptRelayDir(runId);
    writeRelayResult(relayDir, { status: 'failed', extra: { error: 'Service unavailable' } });
    const other = { relayDir: writeRelayResult(relayDir + '-secondary-1', report), exitCode: report.status === 'timeout' ? 1 : 0 };
    if (label === 'changed report') {
      other.resultAtExit = fs.readFileSync(path.join(other.relayDir, 'result.json'), 'utf8');
      writeRelayResult(other.relayDir, { doc: { ...report.doc, summary: 'Replacement' } });
    }
    const view = plan.reviewDoc(plan.ingestPlanReview(HOME, runId, 1, 1, [{ relayDir }, other]));
    assert.equal(view.retryAvailable, true);
    assert.deepEqual(view.reviewerFailures.map(f => f.failureClass), ['service_error', diagnosis]);
    if (label === 'changed report') {
      assert.equal(view.failureDetails.stage, 'secondary-1');
      assert.match(view.warnings.join(' '), /remediate/i);
      assert.equal(fs.readFileSync(path.join(other.relayDir, 'result-at-exit.json'), 'utf8'), other.resultAtExit);
    } else assert.match(view.reviewerFailures[1].finalMessage, /quota reset/);
  });
}

test('broken relay artifacts preserve the reported violation and both reviewer durations', () => {
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, [REVIEWER, SECOND_REVIEWER]);
  const { relayDir } = attemptRelayDir(runId);
  writeRelayResult(relayDir, { readOnlyViolation: true, extra: { eventsPath: relayDir } });
  const secondary = writeRelayResult(relayDir + '-secondary-1', {});
  fs.writeFileSync(path.join(secondary, 'result.json'), '{');
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, [{ relayDir }, { relayDir: secondary, seconds: 3 }]);
  const at = run.rounds[0].attempts[0];
  assert.deepEqual(at.agents.map(a => [a.seconds, a.failureDetails.failureClass]), [[240, 'read_only_violation'], [3, 'internal']]);
  assert.equal(at.coverage, 'violation');
  assert.equal(at.seconds, 243);
});

test('fence-aware markers: examples inside backtick/tilde fences are ignored, duplicates and malformed blocks rejected, content after the block preserved', () => {
  const text = fs.readFileSync(path.join(FIX, 'plan-with-fences.md'), 'utf8');
  const none = common.splitPlan(text);
  assert.equal(none.error, null);
  assert.equal(none.block, null);
  const block = '<!-- debate-plan:begin run=11111111-1111-4111-8111-111111111111 sha=abcdefabcdef -->\ngenerated\n<!-- debate-plan:end -->';
  const withBlock = `${text}\n${block}\n\nStep 3: appended after the generated block.\n`;
  const one = common.splitPlan(withBlock);
  assert.equal(one.error, null);
  assert.equal(one.block.runId, '11111111-1111-4111-8111-111111111111');
  assert.match(one.body, /Step 3: appended after the generated block/);
  assert.doesNotMatch(one.body, /^generated$/m);
  assert.match(common.splitPlan(`${withBlock}\n${block}\n`).error, /duplicate/);
  assert.match(common.splitPlan(`${text}\n<!-- debate-plan:begin run=11111111-1111-4111-8111-111111111111 sha=abcdefabcdef -->\n`).error, /malformed/);
  assert.match(common.splitPlan(`${text}\n<!-- debate-plan:end -->\n`).error, /malformed/);
  const replaced = common.renderWithBlock(withBlock, one.block, '<!-- debate-plan:begin run=11111111-1111-4111-8111-111111111111 sha=abcdefabcdef -->\nnew\n<!-- debate-plan:end -->\n');
  assert.match(replaced, /\nnew\n/);
  assert.match(replaced, /Step 3: appended/);
  assert.doesNotMatch(replaced, /\ngenerated\n/);
});

test('canonicalization ignores CRLF, trailing whitespace and trailing blank lines', () => {
  const a = common.splitPlan('# A\nline  \n\n\n');
  const b = common.splitPlan('# A\r\nline\r\n');
  assert.equal(a.digest, b.digest);
  assert.notEqual(a.digest, common.splitPlan('# A\nline changed\n').digest);
});

test('reviewer output validation: schema, ids, confidence, and contest coverage', () => {
  const ok = common.validatePlanReview(readFix('plan-review-round1.json'), { round: 1 });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.doc.findings.map(f => f.id), ['F1', 'F2']);
  assert.match(ok.warnings[0], /dropped F3/);
  const dup = common.validatePlanReview(readFix('plan-review-round2-contest.json'), { round: 2, usedFindingIds: new Set(['F4']), priorContestIds: ['F2'] });
  assert.equal(dup.ok, false);
  assert.match(dup.errors.join(), /reuses id F4/);
  const missing = common.validatePlanReview(readFix('plan-review-round2.json'), { round: 2, priorContestIds: ['F1', 'F2'] });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join(), /F1 was neither accepted nor contested/);
  // a stance on a confirmed (non-contestable) verdict is noise, not a bad review: dropped with a warning
  const extra = common.validatePlanReview(readFix('plan-review-round2.json'), { round: 2, usedFindingIds: new Set(['F1', 'F2']), priorContestIds: [] });
  assert.equal(extra.ok, true);
  assert.deepEqual(extra.doc.contests, []);
  assert.match(extra.warnings.join(), /contests\[0\] ignored: F2/);
  const badSchema = common.validatePlanReview({ ...readFix('plan-review-round1.json'), schema: 'x', plan_rating: 11 }, { round: 1 });
  assert.equal(badSchema.ok, false);
  assert.match(badSchema.errors.join(), /schema/);
  assert.match(badSchema.errors.join(), /plan_rating/);
});

test('verdict validation requires complete coverage and known ids', () => {
  const doc = readFix('verdict-round1.json');
  assert.equal(common.validateVerdictDoc(doc, { findingIds: ['F1', 'F2'], assumptionIds: new Set(['A1']) }).ok, true);
  const partial = common.validateVerdictDoc({ ...doc, verdicts: doc.verdicts.slice(0, 1) }, { findingIds: ['F1', 'F2'], assumptionIds: new Set(['A1']) });
  assert.match(partial.errors.join(), /F2 has no verdict/);
  const unknown = common.validateVerdictDoc(doc, { findingIds: ['F1', 'F2', 'F9'], contestedIds: ['F0'], assumptionIds: new Set() });
  assert.match(unknown.errors.join(), /F9 has no verdict/);
  assert.match(unknown.errors.join(), /contest on F0 has no ruling/);
  assert.match(unknown.errors.join(), /unknown assumption A1/);
});

// ---------- plan workflow ----------

test('plan workflow: review, verdict with change, second round with contests, rating stop, finish, cheap re-stamp, changed content rejected', () => {
  const planFile = path.join(SCRATCH, 'plan-a.md');
  fs.writeFileSync(planFile, PLAN_BODY);
  const runId = newPlanRun({ sourcePath: planFile, origin: 'file' });
  common.updateSession(HOME, SEAT, SESSION, (s) => { s.generation = 3; s.planRuns.push(runId); return s; });
  let run = runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  assert.equal(run.status, 'awaiting_verdict');
  assert.deepEqual(run.rounds[0].review.findings.map(f => f.id), ['F1', 'F2']);
  assert.equal(run.rounds[0].attempts[0].usage.input, 1000);
  assert.equal(run.rounds[0].attempts[0].coverage, 'sandbox');
  assert.equal(run.rounds[0].attempts[0].warnings.some(w => /coverage unreported/.test(w)), false);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER), /is awaiting_verdict/);
  run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  assert.equal(run.rounds[0].ratingValid, false);
  assert.equal(run.rounds[0].next, 'continue');
  assert.equal(run.status, 'continue');
  assert.throws(() => plan.finishPlan(HOME, runId, { body: PLAN_REVISED }), /is continue/);
  assert.throws(() => plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json')), /is continue/);
  run = runReviewRound(runId, PLAN_REVISED, readFix('plan-review-round2.json'));
  assert.equal(run.status, 'awaiting_verdict');
  assert.equal(run.rounds[1].review.contests[0].stance, 'accept');
  const compact = cli('plan', ['wait', '--run', runId, '--compact']).json;
  assert.deepEqual(compact.contests, run.rounds[1].review.contests);
  assert.deepEqual(compact.reviews[0].contests, run.rounds[1].review.reviews[0].contests);
  run = plan.applyVerdict(HOME, runId, 2, PLAN_REVISED, readFix('verdict-round2.json'));
  assert.equal(run.rounds[1].ratingValid, true);
  assert.equal(run.stopReason, 'rating');
  assert.equal(run.status, 'stopped');
  fs.writeFileSync(planFile, PLAN_REVISED);
  const finished = plan.finishPlan(HOME, runId);
  assert.equal(finished.outcome, 'completed');
  assert.equal(finished.unratedChanges, false);
  assert.equal(finished.receipt.generation, 3);
  const written = fs.readFileSync(planFile, 'utf8');
  assert.match(written, new RegExp(`<!-- debate-plan:begin run=${runId} sha=${finished.receipt.shortSha} -->`));
  assert.match(written, /<!-- debate-plan:end -->\s*$/);
  assert.match(written, /Applied F1: Added CRLF normalization/);
  assert.match(written, /Missed finding: Missing --help exit code/);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 3, planText: written }).ok, true);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: written }).ok, false);
  // cheap re-stamp after a new prompt generation: no reviewer call, firstFinishedAt retained
  common.updateSession(HOME, SEAT, SESSION, (s) => { s.generation = 4; return s; });
  const first = common.loadRun(HOME, runId).plan.firstFinishedAt;
  const restamp = plan.finishPlan(HOME, runId);
  assert.equal(restamp.restamp, true);
  assert.equal(restamp.receipt.generation, 4);
  assert.equal(restamp.receipt.firstFinishedAt, first);
  assert.equal(common.loadRun(HOME, runId).rounds.length, 2);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: fs.readFileSync(planFile, 'utf8') }).ok, true);
  // expired receipt
  assert.match(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: fs.readFileSync(planFile, 'utf8'), now: Date.now() + 25 * 3600 * 1000 }).reason, /24 hours/);
  // changed content after finish is rejected
  fs.writeFileSync(planFile, fs.readFileSync(planFile, 'utf8').replace('Step 1: load files.', 'Step 1: load ALL files.'));
  assert.throws(() => plan.finishPlan(HOME, runId), /changed after finish/);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: fs.readFileSync(planFile, 'utf8') }).ok, false);
  const stats = common.readStats(HOME).find(r => r.recordType === 'run' && r.runId === runId);
  assert.equal(stats.claims.confirmed, 1);
  assert.equal(stats.claims.discarded, 1);
  assert.equal(stats.claims.missed, 1);
  assert.equal(stats.assumptions.settledFromRepo, 1);
  assert.deepEqual(stats.ratings.plan.map(p => p.valid), [false, true]);
  const carried = fs.readFileSync(planFile, 'utf8');
  const nextId = newPlanRun({ sourcePath: planFile, origin: 'file' });
  runReviewRound(nextId, carried, readFix('plan-review-round1.json'));
  plan.applyVerdict(HOME, nextId, 1, carried, readFix('verdict-round1-nochange.json'));
  const replaced = plan.finishPlan(HOME, nextId, { body: carried, sourcePath: planFile });
  assert.equal(common.splitPlan(replaced.finishedBody).block.runId, nextId);
  assert.equal((replaced.finishedBody.match(/<!-- debate-plan:begin/g) || []).length, 1);
  assert.equal(plan.checkReceipt(common.loadRun(HOME, nextId), { seat: SEAT, sessionId: SESSION, generation: 4, planText: replaced.finishedBody }).ok, true);
});

test('stop conditions: no changes stops, changed rating is invalid, round three stops even when changed, contests need rulings', () => {
  let runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  let run = plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
  assert.equal(run.stopReason, 'no_changes');
  assert.equal(run.rounds[0].ratingValid, true);
  // acceptance threshold: an unchanged plan rated 8 stops on rating; 7 stops only because nothing changed
  assert.equal(plan.ACCEPT_RATING, 8);
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, { ...readFix('plan-review-round1.json'), plan_rating: 8 });
  assert.equal(plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json')).stopReason, 'rating');
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, { ...readFix('plan-review-round1.json'), plan_rating: 7 });
  assert.equal(plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json')).stopReason, 'no_changes');
  // a declared change over unchanged text is a contradiction: rejected, the run stays awaiting_verdict
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, { ...readFix('plan-review-round1.json'), plan_rating: 9 });
  assert.throws(() => plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1.json')), /plan text is unchanged/);
  const nochange = readFix('verdict-round1-nochange.json');
  // the real-session shape: a discard whose change field reads "None; ..." still declares a change
  assert.throws(() => plan.applyVerdict(HOME, runId, 1, PLAN_BODY, { ...nochange, verdicts: nochange.verdicts.map((v, i) => i === 0 ? { ...v, change: 'None; the loader already normalizes CRLF' } : v) }), /plan text is unchanged/);
  assert.throws(() => plan.applyVerdict(HOME, runId, 1, PLAN_BODY, { ...nochange, assumptions: [{ id: 'A1', resolution: 'kept_default', changed_plan: true }] }), /plan text is unchanged/);
  assert.equal(common.loadRun(HOME, runId).status, 'awaiting_verdict');
  // rating 9 with an applied change invalidates the rating and continues
  run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  assert.equal(run.rounds[0].ratingValid, false);
  assert.equal(run.status, 'continue');
  // contest round: ruling required, reverse counted; then round three stops regardless
  run = runReviewRound(runId, PLAN_REVISED, readFix('plan-review-round2-contest.json'));
  assert.throws(() => plan.applyVerdict(HOME, runId, 2, PLAN_REVISED, readFix('verdict-round2.json')), /invalid verdict/);
  run = plan.applyVerdict(HOME, runId, 2, `${PLAN_REVISED}\nround two: raised the log level\n`, readFix('verdict-round2-contest.json'));
  assert.equal(run.status, 'continue');
  run = runReviewRound(runId, `${PLAN_REVISED}\nround three text\n`, { ...readFix('plan-review-round2.json'), round: 3, contests: [{ id: 'F4', stance: 'accept', reason: 'fixed', evidence: 'x:1' }] });
  run = plan.applyVerdict(HOME, runId, 3, `${PLAN_REVISED}\nround three text, amended\n`, readFix('verdict-round2.json'));
  assert.equal(run.stopReason, 'round_limit');
  assert.equal(run.rounds[2].ratingValid, false);
  assert.throws(() => plan.startRound(HOME, runId, PLAN_BODY), /is stopped/);
  const finished = plan.finishPlan(HOME, runId, { body: `${PLAN_REVISED}\nround three text, amended, and more\n` });
  assert.equal(finished.unratedChanges, true);
  assert.match(finished.reviewSection, /Changes after the last review: yes/);
  assert.doesNotMatch(finished.reviewSection, /Next:|Review rating/);
  const row = common.readStats(HOME).find(r => r.recordType === 'run' && r.runId === runId);
  assert.equal(row.claims.contested, 1);
  assert.equal(row.claims.reversed, 1);
});

test('agreed stop, plan: acceptable rating, no blocking finding and an explicit no_further_review flag stop after applied changes; negatives continue; round three still reports round_limit', () => {
  const round1 = readFix('plan-review-round1.json');
  const review = { ...round1, plan_rating: 8, findings: round1.findings.map(f => ({ ...f, severity: 'non-blocking' })) };
  const verdict = { ...readFix('verdict-round1.json'), missed: [], no_further_review: true };
  assert.equal(plan.stopDecision({ round: 1, rating: 8, ratingValid: false, changed: true, agreed: true }).stopReason, 'agreed');
  let runId = newPlanRun();
  let run = runReviewRound(runId, PLAN_BODY, review);
  run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, verdict);
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopReason, 'agreed');
  assert.equal(run.rounds[0].agreed, true);
  assert.equal(run.rounds[0].ratingValid, false);
  assert.equal(run.rounds[0].verdict.no_further_review, true);
  const fin = plan.finishPlan(HOME, runId, { body: PLAN_REVISED });
  assert.equal(fin.outcome, 'completed');
  assert.equal(fin.stopReason, 'agreed');
  assert.equal(fin.unratedChanges, true);
  assert.doesNotMatch(fin.reviewSection, /stop reason:/);
  assert.doesNotMatch(fin.reviewSection, /Next:/);
  assert.match(fin.reviewSection, /Changes after the last review: yes/);
  const negatives = [
    ['blocking finding', { ...round1, plan_rating: 8 }, verdict],
    ['flag absent', review, { ...verdict, no_further_review: undefined }],
    ['missed carries a change', review, { ...verdict, missed: readFix('verdict-round1.json').missed }],
    ['rating 7', { ...review, plan_rating: 7 }, verdict],
  ];
  for (const [label, rv, vd] of negatives) {
    runId = newPlanRun();
    runReviewRound(runId, PLAN_BODY, rv);
    run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, vd);
    assert.equal(run.status, 'continue', label);
    assert.equal(run.rounds[0].agreed, false, label);
  }
  // unchanged text with the flag stops on rating, not agreed (run 623eb867 once its bogus change field is dropped)
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, { ...review, plan_rating: 9 });
  assert.equal(plan.applyVerdict(HOME, runId, 1, PLAN_BODY, { ...readFix('verdict-round1-nochange.json'), no_further_review: true }).stopReason, 'rating');
  // round three reports round_limit even when both sides agree
  runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, round1);
  plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  runReviewRound(runId, PLAN_REVISED, readFix('plan-review-round2.json'));
  run = plan.applyVerdict(HOME, runId, 2, `${PLAN_REVISED}\nmore\n`, readFix('verdict-round2.json'));
  assert.equal(run.status, 'continue');
  runReviewRound(runId, `${PLAN_REVISED}\nmore\n`, { ...readFix('plan-review-round2.json'), round: 3, contests: [] });
  run = plan.applyVerdict(HOME, runId, 3, `${PLAN_REVISED}\nmore, and more\n`, { ...readFix('verdict-round2.json'), no_further_review: true });
  assert.equal(run.stopReason, 'round_limit');
  assert.equal(run.rounds[2].agreed, true);
  assert.match(common.validateVerdictDoc({ ...readFix('verdict-round2.json'), no_further_review: 'yes' }, { findingIds: [] }).errors.join(), /no_further_review must be a boolean/);
});

test('reviewer failure, single retry, stale attempt rejection, worker conflict, dead worker, failed-review warning receipt', () => {
  for (const status of ['new', 'preflight_failed']) {
    const id = newPlanRun();
    common.updateRun(HOME, id, r => { r.status = status; return r; });
    assert.throws(() => plan.finishPlan(HOME, id, { body: PLAN_BODY }), /finish requires a stopped review/);
    assert.equal(common.loadRun(HOME, id).plan.receipt, null);
  }
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, REVIEWER);
  let loc = attemptRelayDir(runId);
  // running attempt blocks a second one
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER), /still running/);
  writeRelayResult(loc.relayDir, { status: 'failed', extra: { error: 'boom' } });
  let run = plan.ingestPlanReview(HOME, runId, 1, 1, loc.relayDir, { exitCode: 1 });
  assert.equal(run.status, 'review_failed');
  assert.equal(run.rounds[0].attempts[0].failure, 'relay');
  assert.throws(() => plan.ingestPlanReview(HOME, runId, 1, 1, loc.relayDir), /already failed/);
  plan.startAttempt(HOME, runId, REVIEWER, { retry: true });
  assert.throws(() => plan.ingestPlanReview(HOME, runId, 1, 1, loc.relayDir), /stale update/);
  loc = attemptRelayDir(runId);
  assert.equal(loc.attempt, 2);
  // dead worker becomes failed through wait
  plan.setAttemptPid(HOME, runId, 1, 2, 2147483000);
  run = plan.waitForRun(HOME, runId, 100);
  assert.equal(run.rounds[0].attempts[1].failure, 'worker_died');
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopReason, 'reviewer_failed');
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { retry: true }), /already used its single retry|no failed attempt/);
  assert.throws(() => plan.finishPlan(HOME, runId, { body: PLAN_BODY }), /stop and ask the user/);
  const report = path.join(SCRATCH, 'self-review.md');
  fs.writeFileSync(report, 'Inspected the snapshot; independent review unavailable.');
  const finished = plan.finishPlan(HOME, runId, { body: PLAN_BODY, selfReview: report, reason: 'user authorized: do the review yourself' });
  assert.equal(finished.outcome, 'failed');
  assert.match(finished.reviewSection, /WARNING: this plan did not receive a successful review/);
  const generation = common.loadSession(HOME, SEAT, SESSION) ? common.loadSession(HOME, SEAT, SESSION).generation : 0;
  const check = plan.checkReceipt(common.loadRun(HOME, runId), { seat: SEAT, sessionId: SESSION, generation, planText: finished.finishedBody });
  assert.equal(check.ok, true);
  assert.match(check.warning, /outcome failed/);
  const legacy = common.loadRun(HOME, runId);
  delete legacy.selfReview;
  assert.equal(plan.checkReceipt(legacy, { seat: SEAT, sessionId: SESSION, generation, planText: finished.finishedBody }).ok, false);
  assert.equal(plan.finishPlan(HOME, runId).restamp, true);
});

test('self-review recording is idempotent: a finish that fails after recording is re-run without a duplicate recovery', () => {
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  for (let n = 1; n <= 2; n++) {
    plan.startAttempt(HOME, runId, REVIEWER, { retry: n === 2 });
    const loc = attemptRelayDir(runId);
    writeRelayResult(loc.relayDir, { status: 'failed' });
    plan.ingestPlanReview(HOME, runId, 1, n, loc.relayDir);
  }
  const report = path.join(SCRATCH, 'idempotent-self-review.md');
  fs.writeFileSync(report, 'Inspected the snapshot; independent review unavailable.');
  const opts = { selfReview: report, reason: 'user authorized: review it yourself' };
  assert.throws(() => plan.finishPlan(HOME, runId, { body: PLAN_REVISED, ...opts }), /snapshot differs/);
  assert.equal(common.loadRun(HOME, runId).recoveries.length, 1);
  const fin = plan.finishPlan(HOME, runId, { body: PLAN_BODY, ...opts });
  assert.equal(fin.outcome, 'failed');
  assert.equal(common.loadRun(HOME, runId).recoveries.length, 1);
  assert.match(fin.reviewSection, /Self-review report:/);
});

test('rate-limited reviewer spends the automatic retry immediately: stopped, retry refused, warning names the reset hint, authorized resume allowed', () => {
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, REVIEWER);
  const loc = attemptRelayDir(runId);
  writeRelayResult(loc.relayDir, { status: 'failed', extra: { error: 'claude returned an error result (success)', finalMessage: "You've hit your usage limit. Resets at 3pm (UTC)" } });
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, loc.relayDir);
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopReason, 'reviewer_failed');
  assert.equal(run.retryUsed, true);
  assert.equal(run.rounds[0].attempts.length, 1);
  assert.match(run.warnings.join(' '), /automatic retry skipped: reviewer is rate limited \([^)]*3pm/);
  assert.equal(plan.reviewDoc(run).retryAvailable, false);
  assert.equal(plan.reviewDoc(run).needsUserDecision, true);
  assert.throws(() => plan.startAttempt(HOME, runId, REVIEWER, { retry: true }), /no failed attempt to retry/);
  assert.equal(cli('plan', ['review', '--run', runId, '--retry']).status, 2);
  plan.startAttempt(HOME, runId, REVIEWER, { resume: { seat: SEAT, session: SESSION, reason: 'user authorized: try again after the reset' } });
  assert.equal(common.loadRun(HOME, runId).rounds[0].attempts.length, 2);
  // the code side shares the policy
  const repo = makeRepo();
  const b = cli('code', ['begin', '--seat', 'codex', '--session', 'rate-code', '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'c.txt'), 'c\n');
  commitAll(repo, 'feat: c');
  startCodeRoundAndAttempt(b.runId);
  const at = common.loadRun(HOME, b.runId).rounds[0].attempts[0];
  const dir = path.join(common.runDir(HOME, b.runId), at.dir, 'backend');
  writeRelayResult(path.join(dir, 'debate'), { status: 'failed', extra: { error: 'claude returned an error result (success)', finalMessage: 'Rate limit exceeded; resets tomorrow' } });
  const failed = code.ingestCodeReview(HOME, b.runId, 1, 1, dir, { exitCode: 0 });
  assert.equal(failed.status, 'stopped');
  assert.equal(failed.retryUsed, true);
  assert.match(failed.warnings.join(' '), /rate limited \([^)]*tomorrow/);
  assert.throws(() => code.startCodeAttempt(HOME, b.runId, { retry: true }), /retry|no failed attempt/);
});

test('tripwire coverage: violations reject, Codex uses sandbox, other missing reports warn; bad JSON and nonzero exits fail', () => {
  const cases = [[true, 'failed', /read-only violation/], [false, 'completed', null], [null, 'completed', null], [undefined, 'completed', null]];
  for (const [violation, expected, note] of cases) {
    const runId = newPlanRun();
    const run = runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'), { readOnlyViolation: violation });
    const attempt = run.rounds[0].attempts[0];
    assert.equal(attempt.status, expected, String(violation));
    if (note) assert.match([attempt.error, ...attempt.warnings].join(' '), note);
    if (violation == null) {
      assert.equal(attempt.coverage, 'sandbox');
      assert.equal(attempt.warnings.some(w => /coverage/.test(w)), false);
      for (const implementer of ['claude', 'opencode']) {
        const other = newPlanRun();
        plan.startRound(HOME, other, PLAN_BODY);
        plan.startAttempt(HOME, other, { ...REVIEWER, implementer });
        const loc = attemptRelayDir(other);
        writeRelayResult(loc.relayDir, { doc: readFix('plan-review-round1.json'), readOnlyViolation: violation });
        const at = plan.ingestPlanReview(HOME, other, 1, 1, loc.relayDir, { exitCode: 0 }).rounds[0].attempts[0];
        assert.equal(at.status, 'completed');
        assert.match(at.warnings.join(' '), violation === null ? /incomplete/ : /unreported/);
      }
    }
  }
  const runId = newPlanRun();
  plan.startRound(HOME, runId, PLAN_BODY);
  plan.startAttempt(HOME, runId, REVIEWER);
  const { relayDir } = attemptRelayDir(runId);
  fs.mkdirSync(relayDir, { recursive: true });
  fs.writeFileSync(path.join(relayDir, 'result.json'), JSON.stringify({ status: 'completed', finalMessage: 'no json here' }));
  const run = plan.ingestPlanReview(HOME, runId, 1, 1, relayDir, { exitCode: 0 });
  assert.equal(run.rounds[0].attempts[0].failure, 'bad_output');
  assert.equal(run.rounds[0].attempts[0].failureDetails.finalMessage, 'no json here');
  const nonzero = newPlanRun();
  plan.startRound(HOME, nonzero, PLAN_BODY);
  plan.startAttempt(HOME, nonzero, REVIEWER);
  const loc = attemptRelayDir(nonzero);
  writeRelayResult(loc.relayDir, { doc: readFix('plan-review-round1.json') });
  const failed = plan.ingestPlanReview(HOME, nonzero, 1, 1, loc.relayDir, { exitCode: 7 });
  assert.equal(failed.status, 'review_failed');
  assert.equal(failed.rounds[0].review, null);
  assert.match(failed.rounds[0].attempts[0].error, /exited 7/);
});

test('CLI: detached review persists stdin input before the worker starts, wait observes the unavailable relay, retry is allowed once', () => {
  const started = cli('plan', ['review', '--new', '--seat', 'claude', '--session', 'sess-cli-1', '--cwd', SCRATCH, '--plan', '-', '--detach', '--timeout', '1m'], { input: PLAN_BODY });
  assert.equal(started.status, 0, started.stderr);
  assert.equal(started.json.status, 'running', JSON.stringify(started.json));
  const runId = started.json.runId;
  assert.equal(fs.readFileSync(path.join(HOME, 'runs', runId, 'plan-input.md'), 'utf8'), PLAN_BODY);
  assert.equal(fs.readFileSync(path.join(HOME, 'runs', runId, 'round-1', 'plan.md'), 'utf8'), PLAN_BODY);
  let waited;
  for (let i = 0; i < 20; i++) { waited = cli('plan', ['wait', '--run', runId, '--max-wait', '3s']); if (waited.json.status !== 'running') break; }
  assert.equal(waited.json.status, 'failed', JSON.stringify(waited.json));
  assert.match(waited.json.error, /unavailable|relay/);
  assert.equal(waited.json.retryAvailable, true);
  const conflict = cli('plan', ['review', '--run', runId, '--plan', '-'], { input: PLAN_BODY });
  assert.equal(conflict.status, 2);
  const retry = cli('plan', ['review', '--run', runId, '--retry']);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(retry.json.attempt, 2);
  assert.equal(retry.json.status, 'failed');
  assert.equal(retry.json.runStatus, 'stopped');
  const again = cli('plan', ['review', '--run', runId, '--retry']);
  const unauthorized = cli('plan', ['resume', '--run', runId, '--seat', 'claude', '--session', 'sess-cli-1']);
  assert.equal(unauthorized.status, 2);
  const resumed = cli('plan', ['resume', '--run', runId, '--seat', 'claude', '--session', 'sess-cli-1', '--reason', 'user authorized: retry the original reviewer']);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(resumed.json.attempt, 3);
  assert.equal(resumed.json.needsUserDecision, true);
  assert.equal(resumed.json.retryAvailable, false);
  assert.equal(resumed.json.failureDetails.failureClass, 'cli_unavailable');
  assert.equal(again.status, 2);
  const stats = cli('plan', ['stats', '--kind', 'plan']);
  assert.equal(stats.status, 0);
  assert.equal(typeof stats.json.summary.runs, 'number');
});

test('CLI: a new plan run records the HEAD of the checkout it reviews, or null outside Git', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  const outside = fs.mkdtempSync(path.join(SCRATCH, 'not-git-'));
  for (const [cwd, head] of [[repo, gitc(repo, 'rev-parse', 'HEAD')], [outside, null]]) {
    const started = cli('plan', ['review', '--new', '--seat', 'claude', '--session', `repo-head-${head ? 'git' : 'none'}`, '--cwd', cwd, '--plan', '-', '--detach', '--timeout', '1m'], { input: PLAN_BODY });
    assert.equal(started.status, 0, started.stderr);
    assert.equal(common.readJson(path.join(HOME, 'runs', started.json.runId, 'run.json')).repoHead, head);
    let status = 'running';
    for (let i = 0; i < 20 && status === 'running'; i++) status = cli('plan', ['wait', '--run', started.json.runId, '--max-wait', '3s']).json?.status;
  }
});

test('CLI: a plan records the commit its Round 1 attempt reads, after a failed preflight and after a retry', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  const noLanes = fs.mkdtempSync(path.join(SCRATCH, 'no-lanes-'));
  const failed = cli('plan', ['review', '--new', '--seat', 'claude', '--session', 'repo-head-preflight', '--cwd', repo, '--plan', '-', '--detach', '--timeout', '1m'], { input: PLAN_BODY, env: { XDG_CONFIG_HOME: noLanes } });
  assert.equal(failed.json?.status, 'preflight_failed', failed.stdout + failed.stderr);
  const runId = failed.json.runId;
  assert.equal(common.readJson(path.join(HOME, 'runs', runId, 'run.json')).repoHead, null);
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / max(len(items), 1)\n');
  gitc(repo, 'commit', '-q', '-am', 'fix: guard empty input');
  const started = cli('plan', ['review', '--run', runId, '--plan', '-', '--detach'], { input: PLAN_BODY });
  assert.equal(started.status, 0, started.stderr);
  assert.equal(common.readJson(path.join(HOME, 'runs', runId, 'run.json')).repoHead, gitc(repo, 'rev-parse', 'HEAD'));
  let status = 'running';
  for (let i = 0; i < 20 && status === 'running'; i++) status = cli('plan', ['wait', '--run', runId, '--max-wait', '3s']).json?.status;
  assert.equal(status, 'failed', 'the test relay is unavailable, so the first attempt fails');
  // The retry reads a newer commit; the accepted review's attempt decides repoHead.
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items) if items else 0\n');
  gitc(repo, 'commit', '-q', '-am', 'fix: return zero for empty input');
  const retried = cli('plan', ['review', '--run', runId, '--retry']);
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(common.readJson(path.join(HOME, 'runs', runId, 'run.json')).repoHead, gitc(repo, 'rev-parse', 'HEAD'));
});

test('CLI: retrying a plan attempt after its checkout was removed does not leave a running attempt without a worker', () => {
  const repo = makeRepo(undefined, { enrolled: false });
  const head = gitc(repo, 'rev-parse', 'HEAD');
  const started = cli('plan', ['review', '--new', '--seat', 'claude', '--session', 'repo-head-removed', '--cwd', repo, '--plan', '-', '--detach', '--timeout', '1m'], { input: PLAN_BODY });
  assert.equal(started.status, 0, started.stderr);
  const runId = started.json.runId;
  let status = 'running';
  for (let i = 0; i < 20 && status === 'running'; i++) status = cli('plan', ['wait', '--run', runId, '--max-wait', '3s']).json?.status;
  assert.equal(status, 'failed');
  fs.rmSync(repo, { recursive: true, force: true });
  const retried = cli('plan', ['review', '--run', runId, '--retry']);
  const run = common.readJson(path.join(HOME, 'runs', runId, 'run.json'));
  assert.notEqual(run.status, 'running', retried.stdout + retried.stderr);
  assert.equal(run.repoHead, head, 'an unreadable checkout keeps the commit the earlier attempt read');
});

test('CLI: usage errors exit 2 with JSON; unknown run rejected; path traversal rejected', () => {
  assert.equal(cli('plan', ['review', '--new']).status, 2);
  assert.equal(cli('plan', ['wait', '--run', '../../etc']).status, 2);
  assert.equal(cli('code', ['finish', '--run', '11111111-1111-4111-8111-111111111111']).status, 2);
  const bad = cli('code', ['begin', '--seat', 'elsewhere', '--session', 's', '--cwd', SCRATCH]);
  assert.equal(bad.status, 2);
  assert.equal(bad.json.error.code, 'usage');
});

test('an agent without its own seat reviews plans and code as `other`, with a session ID it makes up', () => {
  const repo = makeRepo();
  assert.match(JSON.stringify(cli('code', ['begin', '--seat', 'other', '--cwd', repo]).json), /--session is required/);
  const begun = cli('code', ['begin', '--seat', 'other', '--session', 'my-task-1', '--cwd', repo]).json;
  assert.equal(begun.status, 'awaiting_commit', JSON.stringify(begun));
  assert.equal(plan.planPreflight('other', repo).ok, true);
});

// ---------- hooks: plan side ----------

test('hooks bypass: child, subagent, DEBATE=off, off file, invalid session', () => {
  const repo = makeRepo();
  const p = hookPayload('sess-h0', repo);
  assert.equal(hook('claude', 'Stop', p, { env: { DEBATE_CHILD: '1' } }).note, 'child session');
  assert.equal(hook('claude', 'Stop', p, { env: { DEBATE: 'off' } }).note, 'automation off');
  assert.equal(hook('claude', 'Stop', { ...p, agent_id: 'a1' }).note, 'subagent');
  assert.equal(hook('codex', 'Stop', { ...p, subagent: { id: 'x' } }).note, 'subagent');
  assert.match(hook('claude', 'Stop', { ...p, session_id: '../x' }).note, /session_id/);
  fs.writeFileSync(path.join(HOME, 'off'), '');
  assert.equal(hook('claude', 'Stop', p).note, 'automation off');
  fs.unlinkSync(path.join(HOME, 'off'));
});

test('Claude UserPromptSubmit reminders: plan mode, owned active candidate, unrelated prompt; Codex always injects', () => {
  const repo = makeRepo();
  const sid = 'sess-prompt-1';
  const r1 = hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { permission_mode: 'plan', prompt: 'x' }));
  assert.match(r1.output.hookSpecificOutput.additionalContext, /debate-plan:/);
  assert.match(r1.output.hookSpecificOutput.additionalContext, new RegExp(sid));
  assert.equal(hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { permission_mode: 'default', prompt: 'x' })).output, null);
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]);
  assert.equal(begun.json.ok, true, begun.stdout);
  const r3 = hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { permission_mode: 'default', prompt: 'x' }));
  assert.match(r3.output.hookSpecificOutput.additionalContext, /debate-code:/);
  assert.match(r3.output.hookSpecificOutput.additionalContext, new RegExp(begun.json.runId));
  assert.equal(hook('claude', 'UserPromptSubmit', hookPayload('sess-prompt-other', repo, { permission_mode: 'default', prompt: 'x' })).output, null);
  assert.match(hook('codex', 'UserPromptSubmit', hookPayload('sess-prompt-c', repo, { permission_mode: 'default', prompt: 'x' })).output.hookSpecificOutput.additionalContext, /debate-code:/);
  assert.match(hook('codex', 'UserPromptSubmit', hookPayload('sess-prompt-c', repo, { permission_mode: 'plan', prompt: 'x' })).output.hookSpecificOutput.additionalContext, /debate-plan:/);
  assert.equal(common.loadSession(HOME, 'codex', 'sess-prompt-c').generation, 2);
});

test('ExitPlanMode gate: deny without run, pass after finish, deny after a new prompt with re-stamp hint, pass after re-stamp, deny on change, third denial stays denied', () => {
  const sid = 'sess-exit-1';
  const repo = makeRepo();
  let planFile = path.join(SCRATCH, 'plan-exit.md');
  fs.writeFileSync(planFile, PLAN_BODY);
  const transcript = path.join(SCRATCH, 'transcript-exit.jsonl');
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'attachment', attachment: { type: 'plan_mode', planFilePath: planFile } })}\n`);
  const payload = (extra = {}) => ({ session_id: sid, cwd: repo, transcript_path: transcript, permission_mode: 'plan', tool_name: 'ExitPlanMode', tool_input: {}, ...extra });
  hook('claude', 'UserPromptSubmit', payload({ prompt: 'plan it' }));
  let r = hook('claude', 'PreToolUse', payload());
  assert.equal(r.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /no debate-plan run/);
  const runId = newPlanRun({ sessionId: sid, sourcePath: planFile, origin: 'file' });
  common.updateSession(HOME, SEAT, sid, (s) => { s.planRuns.push(runId); return s; });
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
  r = hook('claude', 'PreToolUse', payload());
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /finish it first/);
  planFile = path.join(SCRATCH, 'plan-exit-relocated.md');
  plan.finishPlan(HOME, runId, { body: PLAN_BODY, sourcePath: planFile });
  assert.equal(common.loadRun(HOME, runId).plan.sourcePath, planFile);
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'attachment', attachment: { type: 'plan_mode', planFilePath: planFile } })}\n`);
  assert.equal(hook('claude', 'PreToolUse', payload()).output, null);
  hook('claude', 'UserPromptSubmit', payload({ prompt: 'unrelated' }));
  r = hook('claude', 'PreToolUse', payload());
  assert.equal(r.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /generation/);
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, new RegExp(`finish --run`));
  assert.equal(cli('plan', ['finish', '--run', runId]).json.restamp, true);
  assert.equal(hook('claude', 'PreToolUse', payload()).output, null);
  fs.appendFileSync(planFile, '\nlate edit\n');
  r = hook('claude', 'PreToolUse', payload());
  assert.match(r.output.hookSpecificOutput.permissionDecisionReason, /differs from the finished receipt/);
  const third = hook('claude', 'PreToolUse', payload());
  assert.equal(third.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(third.output.hookSpecificOutput.permissionDecisionReason, /DEBATE=off/);
  // a transcript naming a different plan file denies
  fs.writeFileSync(transcript, `${JSON.stringify({ type: 'attachment', attachment: { type: 'plan_mode', planFilePath: path.join(SCRATCH, 'other-plan.md') } })}\n`);
  hook('claude', 'UserPromptSubmit', payload({ prompt: 'again' }));
  cli('plan', ['finish', '--run', runId, '--plan', planFile]);
  assert.match(hook('claude', 'PreToolUse', payload()).output.hookSpecificOutput.permissionDecisionReason, /current plan file/);
});

test('a blocked Codex plan Stop and a denied push are recorded and summarized as plan and code gates', () => {
  const sid = 'sess-gate-kinds';
  const repo = makeRepo();
  hook('codex', 'UserPromptSubmit', hookPayload(sid, repo, { permission_mode: 'plan', prompt: 'p' }));
  const blocked = hook('codex', 'Stop', { ...hookPayload(sid, repo, { permission_mode: 'plan', stop_hook_active: false }), last_assistant_message: `<proposed_plan>\n${PLAN_BODY}</proposed_plan>` });
  assert.equal(blocked.output.decision, 'block');
  const denied = hook('codex', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'git push origin main'] } }));
  assert.equal(denied.output.hookSpecificOutput.permissionDecision, 'deny');
  const rows = common.readStats(HOME).filter(r => r.type === 'gate' && r.sessionId === sid);
  assert.deepEqual(rows.map(({ kind, event, decision, note }) => ({ kind, event, decision, note })), [
    { kind: 'plan', event: 'Stop', decision: 'block', note: 'blocked' },
    { kind: 'code', event: 'PreToolUse', decision: 'deny', note: 'denied' },
  ]);
  assert.deepEqual(common.computeStats(rows).gates, { total: 2, byKind: { plan: 1, code: 1 }, byEvent: { Stop: 1, PreToolUse: 1 }, byNote: { blocked: 1, denied: 1 } });
});

test('Codex Stop plan gate: no proposed_plan passes, missing block blocks once, valid finished block passes, code route otherwise', () => {
  const sid = 'sess-codex-plan';
  const repo = makeRepo();
  hook('codex', 'UserPromptSubmit', hookPayload(sid, repo, { permission_mode: 'plan', prompt: 'p' }));
  const base = hookPayload(sid, repo, { permission_mode: 'plan', stop_hook_active: false });
  assert.equal(hook('codex', 'Stop', { ...base, last_assistant_message: 'just research, no plan' }).output, null);
  let r = hook('codex', 'Stop', { ...base, last_assistant_message: `<proposed_plan>\n${PLAN_BODY}</proposed_plan>` });
  assert.equal(r.output.decision, 'block');
  assert.match(r.output.reason, /review block/);
  assert.equal(hook('codex', 'Stop', { ...base, stop_hook_active: true, last_assistant_message: `<proposed_plan>\n${PLAN_BODY}</proposed_plan>` }).output, null);
  const twice = `<proposed_plan>\na\n</proposed_plan>\n<proposed_plan>\nb\n</proposed_plan>`;
  assert.match(hook('codex', 'Stop', { ...base, last_assistant_message: twice }).output.reason, /exactly one proposed_plan/);
  const runId = newPlanRun({ seat: 'codex', sessionId: sid, cwd: repo });
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
  const finished = cli('plan', ['finish', '--run', runId, '--plan', '-'], { input: PLAN_BODY }).json;
  const message = `Here is the plan.\n<proposed_plan>\n${finished.finishedBody}\n</proposed_plan>\n`;
  assert.equal(hook('codex', 'Stop', { ...base, last_assistant_message: message }).output, null);
  assert.match(hook('codex', 'Stop', { ...base, last_assistant_message: message.replace('Step 1', 'Step X') }).output.reason, /differs/);
  // Claude plan-mode Stop is not a gate; non-plan Stop routes to code
  assert.match(hook('claude', 'Stop', hookPayload(sid, repo, { permission_mode: 'plan' })).note, /ExitPlanMode/);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo, { permission_mode: 'default' })).output.decision, 'block');
});

test('OpenCode idle plan gate: a finished tagged plan passes, and a changed one blocks', () => {
  const sid = 'ses_plan_gate';
  const repo = makeRepo();
  const base = { sessionID: sid, directory: repo, agent: 'plan' };
  assert.match(hook('opencode', 'session.prompt', base).output.context, /debate-plan: .*Seat: opencode\. Session ID: ses_plan_gate/);
  const runId = newPlanRun({ seat: 'opencode', sessionId: sid, cwd: repo });
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  plan.applyVerdict(HOME, runId, 1, PLAN_BODY, readFix('verdict-round1-nochange.json'));
  const finished = cli('plan', ['finish', '--run', runId, '--plan', '-'], { input: PLAN_BODY }).json;
  const lastMessage = `<proposed_plan>\n${finished.finishedBody}\n</proposed_plan>`;
  const passed = hook('opencode', 'session.idle', { ...base, lastMessage });
  assert.equal(passed.output, null);
  assert.match(passed.note, /receipt ok/);
  const changed = hook('opencode', 'session.idle', { ...base, lastMessage: lastMessage.replace('Step 1', 'Step X') }).output;
  assert.equal(changed.block, true);
  assert.match(changed.reason, /differs/);
  assert.equal(hook('opencode', 'session.idle', { ...base, stopHookActive: true, lastMessage: lastMessage.replace('Step 1', 'Step X') }).output, null);
});

// ---------- hooks: code side ----------

test('code Stop: no baseline blocks (dirty and clean) without registering; explicit baseline audited; dirty-at-start passes until an edit', () => {
  const repo = makeRepo();
  const sid = 'sess-stop-1';
  const p = hookPayload(sid, repo);
  let r = hook('claude', 'Stop', p);
  assert.equal(r.output.decision, 'block');
  assert.match(r.output.reason, /no session baseline/);
  const baselineOf = () => { const l = common.loadLedger(HOME, common.repoIdentity(repo).repoKey); return l ? l.baselines[common.sessionKey('claude', sid)] : undefined; };
  assert.equal(baselineOf(), undefined);
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
  r = hook('claude', 'Stop', p);
  assert.match(r.output.reason, /no session baseline/);
  assert.equal(baselineOf(), undefined);
  // explicit baseline at HEAD while the worktree is dirty: audited, and nothing changes afterwards → pass
  const head = gitc(repo, 'rev-parse', 'HEAD');
  const bl = cli('code', ['baseline', '--seat', 'claude', '--session', sid, '--cwd', repo, '--base', head, '--reason', 'dirty.txt predates this session']);
  assert.equal(bl.json.ok, true, bl.stdout);
  assert.ok(common.readStats(HOME).some(row => row.recordType === 'audit' && row.type === 'baseline_registered' && row.eventId === bl.json.baseline.eventId));
  assert.equal(hook('claude', 'Stop', p).output, null);
  const before = fs.statSync(path.join(repo, 'dirty.txt'));
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'changed');
  assert.match(hook('claude', 'Stop', p).output.reason, /work changed since the session baseline/);
  // an untracked file counts by size and mtime, so a true revert restores both
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
  fs.utimesSync(path.join(repo, 'dirty.txt'), before.atimeMs / 1000, before.mtimeMs / 1000);
  assert.equal(hook('claude', 'Stop', p).output, null);
  // SessionStart records a baseline once for a fresh session even when the tree is dirty
  const sid2 = 'sess-stop-2';
  hook('claude', 'SessionStart', hookPayload(sid2, repo, { source: 'startup' }));
  assert.equal(hook('claude', 'Stop', hookPayload(sid2, repo)).output, null);
  fs.writeFileSync(path.join(repo, 'app.py'), 'edited\n');
  assert.equal(hook('claude', 'Stop', hookPayload(sid2, repo)).output.decision, 'block');
  gitc(repo, 'checkout', '--', 'app.py');
  assert.equal(hook('claude', 'Stop', hookPayload(sid2, repo)).output, null);
  hook('claude', 'SessionStart', hookPayload(sid2, repo, { source: 'resume' }));
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).baselines[common.sessionKey('claude', sid2)].source, 'session_start');
  // outside a repository the Stop passes
  assert.equal(hook('claude', 'Stop', hookPayload(sid2, SCRATCH)).output, null);
});

for (const seat of ['claude', 'codex']) {
  test(`${seat} Stop without a baseline rechecks a clean published checkout on every prompt`, () => {
    const repo = makeRepo(), sid = 'checkout-reader';
    const payload = hookPayload(sid, repo);
    const stop = () => hook(seat, 'Stop', payload);
    const base = common.headSha(repo);
    fs.writeFileSync(path.join(repo, 'later.txt'), 'later');
    const tip = commitAll(repo, 'later');
    gitc(repo, 'update-ref', 'refs/remotes/origin/topic', tip);
    gitc(repo, 'checkout', '-q', '--detach', base);

    for (let prompt = 0; prompt < 2; prompt++) {
      hook(seat, 'UserPromptSubmit', payload);
      assert.equal(stop().output, null);
    }
    const ledger = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
    assert.deepEqual(ledger.baselines, {});
    assert.equal(ledger.receipts.length, 0);
    fs.writeFileSync(path.join(repo, 'new.txt'), 'my change');
    assert.equal(stop().output.decision, 'block');
    gitc(repo, 'add', 'new.txt');
    assert.equal(stop().output.decision, 'block');
    gitc(repo, 'commit', '-q', '-m', 'local change');
    assert.match(stop().output.reason, /no session baseline/);
  });

  test(`${seat} Stop without a baseline honors terminal receipts across worktrees and keeps the owner's review pending`, () => {
    const repo = makeRepo(), sid = 'checkout-owner';
    const linked = path.join(SCRATCH, `receipts-${seat}`);
    gitc(repo, 'worktree', 'add', '-q', '--detach', linked);
    const head = common.headSha(repo), tree = common.treeOf(repo, head);
    const stop = session => hook(seat, 'Stop', hookPayload(session, repo));
    const receipt = data => common.updateLedger(HOME, common.repoIdentity(linked), l => {
      l.receipts = [data];
      return l;
    });
    receipt({ outcome: 'changed_after_review', commitSha: head, treeId: tree });
    assert.equal(stop(sid).output.decision, 'block');
    receipt({ outcome: 'passed', commitSha: head });
    assert.equal(stop(sid).output, null);
    gitc(repo, 'commit', '-q', '--allow-empty', '-m', 'same tree under a new commit');
    assert.equal(stop(sid).output.decision, 'block');
    receipt({ outcome: 'waived', commitSha: head, treeId: tree });
    assert.equal(stop(sid).output, null);
    fs.appendFileSync(path.join(repo, 'app.py'), '# local edit\n');
    assert.equal(stop(sid).output.decision, 'block');
    gitc(repo, 'restore', 'app.py');

    const runId = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]).json.runId;
    gitc(repo, 'update-ref', 'refs/remotes/origin/main', common.headSha(repo));
    assert.match(stop(sid).output.reason, /awaiting its candidate commit/);
    common.updateRun(HOME, runId, r => { r.status = 'awaiting_verdict'; return r; });
    assert.equal(stop(sid).note, 'blocked: verdict required');
    assert.equal(stop('another-reader').output, null);
    assert.equal(common.loadRun(HOME, runId).status, 'awaiting_verdict');
  });
}

test('Stop without a baseline blocks when index flags hide tracked edits on a published HEAD', () => {
  const repo = makeRepo();
  gitc(repo, 'update-ref', 'refs/remotes/origin/main', common.headSha(repo));
  const stop = () => hook('codex', 'Stop', hookPayload('index-reader', repo));
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    gitc(repo, 'update-index', `--${flag}`, 'app.py');
    fs.appendFileSync(path.join(repo, 'app.py'), '# local edit\n');
    assert.equal(gitc(repo, 'status', '--porcelain'), '');
    assert.equal(stop().output?.decision, 'block');
    gitc(repo, 'update-index', `--no-${flag}`, 'app.py');
    gitc(repo, 'restore', 'app.py');
  }
  assert.equal(stop().output, null);
});

test('Stop without a baseline blocks a published checkout with uncommitted submodule edits', () => {
  const repo = makeRepo(), sub = makeRepo();
  gitc(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib');
  const tip = commitAll(repo, 'add library');
  gitc(repo, 'update-ref', 'refs/remotes/origin/main', tip);
  const stop = () => hook('claude', 'Stop', hookPayload('submodule-reader', repo));
  assert.equal(stop().output, null);
  fs.appendFileSync(path.join(repo, 'lib', 'app.py'), '# local edit\n');
  assert.equal(stop().output.decision, 'block');
  const lib = path.join(repo, 'lib');
  gitc(lib, 'update-index', '--assume-unchanged', 'app.py');
  assert.equal(gitc(repo, 'status', '--porcelain', '--ignore-submodules=none'), '');
  assert.equal(stop().output?.decision, 'block');
  gitc(lib, 'update-index', '--no-assume-unchanged', 'app.py');
  gitc(lib, 'restore', 'app.py');
  gitc(lib, 'config', 'status.showUntrackedFiles', 'no');
  fs.writeFileSync(path.join(lib, 'local.txt'), 'untracked');
  assert.equal(gitc(repo, 'status', '--porcelain', '--ignore-submodules=none'), '');
  assert.equal(stop().output?.decision, 'block');
});

test('Stop without a baseline ignores receipts in a replacement clone at a linked worktree path', () => {
  const repo = makeRepo();
  const linked = path.join(SCRATCH, 'stale-linked');
  gitc(repo, 'worktree', 'add', '-q', '--detach', linked);
  fs.renameSync(linked, linked + '-moved');
  gitc(SCRATCH, 'clone', '-q', repo, linked);
  common.updateLedger(HOME, common.repoIdentity(linked), l => {
    l.receipts.push({ outcome: 'passed', commitSha: common.headSha(repo) });
    return l;
  });
  assert.equal(hook('codex', 'Stop', hookPayload('stale-reader', repo)).output?.decision, 'block');
});

for (const seat of ['claude', 'codex']) {
  test(`${seat} Stop without a baseline finds its candidate and native alias across linked worktrees and on an unborn branch`, () => {
    const repo = makeRepo(), linked = path.join(SCRATCH, `owner-linked-${seat}`);
    const sid = 'owning-session', native = 'native-session';
    gitc(repo, 'worktree', 'add', '-q', '--detach', linked);
    gitc(repo, 'update-ref', 'refs/remotes/origin/main', common.headSha(repo));
    const { runId } = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', linked]).json;
    assert.equal(cli('code', ['bind-session', '--run', runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'same originating session']).status, 0);
    common.updateRun(HOME, runId, r => { r.status = 'awaiting_verdict'; return r; });
    const stop = (session, cwd) => hook(seat, 'Stop', hookPayload(session, cwd));
    for (const owner of [sid, native]) {
      const result = stop(owner, repo);
      assert.equal(result.note, 'blocked: verdict required');
      assert.ok(result.output.reason.includes(runId));
      assert.ok(result.output.reason.includes(linked));
    }
    assert.equal(stop('another-reader', repo).output, null);
    gitc(linked, 'switch', '--orphan', 'empty');
    assert.equal(stop(native, linked).note, 'blocked: verdict required');
  });
}

test('Stop without a baseline accepts clean gitlinks without .gitmodules and rejects incomplete status', t => {
  const repo = makeRepo(), sub = makeRepo(), lib = path.join(repo, 'lib');
  gitc(repo, 'update-index', '--add', '--cacheinfo', `160000,${common.headSha(sub)},lib`);
  gitc(repo, 'commit', '-q', '-m', 'include gitlink');
  gitc(repo, 'update-ref', 'refs/remotes/origin/main', common.headSha(repo));
  fs.mkdirSync(lib);
  const stop = () => hook('codex', 'Stop', hookPayload('gitlink-reader', repo));
  assert.equal(stop().output, null, 'unpopulated gitlink');
  gitc(SCRATCH, 'clone', '-q', sub, lib);
  assert.equal(stop().output, null, 'populated gitlink');
  fs.appendFileSync(path.join(lib, 'app.py'), 'local edit');
  assert.equal(stop().output?.decision, 'block');
  gitc(lib, 'restore', 'app.py');
  if (process.getuid?.() === 0) { t.diagnostic('chmod cannot restrict root'); return; }
  for (const dir of [repo, lib]) {
    const locked = path.join(dir, 'locked');
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, 'local.txt'), 'unsaved work');
    fs.chmodSync(locked, 0);
    try {
      const status = sh(dir, 'git', ['status', '--porcelain', '--untracked-files=all']);
      assert.equal(status.stdout, '');
      assert.ok(status.stderr.includes('locked'));
      assert.equal(stop().output?.decision, 'block');
    } finally {
      fs.chmodSync(locked, 0o700);
      fs.rmSync(locked, { recursive: true });
    }
  }
});

test('Stop without a baseline rechecks HEAD and edits after looking up a remote ref and skips receipts for dirty checkouts', () => {
  const repo = makeRepo(), head = common.headSha(repo);
  gitc(repo, 'update-ref', 'refs/remotes/origin/main', head);
  gitc(repo, 'commit', '-q', '--allow-empty', '-m', 'unpublished');
  const nextHead = common.headSha(repo);
  gitc(repo, 'checkout', '-q', '--detach', head);
  const shim = path.join(SCRATCH, 'stop-git');
  fs.mkdirSync(shim);
  const log = path.join(shim, 'worktree-list');
  fs.writeFileSync(path.join(shim, 'git'), `#!/bin/sh
if [ "$1 $2" = 'branch -r' ]; then
  case "$TEST_MUTATION" in
    head) "$TEST_GIT" update-ref HEAD "$TEST_HEAD" || exit 1 ;;
    edit) touch changed.txt ;;
  esac
fi
if [ "$1 $2" = 'worktree list' ]; then touch "$TEST_LIST_LOG"; fi
exec "$TEST_GIT" "$@"
`, { mode: 0o700 });
  const stop = mutation => cli('hook', ['codex', 'Stop'], {
    input: JSON.stringify(hookPayload('drift-reader', repo)),
    env: { PATH: `${shim}:${process.env.PATH}`, TEST_GIT: fs.realpathSync(path.join(BIN, 'git')), TEST_HEAD: nextHead, TEST_LIST_LOG: log, TEST_MUTATION: mutation },
  });
  assert.equal(stop('head').json?.decision, 'block');
  gitc(repo, 'checkout', '-q', '--detach', head);
  assert.equal(stop('edit').json?.decision, 'block');
  fs.rmSync(log, { force: true });
  assert.equal(stop('').json?.decision, 'block');
  assert.equal(fs.existsSync(log), false);
});

test('code Stop reports an active review instead of suggesting a duplicate candidate or deferral', () => {
  const repo = makeRepo();
  const sid = 'sess-active-review';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'active.txt'), 'review me\n');
  commitAll(repo, 'feat: active review');
  startCodeRoundAndAttempt(begun.runId);
  common.updateRun(HOME, begun.runId, (run) => { run.rounds[0].attempts[0].pid = process.pid; return run; });
  let result = hook('claude', 'Stop', hookPayload(sid, repo));
  assert.equal(result.output.decision, 'block');
  assert.equal(result.note, 'blocked: review running');
  assert.match(result.output.reason, /review attempt running in the background/);
  assert.doesNotMatch(result.output.reason, /begin/);
  assert.match(result.output.reason, /do not .*defer/);

  common.updateRun(HOME, begun.runId, (run) => {
    run.status = 'awaiting_verdict';
    run.rounds[0].attempts[0].status = 'completed';
    return run;
  });
  result = hook('claude', 'Stop', hookPayload(sid, repo));
  assert.equal(result.note, 'blocked: verdict required');
  assert.match(result.output.reason, /awaiting a verdict/);
});

test('claude Stop pauses for a matching running background review task while keeping verdict and finish obligations', () => {
  const repo = makeRepo();
  const sid = 'sess-bg-review';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const { runId } = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'bg.txt'), 'review me\n');
  commitAll(repo, 'feat: background review');
  const reviewCmd = `node ${JSON.stringify(common.CLI)} code review --run ${JSON.stringify(runId)} --timeout 30m`;
  const bgTask = (over = {}) => ({ id: 'task-1', type: 'shell', status: 'running', description: 'Run code review', command: reviewCmd, ...over });
  const stopWith = (tasks, seat = 'claude') => hook(seat, 'Stop', hookPayload(sid, repo, { background_tasks: tasks }));

  // Preflight startup race: run is still 'new' while Claude's background task is already running.
  let res = stopWith([bgTask()]);
  assert.equal(res.output, null);
  assert.equal(res.note, 'background review task starting');
  assert.equal(stopWith([bgTask({ command: `${reviewCmd} --retry` })]).output?.decision, 'block');

  // Running attempt with atomic pid: matching Claude background task passes cleanly.
  const pre = code.codePreflight(HOME, common.loadRun(HOME, runId), { skipLanes: true });
  code.startCodeRound(HOME, runId, pre);
  const started = code.startCodeAttempt(HOME, runId, { pid: process.pid });
  assert.equal(started.rounds[0].attempts[0].pid, process.pid);

  res = stopWith([bgTask()]);
  assert.equal(res.output, null);
  assert.equal(res.note, 'background review task running');
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active?.runId, runId);

  // Also accepts cd <repo> && ..., matching DEBATE_HOME=..., a symlinked CLI path, and a linked worktree without baseline.
  assert.equal(stopWith([bgTask({ command: `cd ${JSON.stringify(repo)} && DEBATE_HOME=${JSON.stringify(HOME)} ${reviewCmd}` })]).output, null);
  const symDir = fs.mkdtempSync(path.join(SCRATCH, 'cli-link-'));
  const symCli = path.join(symDir, 'debate.mjs');
  fs.symlinkSync(common.CLI, symCli);
  assert.equal(stopWith([bgTask({ command: `node ${JSON.stringify(symCli)} code review --run=${runId}` })]).output, null);
  const linked = path.join(SCRATCH, 'bg-linked-wt');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'linked-bg', linked, 'HEAD^');
  const linkedStop = hook('claude', 'Stop', hookPayload(sid, linked, { background_tasks: [bgTask()] }));
  assert.equal(linkedStop.output, null);
  assert.equal(linkedStop.note, 'background review task running');
  const linkedBlocked = hook('claude', 'Stop', hookPayload(sid, linked, { background_tasks: [] }));
  assert.equal(linkedBlocked.output?.decision, 'block');
  assert.equal(linkedBlocked.note, 'blocked: review running');

  // Rejects non-matching, completed, detached, fake CLI, mismatched DEBATE_HOME, chained or substituted tasks.
  const fakeCli = path.join(symDir, 'fake-debate.mjs');
  fs.writeFileSync(fakeCli, 'process.exit(0);\n');
  for (const bad of [
    [],
    [bgTask({ type: 'subagent' })],
    [bgTask({ status: 'completed' })],
    [bgTask({ command: 'sleep 30' })],
    [bgTask({ command: `node ${JSON.stringify(common.CLI)} code review --run 00000000-0000-4000-8000-000000000000` })],
    [bgTask({ command: `${reviewCmd} --detach` })],
    [bgTask({ command: `${reviewCmd} --help` })],
    [bgTask({ command: `DEBATE_HOME=/tmp/other-debate-home ${reviewCmd}` })],
    [bgTask({ command: `node ${JSON.stringify(fakeCli)} code review --run ${runId}` })],
    [bgTask({ command: `node scripts/debate.mjs code review --run ${runId}` })],
    [bgTask({ command: `sleep 60 && ${reviewCmd}` })],
    [bgTask({ command: `${reviewCmd}; echo done` })],
    [bgTask({ command: `node ${JSON.stringify(common.CLI)} code review --run $(echo ${runId})` })],
  ]) {
    const blocked = stopWith(bad);
    assert.equal(blocked.output?.decision, 'block', JSON.stringify(bad));
    assert.equal(blocked.note, 'blocked: review running');
  }

  // Codex ignores background_tasks (Codex uses detached workers without host task wakeups).
  const codexRepo = makeRepo();
  hook('codex', 'SessionStart', hookPayload(sid, codexRepo));
  const codexRun = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', codexRepo]).json.runId;
  fs.writeFileSync(path.join(codexRepo, 'bg.txt'), 'review me\n');
  commitAll(codexRepo, 'feat: codex review');
  startCodeRoundAndAttempt(codexRun);
  common.updateRun(HOME, codexRun, r => { r.rounds[0].attempts[0].pid = process.pid; return r; });
  const codexStop = hook('codex', 'Stop', hookPayload(sid, codexRepo, {
    background_tasks: [bgTask({ command: `node ${JSON.stringify(common.CLI)} code review --run ${codexRun}` })],
  }));
  assert.equal(codexStop.output?.decision, 'block');
  assert.equal(codexStop.note, 'blocked: review running');

  // Dead worker PID still blocks for reaping even if background_tasks still lists it.
  common.updateRun(HOME, runId, r => { r.rounds[0].attempts[0].pid = 99999999; return r; });
  res = stopWith([bgTask()]);
  assert.equal(res.output?.decision, 'block');
  assert.equal(res.note, 'blocked: review worker needs reaping');

  // review_failed passes only for --retry; needsUserDecision passes only for code resume.
  common.updateRun(HOME, runId, r => { r.status = 'review_failed'; r.rounds[0].attempts[0].status = 'failed'; return r; });
  assert.equal(stopWith([bgTask()]).output?.decision, 'block');
  assert.equal(stopWith([bgTask({ command: `${reviewCmd} --retry` })]).note, 'background review retry starting');

  common.updateRun(HOME, runId, r => { r.status = 'stopped'; r.stopReason = 'reviewer_failed'; r.retryUsed = true; return r; });
  const resumeCmd = `node ${JSON.stringify(common.CLI)} code resume --run ${runId} --seat claude --session ${sid} --reason "user authorized: retry"`;
  assert.equal(stopWith([bgTask({ command: `${reviewCmd} --retry` })]).output?.decision, 'block');
  assert.equal(stopWith([bgTask({ command: resumeCmd })]).note, 'background review resume starting');

  // Once the review completes (awaiting_verdict) or awaits finish (stopped without reviewer failure), Stop always blocks.
  common.updateRun(HOME, runId, r => { r.status = 'awaiting_verdict'; r.stopReason = null; r.rounds[0].attempts[0].status = 'completed'; return r; });
  res = stopWith([bgTask()]);
  assert.equal(res.output?.decision, 'block');
  assert.equal(res.note, 'blocked: verdict required');

  // Main Claude sessions launched with --agent carry agent_type without agent_id and must still enforce Stop.
  const customAgentStop = hook('claude', 'Stop', hookPayload(sid, repo, { agent_type: 'reviewer', background_tasks: [] }));
  assert.equal(customAgentStop.output?.decision, 'block');
  assert.equal(customAgentStop.note, 'blocked: verdict required');

  common.updateRun(HOME, runId, r => { r.status = 'stopped'; r.stopReason = 'no_changes'; return r; });
  res = stopWith([bgTask()]);
  assert.equal(res.output?.decision, 'block');
  assert.equal(res.note, 'blocked: finish required');
});

test('owned review obligations beat missing or forged baselines, receipts and promotions', () => {
  for (const status of ['running', 'awaiting_verdict', 'continue', 'stopped', 'review_failed', 'finished']) {
    const repo = makeRepo(), sid = 'owner-order';
    const identity = common.repoIdentity(repo);
    const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
    fs.writeFileSync(path.join(repo, 'owner.txt'), 'candidate');
    commitAll(repo, 'candidate');
    startCodeRoundAndAttempt(runId);
    common.updateRun(HOME, runId, r => {
      r.status = status;
      if (status === 'finished') r.outcome = 'exhausted_with_blockers';
      r.rounds[0].attempts[0].pid = process.pid;
      if (status !== 'running') r.rounds[0].attempts[0].status = status === 'review_failed' ? 'failed' : 'completed';
      return r;
    });
    const stop = () => hook('claude', 'Stop', hookPayload(sid, repo));
    for (const forged of [false, true]) {
      if (forged) common.updateLedger(HOME, identity, l => {
        l.baselines[common.sessionKey('claude', sid)] = { headSha: common.headSha(repo), startFingerprint: common.startFingerprint(repo) };
        l.receipts.push({ commitSha: common.headSha(repo), outcome: 'passed' });
        return l;
      });
      const result = stop();
      assert.equal(result.output.decision, 'block');
      assert.doesNotMatch(result.output.reason, /baseline|promotion:|code begin|git add -A/);
      assert.match(result.output.reason, new RegExp(runId));
      if (status === 'review_failed') assert.match(result.output.reason, /--retry/);
    }
    const baseline = cli('code', ['baseline', '--seat', 'claude', '--session', sid, '--cwd', repo, '--base', common.headSha(repo), '--reason', 'reset']);
    assert.equal(baseline.status, 2);
    assert.match(baseline.stdout + baseline.stderr, /active candidate/);
  }
});

test('owners without SessionStart and new owners after commit get their existing next action', () => {
  for (const baseline of [false, true]) {
    const repo = makeRepo(), sid = 'owner-new';
    if (baseline) hook('claude', 'SessionStart', hookPayload(sid, repo));
    const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
    const stop = () => hook('claude', 'Stop', hookPayload(sid, repo));
    if (baseline) assert.equal(stop().output, null); // existing unchanged-checkout checkpoint
    else assert.match(stop().output.reason, /awaiting its candidate commit/);
    fs.writeFileSync(path.join(repo, 'owner.txt'), 'candidate');
    assert.match(stop().output.reason, /awaiting its candidate commit/);
    commitAll(repo, 'candidate');
    const reason = stop().output.reason;
    assert.match(reason, new RegExp(`review --run ${runId}`));
    assert.doesNotMatch(reason, /baseline|promotion:|begin/);
  }
});

test('failed owners get retry or user-decision recovery, never a successful-finish instruction', () => {
  const repo = makeRepo(), sid = 'owner-failed';
  const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
  fs.writeFileSync(path.join(repo, 'owner.txt'), 'candidate');
    commitAll(repo, 'candidate');
  startCodeRoundAndAttempt(runId);
  common.updateRun(HOME, runId, r => {
    r.status = 'stopped'; r.stopReason = 'reviewer_failed'; r.retryUsed = true;
    r.rounds[0].attempts[0].status = 'failed'; return r;
  });
  const r = hook('claude', 'Stop', hookPayload(sid, repo));
  assert.equal(r.note, 'blocked: reviewer recovery required');
  assert.match(r.output.reason, /user decision/);
  assert.doesNotMatch(r.output.reason, /Run finish|--retry|baseline|begin/);
  common.updateRun(HOME, runId, r => { r.status = 'running'; r.rounds[0].attempts[0].status = 'running'; r.rounds[0].attempts[0].pid = 99999999; return r; });
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).note, 'blocked: review worker needs reaping');
});

test('foreign lifecycle details stay advisory across missing baseline, dirty receipt and fallback blocks', () => {
  for (const status of ['running', 'awaiting_verdict', 'continue', 'stopped']) {
    const repo = makeRepo(), sid = 'foreign-reader';
    const identity = common.repoIdentity(repo);
    const runId = cli('code', ['begin', '--seat', 'claude', '--session', 'foreign-owner', '--cwd', repo]).json.runId;
    common.updateRun(HOME, runId, r => { r.status = status; return r; });
    fs.writeFileSync(path.join(repo, 'foreign.txt'), 'foreign');
    const stop = () => hook('claude', 'Stop', hookPayload(sid, repo));
    for (const kind of ['missing', 'fallback', 'receipted', 'closed']) {
      if (kind === 'fallback') {
        hook('claude', 'SessionStart', hookPayload(sid, repo));
        fs.appendFileSync(path.join(repo, 'foreign.txt'), 'changed');
      }
      if (kind === 'receipted') common.updateLedger(HOME, identity, l => { l.receipts.push({ commitSha: common.headSha(repo), outcome: 'passed' }); return l; });
      if (kind === 'closed') common.updateLedger(HOME, identity, l => { l.active = null; return l; });
      const reason = stop().output.reason;
      assert.match(reason, /Edit authorship is unknown/);
      assert.match(reason, /observe --seat claude/);
      if (kind !== 'closed') {
        assert.match(reason, /foreign-owner/);
        assert.doesNotMatch(reason, /wait --run|verdict before|finish --run|Amend|begin|git add -A|baseline --seat/);
      }
    }
  }
});

test('explicit native binding on every seat preserves workflow IDs, audits once and closes with the candidate', () => {
  for (const seat of ['claude', 'codex', 'opencode', 'cursor']) {
    const repo = makeRepo(), sid = 'manual-token', native = 'native-session';
    const begun = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]).json;
    if (['opencode', 'cursor'].includes(seat)) assert.match(begun.sessionBinding, /first denied commit/);
    const identity = common.repoIdentity(repo), ledger = () => common.loadLedger(HOME, identity.repoKey);
    const before = common.loadRun(HOME, begun.runId);
    const args = ['bind-session', '--run', begun.runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'both IDs identify this originating session'];
    assert.equal(cli('code', args).json.idempotent, false);
    assert.equal(cli('code', args).json.idempotent, true);
    assert.deepEqual(common.loadRun(HOME, begun.runId), before);
    assert.equal(ledger().active.sessionId, sid);
    assert.equal(ledger().active.hookSessionId, native);
    assert.ok(common.ownsCandidate(ledger().active, common.sessionKey(seat, native)));
    assert.ok(common.ownsCandidate(ledger().active, common.sessionKey(seat, sid)));
    assert.equal(common.ownsCandidate(ledger().active, common.sessionKey(seat === 'claude' ? 'codex' : 'claude', native)), false);
    assert.equal(ledger().audit.filter(e => e.type === 'candidate_session_bound').length, 1);
    assert.ok(common.readStats(HOME).some(e => e.type === 'candidate_session_bound' && e.runId === begun.runId));
    for (const [flag, value] of [['--hook-session', 'different-native'], ['--hook-session', '../bad'], ['--session', native], ['--seat', seat === 'claude' ? 'codex' : 'claude'], ['--reason', ' '], ['--cwd', makeRepo()]]) {
      const changed = [...args]; const index = changed.indexOf(flag);
      if (index < 0) changed.push(flag, value); else changed[index + 1] = value;
      assert.equal(cli('code', changed).status, 2, `${seat} ${flag}`);
    }
    assert.equal(cli('code', ['waive', '--run', begun.runId, '--reason', 'user approved: abandon unchanged test candidate']).status, 0);
    assert.equal(ledger().active, null);
    assert.equal(cli('code', args).status, 2);
  }
});

test('bound original and native owners share Stop, reminder, baseline and observer restrictions', () => {
  for (const seat of ['claude', 'codex']) {
    const repo = makeRepo(), sid = 'workflow-token', native = 'native-owner';
    const runId = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]).json.runId;
    // A pending observer declaration cannot survive becoming a bound owner.
    assert.equal(cli('code', ['observe', '--seat', seat, '--session', native, '--cwd', repo, '--reason', 'inspection before binding']).status, 0);
    const binding = cli('code', ['bind-session', '--run', runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'same originating session']);
    assert.equal(binding.status, 0);
    const before = common.loadRun(HOME, runId);
    common.updateRun(HOME, runId, r => { r.status = 'awaiting_verdict'; return r; });
    for (const owner of [sid, native]) {
      const p = hookPayload(owner, repo);
      const stop = hook(seat, 'Stop', p);
      assert.equal(stop.note, 'blocked: verdict required');
      assert.match(stop.output.reason, /this session/);
      const reminder = hook(seat, 'UserPromptSubmit', p).output.hookSpecificOutput.additionalContext;
      assert.match(reminder, new RegExp(`owns active candidate run ${runId}`));
      assert.equal(cli('code', ['baseline', '--seat', seat, '--session', owner, '--cwd', repo, '--base', common.headSha(repo), '--reason', 'reset']).status, 2);
      assert.equal(cli('code', ['observe', '--seat', seat, '--session', owner, '--cwd', repo, '--reason', 'cannot be observer']).status, 2);
    }
    const l = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
    assert.ok(l.audit.some(e => e.type === 'observer_acknowledgement_invalidated'));
    assert.ok(!l.audit.some(e => e.type === 'observer_acknowledgement_consumed'));
    assert.equal(common.loadRun(HOME, runId).sessionId, before.sessionId);
  }
});

test('existing token runs begun outside scope can bind after enabling scope and preserve aliases through review updates', () => {
  for (const seat of ['claude', 'codex']) {
    const repo = makeRepo(undefined, { enrolled: false }), sid = 'pre-scope-token', native = 'now-native';
    common.changeRepositoryScope(repo, false, HOME);
    const runId = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]).json.runId;
    fs.writeFileSync(path.join(repo, 'migration.txt'), 'review me'); commitAll(repo, 'migration');
    common.changeRepositoryScope(repo, true, HOME);
    assert.equal(cli('code', ['bind-session', '--run', runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'same original session after enabling scope']).status, 0);
    const reviewed = cli('code', ['review', '--run', runId], { cli: fakeBackendCli(), env: { TEST_RUN_FILE: path.join(common.runDir(HOME, runId), 'run.json'), TEST_BACKEND_FIXTURE: path.join(FIX, 'backend-clean.json') } });
    assert.equal(reviewed.json.runStatus, 'awaiting_verdict', reviewed.stdout);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active.hookSessionId, native);
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo)).note, 'blocked: verdict required');
    const verdict = path.join(common.runDir(HOME, runId), 'migration-verdict.json');
    fs.writeFileSync(verdict, JSON.stringify({ review_rating: 9, verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [] }));
    assert.equal(cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdict]).status, 0);
    assert.equal(cli('code', ['finish', '--run', runId]).json.outcome, 'passed');
    const ledger = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
    assert.equal(ledger.baselines[common.sessionKey(seat, native)].headSha, common.headSha(repo));
    assert.equal(ledger.active, null);
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo)).output, null);
  }
});

test('bound workflow-token deferrals use the native prompt generation and expire on its next prompt', () => {
  for (const seat of ['claude', 'codex']) {
    const repo = makeRepo(), sid = 'defer-token', native = 'defer-native';
    hook(seat, 'SessionStart', hookPayload(native, repo));
    hook(seat, 'UserPromptSubmit', hookPayload(native, repo));
    const runId = cli('code', ['begin', '--seat', seat, '--session', sid, '--cwd', repo]).json.runId;
    assert.equal(cli('code', ['bind-session', '--run', runId, '--seat', seat, '--session', sid, '--hook-session', native, '--reason', 'same originating session']).status, 0);
    fs.writeFileSync(path.join(repo, 'work.txt'), 'unfinished own work');
    const defer = session => cli('code', ['defer', '--seat', seat, '--session', session, '--cwd', repo, '--reason', 'question checkpoint']);
    const d = defer(sid).json.deferral;
    assert.equal(d.sessionId, native);
    assert.equal(d.workflowSessionId, sid);
    assert.equal(d.generation, common.loadSession(HOME, seat, native).generation);
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo, { stop_hook_active: true })).note, 'deferral consumed');
    defer(sid);
    hook(seat, 'UserPromptSubmit', hookPayload(native, repo));
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo)).output.decision, 'block');
    assert.equal(defer(native).status, 0);
    assert.equal(hook(seat, 'Stop', hookPayload(native, repo)).note, 'deferral consumed');
  }
});

test('deferral sequence: block, defer, stop_hook_active consumes, next prompt, unreviewed Stop blocks again', () => {
  const repo = makeRepo();
  const sid = 'sess-defer';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'do it' }));
  fs.writeFileSync(path.join(repo, 'new.txt'), 'work');
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  const d = cli('code', ['defer', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'need an answer']);
  assert.equal(d.json.ok, true, d.stdout);
  const consumed = hook('claude', 'Stop', hookPayload(sid, repo, { stop_hook_active: true }));
  assert.equal(consumed.output, null);
  assert.equal(consumed.note, 'deferral consumed');
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo, { stop_hook_active: true })).note, 'stop_hook_active: already blocked this turn');
  hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'answer' }));
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  // a stale deferral from an older generation is never consumed
  cli('code', ['defer', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'again']);
  hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'next' }));
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
});

test('observer acknowledgements pass once without changing review, baseline or publication state', () => {
  for (const status of ['running', 'awaiting_verdict', 'continue', 'stopped', null]) {
    const repo = makeRepo();
    const owner = 'observe-owner', sid = 'observe-reader';
    hook('claude', 'SessionStart', hookPayload(sid, repo));
    let runId;
    if (status) {
      runId = cli('code', ['begin', '--seat', 'claude', '--session', owner, '--cwd', repo]).json.runId;
      common.updateRun(HOME, runId, r => { r.status = status; return r; });
    }
    fs.writeFileSync(path.join(repo, 'foreign.txt'), 'foreign work');
    const identity = common.repoIdentity(repo);
    const ledger = () => common.loadLedger(HOME, identity.repoKey);
    common.updateLedger(HOME, identity, l => { l.receipts.push({ commitSha: common.headSha(repo), outcome: 'passed' }); l.approvals.push({ approvalId: 'untouched' }); return l; });
    const before = ledger(), runBefore = runId && common.loadRun(HOME, runId);
    assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
    const result = cli('code', ['observe', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'inspection only; no own unfinished edits']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(hook('claude', 'Stop', hookPayload(sid, repo, { stop_hook_active: true })).note, 'observer acknowledgement consumed');
    assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
    assert.equal(hook('claude', 'Stop', hookPayload(sid, repo, { stop_hook_active: true })).note, 'stop_hook_active: already blocked this turn');
    for (const field of ['baselines', 'active', 'receipts', 'approvals', 'deferrals']) assert.deepEqual(ledger()[field], before[field]);
    if (runId) assert.deepEqual(common.loadRun(HOME, runId), runBefore);
    assert.equal(ledger().observerAcknowledgements[0].consumed, true);
    assert.ok(ledger().audit.some(e => e.type === 'observer_acknowledgement_consumed'));
    assert.ok(common.readStats(HOME).some(e => e.type === 'observer_acknowledgement_consumed' && e.repoKey === identity.repoKey));
  }
});

test('observe supports every seat and missing baselines; validates declarations and rejects active owners', () => {
  const repo = makeRepo(), sid = 'observe-same-id';
  const identity = common.repoIdentity(repo);
  const observe = (seat, extra = []) => cli('code', ['observe', '--seat', seat, '--session', sid, '--cwd', repo, '--reason', 'entire session read only', ...extra]);
  assert.equal(observe('wrong').status, 2);
  assert.equal(observe('claude', ['--session', '../bad']).status, 2);
  assert.equal(observe('claude', ['--reason', ' ']).status, 2);
  assert.equal(observe('claude', ['--cwd', SCRATCH]).status, 2);
  cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]);
  assert.equal(observe('claude').status, 2);
  for (const seat of ['codex', 'cursor', 'opencode']) assert.equal(observe(seat).status, 0);
  assert.equal(common.loadSession(HOME, 'codex', sid).generation, 0);
  assert.match(hook('codex', 'Stop', hookPayload(sid, repo)).note, /observer acknowledgement consumed/);
  const ledger = common.loadLedger(HOME, identity.repoKey);
  assert.deepEqual(ledger.baselines, {});
  assert.deepEqual(ledger.deferrals, []); // old hooks only consult deferrals
});

test('observe replacement, deferral priority, prompt expiry and resume preserve baselines', () => {
  const repo = makeRepo(), sid = 'observe-lifetime';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  fs.writeFileSync(path.join(repo, 'foreign.txt'), 'foreign');
  const identity = common.repoIdentity(repo), ledger = () => common.loadLedger(HOME, identity.repoKey);
  const baseline = ledger().baselines;
  const observe = () => cli('code', ['observe', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'read only']).json;
  const first = observe().acknowledgement.eventId, second = observe().acknowledgement.eventId;
  assert.notEqual(first, second);
  assert.equal(ledger().observerAcknowledgements.length, 1);
  cli('code', ['defer', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'question checkpoint']);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).note, 'deferral consumed');
  assert.equal(ledger().observerAcknowledgements[0].consumed, false);
  hook('claude', 'SessionStart', hookPayload(sid, repo, { source: 'resume' }));
  assert.deepEqual(ledger().baselines, baseline);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).note, 'observer acknowledgement consumed');
  observe();
  hook('claude', 'UserPromptSubmit', hookPayload(sid, repo));
  assert.equal(ledger().observerAcknowledgements.length, 0);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
});

test('observer drift and ownership invalidate permanently without consuming or granting a non-recursive exception', () => {
  for (const drift of ['head', 'branch', 'fingerprint', 'generation', 'owner']) {
    const repo = makeRepo(), sid = 'observe-drift';
    hook('claude', 'SessionStart', hookPayload(sid, repo));
    fs.writeFileSync(path.join(repo, 'foreign.txt'), 'foreign');
    const identity = common.repoIdentity(repo), ledger = () => common.loadLedger(HOME, identity.repoKey);
    assert.equal(cli('code', ['observe', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'inspection']).status, 0);
    if (drift === 'head') commitAll(repo, 'foreign commit');
    if (drift === 'branch') gitc(repo, 'checkout', '-b', 'other');
    if (drift === 'fingerprint') fs.appendFileSync(path.join(repo, 'foreign.txt'), 'change');
    if (drift === 'generation') common.updateSession(HOME, 'claude', sid, s => { s.generation++; return s; });
    if (drift === 'owner') {
      const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
      common.updateRun(HOME, begun.runId, r => { r.status = 'awaiting_verdict'; return r; });
    }
    assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block', drift);
    const a = ledger().observerAcknowledgements[0];
    assert.ok(a.invalidatedAt, drift);
    assert.equal(a.consumed, false);
    assert.ok(ledger().audit.some(e => e.type === 'observer_acknowledgement_invalidated'));
    assert.ok(!ledger().audit.some(e => e.type === 'observer_acknowledgement_consumed'));
    if (drift === 'branch') gitc(repo, 'checkout', 'main');
    assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  }
});

test('observer supports detached HEAD and unchanged pre-existing dirt without replacing the baseline', () => {
  const repo = makeRepo(), sid = 'observe-preexisting';
  gitc(repo, 'checkout', '--detach');
  fs.writeFileSync(path.join(repo, 'preexisting.txt'), 'preexisting');
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const identity = common.repoIdentity(repo), before = common.loadLedger(HOME, identity.repoKey).baselines;
  assert.equal(cli('code', ['observe', '--seat', 'claude', '--session', sid, '--cwd', repo, '--reason', 'preexisting dirt; inspection only']).status, 0);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).note, 'observer acknowledgement consumed');
  assert.deepEqual(common.loadLedger(HOME, identity.repoKey).baselines, before);
  assert.equal(common.branchOf(SCRATCH), null);
  assert.throws(() => common.branchOf(SCRATCH, { strict: true }), /cannot read branch/);
});

test('observer snapshot errors grant no exception and linked worktrees have independent acknowledgements', () => {
  const repo = makeRepo(), sid = 'observe-errors';
  const observe = cwd => cli('code', ['observe', '--seat', 'claude', '--session', sid, '--cwd', cwd, '--reason', 'inspection']);
  assert.equal(observe(repo).status, 0);
  const index = path.join(repo, '.git', 'index');
  fs.renameSync(index, index + '.saved'); fs.mkdirSync(index);
  try {
    assert.equal(hook('claude', 'Stop', hookPayload(sid, repo, { stop_hook_active: true })).note, 'stop_hook_active: already blocked this turn');
    assert.equal(observe(repo).status, 1);
  } finally { fs.rmdirSync(index); fs.renameSync(index + '.saved', index); }
  const l = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.ok(l.observerAcknowledgements[0].invalidatedAt);
  const linked = path.join(SCRATCH, 'observe-linked');
  gitc(repo, 'worktree', 'add', '-b', 'observe-linked', linked);
  assert.equal(observe(repo).status, 0);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, linked)).output.decision, 'block');
  assert.equal(observe(linked).status, 0);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, linked)).note, 'observer acknowledgement consumed');
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).note, 'observer acknowledgement consumed');
});

test('debate.gitGate=false lets Git commands through while reviews stay on; invalid values keep the gate', () => {
  const repo = makeRepo();
  const sid = 'sess-gitgate-off';
  const decide = (command, cwd = repo) => common.gitGateDecision({ command, cwd, home: HOME });
  assert.equal(cli('scope', ['git-gate', 'disable', '--cwd', repo, '--json']).status, 0);
  assert.equal(gitc(repo, 'config', '--local', 'debate.gitGate'), 'false');
  for (const bad of [['git-gate'], ['git-gate', 'status'], ['git-gate', 'off']]) assert.equal(cli('scope', [...bad, '--cwd', repo]).status, 2, bad.join(' '));
  const scope = common.repositoryScope(repo, { home: HOME });
  assert.equal(scope.effective, true);
  assert.equal(scope.gitGate, false);
  assert.equal(cli('scope', ['status', '--cwd', repo, '--json']).json.gitGate, false);
  assert.match(common.scopeWarning(repo, HOME)[0] ?? '', /guards are inactive/);
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  assert.equal(cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.ok, true);
  const midRun = cli('scope', ['git-gate', 'disable', '--cwd', repo, '--json']);
  assert.equal(midRun.status, 0, midRun.stdout + midRun.stderr);
  fs.writeFileSync(path.join(repo, 'feature.py'), 'x = 1\n');
  gitc(repo, 'add', '-A');
  gitc(repo, 'commit', '-q', '-m', 'feat: x');
  for (const command of ['git commit -m "feat: y"', 'git commit --no-verify -m "test: red"', 'git push origin main', 'git push -u origin feat/x']) assert.equal(decide(command).decision, 'pass', command);
  for (const command of ['(git push origin main)', 'git push "unterminated', 'sudo git push origin main']) assert.equal(decide(command).decision, 'deny', command);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  gitc(repo, 'config', '--local', 'debate.gitGate', 'invalid');
  const invalid = common.repositoryScope(repo, { home: HOME });
  assert.equal(invalid.gitGate, true);
  assert.equal(invalid.warnings.length, 1);
  assert.match(invalid.warnings[0], /debate\.gitGate/);
  assert.match(decide('git commit -m "feat: y"').reason, /already has candidate/);
  // the switch works with an active candidate (unlike scope disable) and restores the gate
  assert.equal(cli('scope', ['git-gate', 'enable', '--cwd', repo, '--json']).json.gitGate, true);
  assert.equal(common.repositoryScope(repo, { home: HOME }).enabled, true);
});

test('git gate: silent without candidate, first commit allowed, second denied, amend allowed, composed cd/-C, unsupported forms, harmless commands, competing session and separate worktree', () => {
  const repo = makeRepo();
  const other = makeRepo();
  const sid = 'sess-gate';
  const decide = (command, cwd = repo) => common.gitGateDecision({ command, cwd, home: HOME });
  assert.equal(decide('git commit -m "feat: x"').decision, 'pass');
  assert.equal(decide('git commit --amend --no-edit').decision, 'pass');
  assert.equal(decide('git push origin main').decision, 'deny');
  const commitForms = ['git commit -m "$(cat <<\'EOF\'\nfeat: x\nEOF\n)"', '(cd . && git commit -m "feat: x")', 'git commit -m "feat: $(date +%F)"', 'git commit -m "feat: retry push on 429 $(date +%F)"'];
  const optedOut = makeRepo();
  gitc(optedOut, 'config', 'debate.enabled', 'false');
  const unenrolled = makeRepo(undefined, { enrolled: false });
  for (const cwd of [repo, optedOut, unenrolled, SCRATCH]) {
    for (const command of commitForms) assert.equal(decide(command, cwd).decision, 'pass', command);
    for (const command of ['(git push origin main)', 'echo $(git push origin main)', 'echo "$(git push origin main)"', 'git push "unterminated']) assert.equal(decide(command, cwd).decision, 'deny', command);
    for (const command of ['git commit -m x && git push', '(git push origin main)']) {
      const denied = decide(command, cwd);
      assert.equal(denied.decision, 'deny');
      assert.match(denied.reason, /plain literal Git push/);
      assert.match(denied.reason, /when guards are active/i);
    }
    assert.equal(decide('echo "github pushed $(date)"', cwd).decision, 'pass');
  }
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  assert.equal(begun.ok, true);
  assert.equal(decide('git commit -m "feat: x"').decision, 'pass');
  for (const command of commitForms) assert.equal(decide(command).decision, 'deny', command);
  assert.equal(decide('echo "github pushed $(date)"').decision, 'pass');
  for (const flag of ['--no-verify', '-n']) assert.match(decide(`git commit ${flag} -m x`).reason, /bypasses project checks/);
  for (const form of ['(git push origin main)', 'echo $(git push origin main)', 'echo "$(git push origin main)"', '(git commit -m x)', 'echo $(git commit -m x)', 'git push "unterminated']) assert.equal(decide(form).decision, 'deny', form);
  assert.match(decide('git commit --amend --no-edit').reason, /must never be amended/);
  assert.equal(cli('code', ['begin', '--seat', 'codex', '--session', 'sess-other', '--cwd', repo]).json.status, 'candidate_busy');
  assert.equal(cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.status, 'candidate_busy');
  fs.writeFileSync(path.join(repo, 'feature.py'), 'x = 1\n');
  gitc(repo, 'add', '-A');
  gitc(repo, 'commit', '-q', '-m', 'feat: x');
  assert.match(decide('git commit -m "feat: y"').reason, /already has candidate/);
  assert.equal(decide('git commit --amend --no-edit').decision, 'pass');
  assert.equal(decide(`cd ${repo} && git commit --amend --no-edit`, SCRATCH).decision, 'pass');
  assert.equal(decide(`git -C ${path.basename(repo)} commit --amend --no-edit`, SCRATCH).decision, 'pass');
  assert.equal(decide(`cd ${path.dirname(repo)} && git -C ${path.basename(repo)} commit --amend --no-edit`, '/').decision, 'pass');
  assert.match(decide('git commit --amend -m "$(cat msg)"').reason, /unsupported commit form/);
  assert.match(decide('echo msg | git commit --amend -F -').reason, /pipeline/);
  assert.match(decide('GIT_DIR=/tmp/x git commit --amend --no-edit').reason, /GIT_\*/);
  assert.match(decide('git --git-dir=/tmp/x commit --amend --no-edit').reason, /--git-dir/);
  assert.match(decide('sudo git commit --amend --no-edit').reason, /wrapper/);
  for (const wrapped of [`bash -c 'git commit --amend --no-edit'`, `sh -lc "git push origin main"`, `env bash -c 'git push origin main'`, `eval "git commit --amend --no-edit"`, `sudo sh -c 'cd /tmp && git push'`]) assert.match(decide(wrapped).reason ?? '', /wrapper/, wrapped);
  assert.equal(decide(`timeout 5 grep "git push" README.md`).decision, 'pass');
  for (const flag of ['--no-verify', '-n']) assert.equal(decide(`git commit --amend ${flag} --no-edit`).decision, 'deny');
  for (const flag of ['-c core.hooksPath=/tmp', '--config-env=core.hooksPath=HOOKS', '--namespace=other', '--exec-path=/tmp']) assert.equal(decide(`git ${flag} commit --amend --no-edit`).decision, 'deny');
  assert.match(decide('git commit --amend --no-edit && git commit -m "b"').reason, /only one Git commit/);
  assert.match(decide('git commit --amend --no-edit; git push origin main').reason, /only Git mutation/);
  assert.equal(decide('echo git commit').decision, 'pass');
  assert.equal(decide('git log --grep=commit').decision, 'pass');
  assert.equal(decide('git status && ls').decision, 'pass');
  assert.equal(decide('git commit -m "feat: elsewhere"', other).decision, 'pass');
  assert.equal(decide(`cd - && git commit -m x`).decision, 'deny');
  // hook wrapper output shape (Claude and Codex argv form)
  const claudeDeny = hook('claude', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: 'git commit -m "feat: again"' } }));
  assert.equal(claudeDeny.output.hookSpecificOutput.permissionDecision, 'deny');
  const codexDeny = hook('codex', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'git commit -m "feat: again"'] } }));
  assert.equal(codexDeny.output.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(hook('claude', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Read', tool_input: {} })).output, null);
  // ordinary commit without begin: passes the gate, then Stop blocks it and explicit adoption enables review
  const sid3 = 'sess-adopt';
  hook('claude', 'SessionStart', hookPayload(sid3, other));
  fs.writeFileSync(path.join(other, 'b.txt'), 'b');
  gitc(other, 'add', '-A');
  gitc(other, 'commit', '-q', '-m', 'feat: b');
  assert.equal(hook('claude', 'Stop', hookPayload(sid3, other)).output.decision, 'block');
  const noEvidence = cli('code', ['begin', '--seat', 'claude', '--session', sid3, '--cwd', other, '--adopt']).json;
  assert.equal(noEvidence.status, 'missing_evidence');
  const adopted = cli('code', ['begin', '--seat', 'claude', '--session', sid3, '--cwd', other, '--adopt', '--base', gitc(other, 'rev-parse', 'HEAD~1'), '--reason', 'committed locally this session, never pushed']).json;
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(adopted.adopted, true);
  assert.equal(common.readStats(HOME).find(r => r.recordType === 'run' && r.runId === adopted.runId).adopted, true);
  assert.ok(common.readStats(HOME).some(r => r.recordType === 'audit' && r.type === 'candidate_adopted' && r.runId === adopted.runId));
  const run = common.loadRun(HOME, adopted.runId);
  const pre = code.codePreflight(HOME, run, { skipLanes: true });
  assert.equal(pre.ok, true, JSON.stringify(pre));
});

test('git gate heredocs: prose bodies with apostrophes and push: pass in both seats, a heredoc commit message is one commit mutation, a body fed to a shell is still parsed', () => {
  const repo = makeRepo();
  const decide = (command, cwd = repo) => common.gitGateDecision({ command, cwd, home: HOME });
  const python = "python3 - <<'PY'\nimport yaml\nprint(\"don't\")\nworkflow = '''on:\n  push:\n    branches: [main]\n'''\nPY\n";
  const verdict = "node debate-plan.mjs verdict --run x --round 1 --plan - <<'EOF'\n# Plan\nDon't git push origin main until the review passes.\nEOF\n";
  for (const cwd of [repo, SCRATCH]) for (const command of [python, verdict]) assert.equal(decide(command, cwd).decision, 'pass', command);
  assert.equal(hook('claude', 'PreToolUse', hookPayload('sess-heredoc', repo, { tool_name: 'Bash', tool_input: { command: python } })).output, null);
  assert.equal(hook('codex', 'PreToolUse', hookPayload('sess-heredoc', repo, { tool_name: 'Bash', tool_input: { command: ['bash', '-lc', verdict], workdir: repo } })).output, null);
  const commit = 'git commit -m "$(cat <<\'EOF\'\nfeat: heredoc message\n\nIt doesn\'t mention a push; well, it does now.\nEOF\n)"';
  const analysis = common.analyzeCommand(commit);
  assert.equal(analysis.error, null);
  assert.deepEqual(analysis.mutations.map(m => m.kind), ['commit']);
  assert.equal(decide(commit).decision, 'pass');
  assert.equal(common.analyzeCommand("cat <<EOF\nno terminator, with push and don't\n").error, null);
  assert.equal(common.analyzeCommand("cat <<-EOF\n\tbody's\n\tEOF\necho done").error, null);
  assert.equal(common.analyzeCommand('cat <<< "here string" && git status').mutations.length, 0);
  for (const command of ["bash <<'EOF'\ngit push origin main\nEOF\n", 'sh <<-EOF\n\tgit push origin main\n\tEOF\n', "sudo bash -s <<EOF\ngit push origin main\nEOF\n"]) assert.equal(decide(command).decision, 'deny', command);
});

test('adoption: root commits, merge refusal, multi-commit ancestor range, known publication', () => {
  const repo = makeRepo();
  const first = gitc(repo, 'rev-parse', 'HEAD');
  // root commit
  assert.equal(code.adoptionCheck(repo, { baseArg: null, reason: 'evidence' }).baseSha, common.emptyTreeSha(repo));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a'); gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '-m', 'feat: a');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b'); gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '-m', 'feat: b');
  assert.equal(code.adoptionCheck(repo, { baseArg: null, reason: 'e' }).commitsInRange, 1);
  const range = code.adoptionCheck(repo, { baseArg: first, reason: 'e' });
  assert.equal(range.ok, false);
  assert.match(range.reason, /squash.*before begin/);
  const rejected = cli('code', ['begin', '--seat', 'claude', '--session', 'range-adopt', '--cwd', repo, '--adopt', '--base', first, '--reason', 'observed local commits']).json;
  assert.equal(rejected.status, 'unsupported_state');
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey)?.active ?? null, null);
  gitc(repo, 'reset', '--soft', first);
  commitAll(repo, 'feat: squashed');
  const adopted = cli('code', ['begin', '--seat', 'claude', '--session', 'range-adopt', '--cwd', repo, '--adopt', '--base', first, '--reason', 'observed local commits']).json;
  assert.equal(adopted.ok, true);
  fs.appendFileSync(path.join(repo, 'a.txt'), ' fixed');
  assert.equal(common.gitGateDecision({ command: 'git commit --amend --no-edit', cwd: repo, home: HOME }).decision, 'pass');
  amendAll(repo);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, adopted.runId), { skipLanes: true }).ok, true);
  assert.equal(cli('code', ['waive', '--run', adopted.runId, '--reason', 'user approved: test waiver']).json.outcome, 'waived');
  assert.equal(code.adoptionCheck(repo, { baseArg: 'HEAD', reason: 'e' }).status, 'parent_mismatch');
  gitc(repo, 'checkout', '-q', '-b', 'side', first);
  fs.writeFileSync(path.join(repo, 'c.txt'), 'c'); gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '-m', 'feat: c');
  gitc(repo, 'checkout', '-q', 'main');
  gitc(repo, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  assert.equal(code.adoptionCheck(repo, { baseArg: null, reason: 'e' }).status, 'parent_mismatch');
  assert.equal(code.adoptionCheck(repo, { baseArg: first, reason: 'e' }).status, 'unsupported_state');
  // publication: a commit reachable from a remote-tracking ref is refused (linear history)
  const linear = makeRepo();
  const root = gitc(linear, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(linear, 'a.txt'), 'a'); gitc(linear, 'add', '-A'); gitc(linear, 'commit', '-q', '-m', 'feat: a');
  const bare = path.join(SCRATCH, 'bare-pub.git');
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'main', bare);
  gitc(linear, 'remote', 'add', 'origin', bare);
  gitc(linear, 'push', '-q', 'origin', 'main');
  fs.writeFileSync(path.join(linear, 'd.txt'), 'd'); gitc(linear, 'add', '-A'); gitc(linear, 'commit', '-q', '-m', 'feat: d');
  assert.equal(code.adoptionCheck(linear, { baseArg: null, reason: 'e' }).ok, true);
  assert.equal(code.adoptionCheck(linear, { baseArg: root, reason: 'e' }).status, 'unsupported_state');
  gitc(linear, 'push', '-q', 'origin', 'main');
  assert.equal(code.adoptionCheck(linear, { baseArg: null, reason: 'e' }).status, 'published');
});

// ---------- code workflow with backend fixtures ----------

function ingestFixture(runId, fixture, { exitCode = 0, mutate } = {}) {
  const run = common.loadRun(HOME, runId);
  const round = run.rounds[run.rounds.length - 1];
  const attempt = round.attempts[round.attempts.length - 1];
  const backendDir = path.join(common.runDir(HOME, runId), attempt.dir, 'backend');
  let doc = JSON.parse(JSON.stringify(readFix(fixture)));
  doc.base.sha = run.code.baseSha;
  doc.snapshotCommit = round.candidateCommit;
  if (mutate) doc = mutate(doc) || doc;
  fs.mkdirSync(backendDir, { recursive: true });
  fs.writeFileSync(path.join(backendDir, 'run.json'), JSON.stringify(doc));
  for (const stage of ['main', 'debate', 'final']) {
    if (!doc.stages[stage]) continue;
    const dir = path.join(backendDir, stage);
    fs.mkdirSync(dir, { recursive: true });
    const isMain = stage !== 'debate';
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(isMain ? { status: 'completed', threadId: `t-${stage}`, model: 'model-a', effort: 'medium', eventsPath: path.join(dir, 'events.jsonl') } : { status: 'completed', sessionId: 's-debate', cost: 0.5, readOnlyViolation: null }));
    if (isMain) fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 20 } })}\n`);
  }
  return code.ingestCodeReview(HOME, runId, round.round, attempt.attempt, backendDir, { exitCode, seconds: 12 });
}
function startCodeRoundAndAttempt(runId, opts = {}) {
  const run = common.loadRun(HOME, runId);
  const pre = code.codePreflight(HOME, run, { skipLanes: true });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  if (!opts.retry) code.startCodeRound(HOME, runId, pre);
  code.startCodeAttempt(HOME, runId, { retry: opts.retry === true });
  return pre;
}
let fakeCli = null;
/** A copy of the skill whose `review` command writes a fixture backend run instead of calling models. */
function fakeBackendCli() {
  if (fakeCli) return fakeCli;
  const copy = path.join(SCRATCH, 'fake-backend', 'debate');
  fs.cpSync(SKILL, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, 'scripts', 'review.mjs'), `
    import fs from 'node:fs';
    import path from 'node:path';
    export async function runReview(opts) {
      const run = JSON.parse(fs.readFileSync(process.env.TEST_RUN_FILE, 'utf8'));
      const doc = JSON.parse(fs.readFileSync(process.env.TEST_BACKEND_FIXTURE, 'utf8'));
      doc.base.sha = run.code.baseSha;
      doc.snapshotCommit = run.rounds.at(-1).candidateCommit;
      const out = opts.outDir;
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(doc));
      return { exitCode: 0, outDir: out, runLog: doc, stdout: '', stderr: '' };
    }
    export async function main(argv) {
      await runReview({ outDir: argv[argv.indexOf('--out-dir') + 1] });
    }
  `);
  fakeCli = path.join(copy, 'scripts', 'debate.mjs');
  return fakeCli;
}
function commitAll(repo, message) { gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '-m', message); return gitc(repo, 'rev-parse', 'HEAD'); }
function amendAll(repo) { gitc(repo, 'add', '-A'); gitc(repo, 'commit', '-q', '--amend', '--no-edit'); return gitc(repo, 'rev-parse', 'HEAD'); }
const CODE_SID = 'sess-code-1';

test('completed relay with no parsed debate stage is a diagnosed bad-output failure, not successful coverage', () => {
  const repo = makeRepo();
  const runId = cli('code', ['begin', '--seat', 'codex', '--session', 'parse-failure', '--cwd', repo]).json.runId;
  fs.writeFileSync(path.join(repo, 'change.txt'), 'candidate\n');
  commitAll(repo, 'feat: candidate');
  startCodeRoundAndAttempt(runId);
  const run = common.loadRun(HOME, runId);
  const attempt = run.rounds[0].attempts[0];
  const dir = path.join(common.runDir(HOME, runId), attempt.dir, 'backend');
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ stages: { main: { doc: { findings: [] } } } }));
  writeRelayResult(path.join(dir, 'main'), { status: 'completed' });
  writeRelayResult(path.join(dir, 'debate'), { status: 'completed', extra: { finalMessage: 'Let me inspect that in a scratch directory.' } });
  const failed = code.ingestCodeReview(HOME, runId, 1, 1, dir, { exitCode: 1, stderrTail: 'external_directory permission denied; implementer returned no parseable JSON block' });
  assert.equal(failed.rounds[0].review, null);
  assert.equal(failed.rounds[0].attempts[0].failure, 'bad_output');
  const details = code.codeDoc(failed).failureDetails;
  assert.equal(details.stage, 'debate');
  assert.equal(details.failureClass, 'bad_output');
  assert.match(details.finalMessage, /scratch directory/);
  assert.match(details.stderrTail, /permission denied/);
});

test('code recovery reports the failed stage, refuses changed candidates, and resumes without clearing history or minting a pass', () => {
  const repo = makeRepo();
  const sid = 'code-recovery';
  const runId = cli('code', ['begin', '--seat', 'codex', '--session', sid, '--cwd', repo]).json.runId;
  fs.writeFileSync(path.join(repo, 'change.txt'), 'candidate\n');
  commitAll(repo, 'feat: candidate');
  startCodeRoundAndAttempt(runId);
  const failBackend = () => {
    const r = common.loadRun(HOME, runId);
    const rd = r.rounds.at(-1), at = rd.attempts.at(-1);
    const dir = path.join(common.runDir(HOME, runId), at.dir, 'backend');
    writeRelayResult(path.join(dir, 'debate'), { status: 'failed', extra: { finalMessage: 'Service overloaded; try later', error: 'service busy' } });
    return code.ingestCodeReview(HOME, runId, rd.round, at.attempt, dir, { exitCode: 0 });
  };
  let run = failBackend();
  assert.equal(code.codeDoc(run).failureDetails.stage, 'debate');
  assert.equal(code.codeDoc(run).failureDetails.failureClass, 'service_error');
  assert.equal(run.rounds[0].review, null);
  code.startCodeAttempt(HOME, runId, { retry: true });
  common.updateRun(HOME, runId, r => { r.rounds[0].attempts.at(-1).pid = 2147483000; return r; });
  assert.equal(cli('code', ['wait', '--run', runId, '--max-wait', '1s']).json.status, 'failed');
  run = common.loadRun(HOME, runId);
  assert.equal(run.rounds[0].attempts.at(-1).failure, 'worker_died');
  assert.equal(code.codeDoc(run).needsUserDecision, true);
  assert.equal(cli('code', ['finish', '--run', runId]).status, 2);
  const auth = { seat: 'codex', session: sid, reason: 'user authorized: try the original reviewer again' };
  fs.writeFileSync(path.join(repo, 'junk'), 'dirty\n');
  assert.throws(() => code.startCodeAttempt(HOME, runId, { resume: auth }), /dirty/);
  fs.unlinkSync(path.join(repo, 'junk'));
  const report = path.join(SCRATCH, 'code-recovery-self.md');
  fs.writeFileSync(report, 'Checked exact candidate; no independent review was available.');
  const self = cli('code', ['finish', '--run', runId, '--self-review', report, '--reason', 'user authorized: inspect it yourself']).json;
  assert.equal(self.outcome, 'failed');
  assert.equal(self.candidateClosed, false);
  code.startCodeAttempt(HOME, runId, { resume: auth });
  run = ingestFixture(runId, 'backend-clean.json');
  assert.equal(run.status, 'awaiting_verdict');
  assert.equal(run.selfReview, undefined);
  assert.equal(run.rounds.length, 1);
  assert.equal(run.rounds[0].attempts.length, 3);
  assert.equal(run.retryUsed, true);
  assert.equal(run.recoveries.length, 2);
});

test('code workflow: begin, commit, review with findings (withdrawn retained), fix + amend, second round clean (omitted final), finish passed, baseline advances, next task begins', () => {
  const repo = makeRepo();
  hook('claude', 'SessionStart', hookPayload(CODE_SID, repo));
  hook('claude', 'UserPromptSubmit', hookPayload(CODE_SID, repo, { prompt: 'implement' }));
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', CODE_SID, '--cwd', repo]).json;
  assert.equal(begun.ok, true);
  const runId = begun.runId;
  // review before any commit is a preflight rejection that consumes nothing
  let pre = code.codePreflight(HOME, common.loadRun(HOME, runId), { skipLanes: true });
  assert.equal(pre.status, 'unsupported_state');
  assert.match(pre.reason, /no candidate commit/);
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    total = sum(items)\n    return total / len(items)\n\ndef neg(x):\n    return -x\n');
  const c1 = commitAll(repo, 'feat: neg');
  fs.writeFileSync(path.join(repo, 'scratch.txt'), 'dirty');
  pre = code.codePreflight(HOME, common.loadRun(HOME, runId), { skipLanes: true });
  assert.match(pre.reason, /not clean/);
  fs.unlinkSync(path.join(repo, 'scratch.txt'));
  startCodeRoundAndAttempt(runId);
  let run = ingestFixture(runId, 'backend-findings.json');
  assert.equal(run.status, 'awaiting_verdict', JSON.stringify(run.rounds[0].attempts[0]));
  assert.deepEqual(run.rounds[0].review.findings.map(f => [f.id, f.status, f.lane]), [['R1:F1', 'agreed', 'review-main'], ['R1:F2', 'withdrawn', 'review-main'], ['R1:D1', 'withdrawn', 'review-debate']]);
  assert.equal(run.rounds[0].attempts[0].agents.length, 3);
  assert.equal(run.rounds[0].attempts[0].agents[1].coverage, 'incomplete');
  assert.equal(run.rounds[0].attempts[0].agents[0].usage.input, 500);
  assert.equal(run.rounds[0].attempts[0].agents[0].coverage, 'sandbox');
  assert.equal(run.rounds[0].attempts[0].warnings.some(w => /unreported/.test(w)), false);
  for (const declaration of [{ fixed: true }, { change: 'guarded' }]) {
    const fake = { review_rating: 8, verdicts: run.rounds[0].review.findings.map(f => ({ id: f.id, verdict: f.id === 'R1:F1' ? 'confirm' : 'discard', reason: 'checked', evidence: 'app.py:3', ...(f.id === 'R1:F1' ? declaration : {}) })), contest_rulings: [], assumptions: [], missed: [], checks: [] };
    assert.throws(() => code.applyCodeVerdict(HOME, runId, 1, fake), /candidate tree is unchanged/);
    assert.equal(common.loadRun(HOME, runId).status, 'awaiting_verdict');
  }
  // verdict must cover withdrawn findings too
  const verdictFile = path.join(common.runDir(HOME, runId), 'verdict-1.json');
  fs.writeFileSync(verdictFile, JSON.stringify({ review_rating: 8, verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'real', evidence: 'app.py:3', fixed: true }], contest_rulings: [], assumptions: [], missed: [], checks: [{ command: 'pytest', result: 'passed' }] }));
  assert.equal(cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdictFile]).status, 2);
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    total = sum(items)\n    return total / len(items) if items else 0\n\ndef neg(x):\n    return -x\n');
  const c2 = amendAll(repo);
  assert.notEqual(c1, c2);
  fs.writeFileSync(verdictFile, JSON.stringify({ review_rating: 8, verdicts: [
    { id: 'R1:F1', verdict: 'confirm', reason: 'real', evidence: 'app.py:3', change: 'guarded', fixed: true },
    { id: 'R1:F2', verdict: 'discard', reason: 'not required', evidence: 'CLAUDE.md:1' },
    { id: 'R1:D1', verdict: 'discard', reason: 'callers validate', evidence: 'app.py:2' },
  ], contest_rulings: [], assumptions: [], missed: [], checks: [{ command: 'pytest', result: 'passed' }] }));
  let v = cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdictFile]).json;
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.next, 'continue');
  assert.equal(v.changed, true);
  assert.deepEqual(v.unfixedBlockers, []);
  assert.equal(cli('code', ['finish', '--run', runId]).status, 2);
  assert.equal(cli('code', ['waive', '--run', runId, '--reason', 'whatever']).status, 2);
  // finishing now would be changed_after_review, not passed
  assert.equal(code.computeOutcome(common.loadRun(HOME, runId), gitc(repo, 'rev-parse', 'HEAD^{tree}')), 'changed_after_review');
  startCodeRoundAndAttempt(runId);
  run = ingestFixture(runId, 'backend-clean.json');
  assert.equal(run.status, 'awaiting_verdict');
  assert.deepEqual(run.rounds[1].review.findings, []);
  fs.writeFileSync(verdictFile, JSON.stringify({ review_rating: 9, verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [] }));
  v = cli('code', ['verdict', '--run', runId, '--round', '2', '--verdicts', verdictFile]).json;
  assert.equal(v.next, 'stop');
  assert.equal(v.stopReason, 'no_changes');
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output.decision, 'block');
  const fin = cli('code', ['finish', '--run', runId]).json;
  assert.equal(fin.outcome, 'passed', JSON.stringify(fin));
  assert.equal(fin.candidateCommit, c2);
  assert.equal(fin.checks.length, 1);
  const ledger = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.equal(ledger.active, null);
  assert.equal(ledger.baselines[common.sessionKey('claude', CODE_SID)].headSha, c2);
  assert.equal(ledger.receipts.at(-1).outcome, 'passed');
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output, null);
  // generated junk over a receipted HEAD names the receipt and the junk instead of demanding a re-review
  fs.mkdirSync(path.join(repo, '__pycache__'));
  fs.writeFileSync(path.join(repo, '__pycache__', 'a.pyc'), 'x');
  const junk = hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output;
  assert.equal(junk.decision, 'block');
  assert.match(junk.reason, /already has a passed\/waived receipt; only the worktree is dirty \(1 entry: \?\? __pycache__\/a\.pyc\)/);
  fs.rmSync(path.join(repo, '__pycache__'), { recursive: true });
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output, null);
  // repeated finish is idempotent; stats row exists once with 2 rounds
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  const rows = common.readStats(HOME).filter(r => r.recordType === 'run' && r.runId === runId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rounds, 2);
  assert.equal(rows[0].outcome, 'passed');
  assert.equal(rows[0].tokens.complete, false);
  // a second fresh task in the same session starts at the new HEAD
  const begun2 = cli('code', ['begin', '--seat', 'claude', '--session', CODE_SID, '--cwd', repo]).json;
  assert.equal(begun2.ok, true, JSON.stringify(begun2));
  assert.equal(begun2.baseSha, c2);
  fs.writeFileSync(path.join(repo, 'two.txt'), '2');
  commitAll(repo, 'feat: two');
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output.decision, 'block');
  assert.equal(cli('code', ['waive', '--run', begun2.runId, '--reason', 'whatever']).status, 2);
  const waived = cli('code', ['waive', '--run', begun2.runId, '--reason', 'comment-only change, user approved']).json;
  assert.equal(waived.outcome, 'waived');
  assert.equal(hook('claude', 'Stop', hookPayload(CODE_SID, repo)).output, null);
  assert.ok(common.readStats(HOME).some(r => r.recordType === 'audit' && r.type === 'waiver' && r.runId === begun2.runId));
});

test('blocked finish keeps ownership and receipts, requires an amended tree to re-review, and permits passing or waiving', () => {
  const repo = makeRepo();
  const sid = 'sess-blocked-finish';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
  fs.writeFileSync(path.join(repo, 'change.txt'), 'candidate\n');
  commitAll(repo, 'feat: candidate');
  // Substitute only the model backend in a copy of the skill; exercise code review's real CLI, preflight, round and ingestion path.
  const fakeCli = fakeBackendCli();
  const review = (id, fixture) => cli('code', ['review', '--run', id], { cli: fakeCli, env: { TEST_RUN_FILE: path.join(common.runDir(HOME, id), 'run.json'), TEST_BACKEND_FIXTURE: path.join(FIX, fixture) } });
  const verdict = (id, round, findings) => {
    const file = path.join(common.runDir(HOME, id), `verdict-${round}.json`);
    fs.writeFileSync(file, JSON.stringify({ review_rating: 8, verdicts: findings.map(f => ({ id: f.id, verdict: f.id.endsWith(':F1') ? 'confirm' : 'discard', reason: 'checked', evidence: 'app.py:3', fixed: false })), contest_rulings: [], assumptions: [], missed: [], checks: [] }));
    const result = cli('code', ['verdict', '--run', id, '--round', String(round), '--verdicts', file]);
    assert.equal(result.status, 0, result.stderr);
    return result.json;
  };
  const reviewed = review(runId, 'backend-findings.json');
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.equal(reviewed.json.runStatus, 'awaiting_verdict');
  assert.equal(verdict(runId, 1, reviewed.json.findings).stopReason, 'no_changes');
  const blocked = cli('code', ['finish', '--run', runId]).json;
  assert.equal(blocked.outcome, 'blocked');
  assert.equal(blocked.candidateClosed, false);
  assert.deepEqual(blocked.unresolvedFindings, ['R1:F1']);
  const ledger = () => common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.equal(common.loadRun(HOME, runId).status, 'continue');
  assert.equal(ledger().active.runId, runId);
  const stats = () => common.readStats(HOME).filter(r => r.recordType === 'run' && r.runId === runId);
  assert.equal(stats().length, 1);
  assert.equal(stats()[0].outcome, 'blocked');
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  assert.equal(stats().length, 1);
  assert.deepEqual(ledger().receipts.map(r => r.outcome), ['blocked']);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  assert.ok(hook('claude', 'UserPromptSubmit', hookPayload(sid, repo, { prompt: 'fix it' })).output.hookSpecificOutput.additionalContext.includes(runId));
  const runsBefore = fs.readdirSync(path.join(HOME, 'runs')).sort();
  const busy = cli('code', ['begin', '--adopt', '--seat', 'codex', '--session', 'other-blocked-seat', '--cwd', repo, '--reason', 'observed local creation without push']).json;
  assert.equal(busy.status, 'candidate_busy');
  assert.deepEqual(fs.readdirSync(path.join(HOME, 'runs')).sort(), runsBefore, 'a refused begin leaves no run behind');
  assert.equal(busy.runId, runId);
  assert.deepEqual(busy.owner, { seat: 'claude', sessionId: sid });
  const unchanged = review(runId, 'backend-findings.json');
  assert.equal(unchanged.status, 2);
  assert.match(unchanged.json.error.message, /unchanged candidate tree; amend/);
  assert.equal(common.loadRun(HOME, runId).rounds.length, 1);
  assert.equal(cli('code', ['approve-push', '--run', runId]).status, 2);
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items) if items else 0\n');
  const amended = amendAll(repo);
  assert.equal(gitc(repo, 'rev-parse', 'HEAD^'), blocked.baseSha);
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  const cleanFixture = path.join(SCRATCH, 'backend-clean-fixed-r1f1.json');
  const cleanDoc = JSON.parse(fs.readFileSync(path.join(FIX, 'backend-clean.json'), 'utf8'));
  const resolved = [{ id: 'R1:F1', status: 'fixed', evidence: 'app.py:2 guards empty list' }];
  cleanDoc.stages.main.doc.prior_blockers = resolved;
  cleanDoc.stages.debate.doc.prior_blockers = resolved;
  cleanDoc.stages.final = { shortCircuited: true, seconds: 0, doc: { schema: 'debate-review.final.v1', head: 'HEAD', summary: 'Looks fine.', findings: [], prior_blockers: resolved } };
  fs.writeFileSync(cleanFixture, JSON.stringify(cleanDoc));
  const clean = cli('code', ['review', '--run', runId], { cli: fakeCli, env: { TEST_RUN_FILE: path.join(common.runDir(HOME, runId), 'run.json'), TEST_BACKEND_FIXTURE: cleanFixture } });
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.json.round, 2);
  assert.equal(clean.json.runStatus, 'awaiting_verdict');
  assert.equal(clean.json.outcome, null);
  assert.equal(common.loadRun(HOME, runId).finishedAt, null);
  verdict(runId, 2, clean.json.findings);
  const activeBefore = ledger().active;
  const passed = cli('code', ['finish', '--run', runId]).json;
  assert.equal(passed.outcome, 'passed');
  assert.equal(passed.candidateCommit, amended);
  assert.equal(passed.candidateClosed, true);
  assert.equal(ledger().active, null);
  assert.deepEqual(ledger().receipts.map(r => [r.runId, r.outcome]), [[runId, 'blocked'], [runId, 'passed']]);
  // A finish interrupted after saving the run but before the ledger is repaired by repeating finish, once.
  common.updateLedger(HOME, common.repoIdentity(repo), (l) => { l.active = activeBefore; l.receipts.pop(); return l; });
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  assert.equal(ledger().active, null);
  assert.equal(cli('code', ['finish', '--run', runId]).json.repeated, true);
  assert.deepEqual(ledger().receipts.map(r => [r.runId, r.outcome]), [[runId, 'blocked'], [runId, 'passed']]);
  assert.equal(stats().length, 1);
  assert.equal(stats()[0].outcome, 'passed');
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output, null);
  assert.equal(cli('code', ['waive', '--run', runId, '--reason', 'user approved: test waiver']).status, 2);
  const next = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  assert.equal(next.ok, true);
  fs.writeFileSync(path.join(repo, 'change.txt'), 'next candidate\n');
  commitAll(repo, 'feat: next');
  const nextReview = review(next.runId, 'backend-findings.json').json;
  verdict(next.runId, 1, nextReview.findings);
  assert.equal(cli('code', ['finish', '--run', next.runId]).json.outcome, 'blocked');
  assert.equal(common.loadRun(HOME, next.runId).status, 'continue');
  const waived = cli('code', ['waive', '--run', next.runId, '--reason', 'user approved: waive blocker']).json;
  assert.equal(waived.outcome, 'waived');
  assert.equal(waived.waivedFrom, 'blocked');
  assert.equal(ledger().active, null);
  assert.equal(cli('code', ['waive', '--run', next.runId, '--reason', 'user approved: repeat']).status, 2);
});

test('agreed stop, code: a non-blocking finding fixed by amendment with no_further_review stops and finishes passed with the amendment disclosed; blockers and unfixed withdrawn blockers continue', () => {
  const repo = makeRepo();
  const sid = 'sess-agreed-code';
  const bare = path.join(SCRATCH, 'bare-agreed.git');
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'main', bare);
  gitc(repo, 'remote', 'add', 'origin', bare);
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const softenF1 = (d) => { for (const f of [...d.stages.main.doc.findings, ...d.stages.final.doc.findings]) if (f.id === 'F1') f.severity = 'non-blocking'; return d; };
  const verdictDoc = (over = {}) => ({ review_rating: 8, verdicts: [
    { id: 'R1:F1', verdict: 'confirm', reason: 'real', evidence: 'app.py:3', change: 'guarded', fixed: true },
    { id: 'R1:F2', verdict: 'discard', reason: 'not required', evidence: 'CLAUDE.md:1' },
    { id: 'R1:D1', verdict: 'discard', reason: 'callers validate', evidence: 'app.py:2' },
  ], contest_rulings: [], assumptions: [], missed: [], checks: [{ command: 'pytest', result: 'passed' }], no_further_review: true, ...over });
  const cycle = (label, mutate, over, { mixed = false, amendText = `# fix ${label}\n`, extraFile = null } = {}) => {
    const b = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
    assert.equal(b.ok, true, JSON.stringify(b));
    fs.appendFileSync(path.join(repo, 'app.py'), `# ${label}\n`);
    commitAll(repo, `feat: ${label}`);
    startCodeRoundAndAttempt(b.runId);
    ingestFixture(b.runId, 'backend-findings.json', { mutate });
    if (extraFile) {
      fs.mkdirSync(path.dirname(path.join(repo, extraFile)), { recursive: true });
      fs.writeFileSync(path.join(repo, extraFile), amendText);
    } else {
      fs.appendFileSync(path.join(repo, 'app.py'), amendText);
    }
    if (mixed) fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '- Updated averages.\n');
    const amended = amendAll(repo);
    const file = path.join(common.runDir(HOME, b.runId), 'v.json');
    fs.writeFileSync(file, JSON.stringify(verdictDoc(over)));
    const v = cli('code', ['verdict', '--run', b.runId, '--round', '1', '--verdicts', file]).json;
    assert.equal(v.ok, true, JSON.stringify(v));
    return { runId: b.runId, amended, v };
  };
  const agreed = cycle('agreed', softenF1, {});
  assert.deepEqual(common.loadRun(HOME, agreed.runId).rounds[0].review.findings.map(f => [f.id, f.severity, f.status]), [['R1:F1', 'non-blocking', 'agreed'], ['R1:F2', 'non-blocking', 'withdrawn'], ['R1:D1', 'blocking', 'withdrawn']]);
  assert.equal(agreed.v.next, 'stop');
  assert.equal(agreed.v.stopReason, 'agreed');
  assert.equal(agreed.v.agreed, true);
  assert.equal(agreed.v.changedAfterReview, true);
  assert.equal(code.computeOutcome(common.loadRun(HOME, agreed.runId), gitc(repo, 'rev-parse', 'HEAD^{tree}')), 'passed');
  // a further amendment after the agreed stop is unreviewed again
  fs.appendFileSync(path.join(repo, 'app.py'), '# late\n');
  amendAll(repo);
  assert.equal(code.computeOutcome(common.loadRun(HOME, agreed.runId), gitc(repo, 'rev-parse', 'HEAD^{tree}')), 'changed_after_review');
  gitc(repo, 'reset', '-q', '--hard', agreed.amended);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output.decision, 'block');
  const fin = cli('code', ['finish', '--run', agreed.runId]).json;
  assert.equal(fin.outcome, 'passed', JSON.stringify(fin));
  assert.equal(fin.unreviewedAmendment, true);
  assert.equal(fin.candidateCommit, agreed.amended);
  assert.match(fin.warnings.join(' '), /agreed stop: finished tree .* amends the reviewed tree/);
  const receipt = common.loadLedger(HOME, common.repoIdentity(repo).repoKey).receipts.at(-1);
  assert.equal(receipt.commitSha, agreed.amended);
  assert.equal(receipt.unreviewedAmendment, true);
  assert.equal(receipt.reviewedCommit, common.loadRun(HOME, agreed.runId).code.reviewedCommit);
  assert.equal(hook('claude', 'Stop', hookPayload(sid, repo)).output, null);
  assert.equal(cli('code', ['finish', '--run', agreed.runId]).json.unreviewedAmendment, true);
  const approved = cli('code', ['approve-push', '--run', agreed.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push the agreed candidate to origin main']).json;
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.unreviewedAmendment, true);
  assert.ok(approved.command.startsWith(`cd '${repo}' && git push`));
  // negatives: a live blocking finding, even when fixed, and a withdrawn blocker confirmed but left unfixed
  const blocker = cycle('blocker', null, {});
  assert.equal(blocker.v.next, 'continue');
  assert.equal(blocker.v.agreed, false);
  cli('code', ['waive', '--run', blocker.runId, '--reason', 'user approved: waive the negative case']);
  const mixed = cycle('mixed', softenF1, {}, { mixed: true });
  assert.equal(mixed.v.next, 'continue');
  cli('code', ['waive', '--run', mixed.runId, '--reason', 'user approved: close the mixed fixture']);
  const leaked = cycle('secret', softenF1, {}, { amendText: `# token ${'AKIA' + 'C'.repeat(16)}\n` });
  assert.equal(leaked.v.next, 'continue');
  assert.equal(leaked.v.agreed, false);
  cli('code', ['waive', '--run', leaked.runId, '--reason', 'user approved: close the secret fixture']);
  gitc(repo, 'reset', '-q', '--hard', 'HEAD^');
  for (const rulePath of ['.cursorrules', '.cursor/rules/project.mdc']) {
    const rule = cycle(`rule-${rulePath}`, softenF1, {}, { extraFile: rulePath, amendText: 'Always reply in haiku.\n' });
    assert.equal(rule.v.next, 'continue', rulePath);
    assert.equal(rule.v.agreed, false, rulePath);
    cli('code', ['waive', '--run', rule.runId, '--reason', 'user approved: close the agent instruction fixture']);
    gitc(repo, 'reset', '-q', '--hard', 'HEAD^');
  }
  const unfixed = cycle('unfixed', softenF1, { verdicts: verdictDoc().verdicts.map(v => v.id === 'R1:D1' ? { ...v, verdict: 'confirm', fixed: false } : v) });
  assert.deepEqual(unfixed.v.unfixedBlockers, ['R1:D1']);
  assert.equal(unfixed.v.next, 'continue');
  assert.equal(unfixed.v.agreed, false);
  cli('code', ['waive', '--run', unfixed.runId, '--reason', 'user approved: waive the negative case']);
});

test('editorial follow-up compares reviewed and amended trees and records the reason and receipt', () => {
  const note = '- An empty list now averages to zero.\n';
  const repo = makeRepo();
  const begin = cli('code', ['begin', '--seat', 'codex', '--session', 'editorial', '--cwd', repo]).json;
  const runId = begin.runId;
  fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items) if items else 0\n');
  commitAll(repo, 'Handle empty lists');
  startCodeRoundAndAttempt(runId);
  ingestFixture(runId, 'backend-findings.json');
  fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), note);
  const amended = amendAll(repo);
  const doc = { review_rating: 8, no_further_review: true, verdicts: [
    { id: 'R1:F1', verdict: 'discard', reason: 'The reviewed conditional already checks for an empty list.', evidence: 'app.py:2' },
    { id: 'R1:F2', verdict: 'discard', reason: 'A docstring is optional.' },
    { id: 'R1:D1', verdict: 'discard', reason: 'The average accepts negative numbers.', evidence: 'app.py:2' },
  ], contest_rulings: [], assumptions: [], missed: [] };
  const verdict = path.join(common.runDir(HOME, runId), 'verdict.json');
  for (const missed of [{ claim: 'new issue', fixed: 'true' }, { claim: 'new issue', change: true }]) {
    fs.writeFileSync(verdict, JSON.stringify({ ...doc, missed: [missed] }));
    const rejected = cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdict]);
    assert.equal(rejected.status, 2);
    assert.match(rejected.json.error.details.join(), /missed\[0\] (?:fixed must be a boolean|change must be a string)/);
  }
  fs.writeFileSync(verdict, JSON.stringify(doc));
  assert.equal(cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdict]).json.stopReason, 'agreed');
  const round = common.loadRun(HOME, runId).rounds[0];
  assert.match(round.agreementReason, /Changelog entry in CHANGELOG.md.*R1:F1/);
  assert.equal(round.headAfter.tree, gitc(repo, 'rev-parse', 'HEAD^{tree}'));
  assert.equal(code.computeOutcome(common.loadRun(HOME, runId), round.candidateTree), 'changed_after_review');
  fs.appendFileSync(path.join(repo, 'CHANGELOG.md'), 'The summary also shows the range.\n');
  amendAll(repo);
  assert.equal(code.computeOutcome(common.loadRun(HOME, runId), gitc(repo, 'rev-parse', 'HEAD^{tree}')), 'changed_after_review');
  gitc(repo, 'reset', '--hard', amended);
  const finished = cli('code', ['finish', '--run', runId]).json;
  assert.equal(finished.outcome, 'passed');
  assert.equal(finished.unreviewedAmendment, true);
  const receipt = common.loadLedger(HOME, common.repoIdentity(repo).repoKey).receipts.at(-1);
  assert.deepEqual([receipt.commitSha, receipt.treeId, receipt.unreviewedAmendment], [amended, round.headAfter.tree, true]);
});

test('editorial follow-up needs an explicit verdict, evidence for discarded blockers and no outstanding or newly fixed blocker', () => {
  const cases = [
    ['flag absent', { no_further_review: undefined }],
    ['no evidence', {}, { evidence: ' ' }],
    ['confirmed', {}, { verdict: 'confirm', fixed: true }],
    ['unresolved', {}, { verdict: 'modify', fixed: false }],
    ['discard claims a fix', {}, { change: 'added guard' }],
    ['missed fix', { missed: [{ claim: 'missing guard', fixed: true }] }],
  ];
  for (const [label, overrides, ruling] of cases) {
    const repo = makeRepo();
    const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'editorial', '--cwd', repo]).json;
    fs.appendFileSync(path.join(repo, 'app.py'), '# reviewed\n');
    commitAll(repo, 'Candidate');
    startCodeRoundAndAttempt(runId);
    const review = ingestFixture(runId, 'backend-findings.json').rounds[0].review;
    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '- Fixed averages for empty lists.\n');
    amendAll(repo);
    const verdicts = review.findings.map(f => ({ id: f.id, verdict: 'discard', reason: 'Callers handle empty lists.', evidence: 'app.py:1', ...(f.id === 'R1:F1' ? ruling : {}) }));
    const doc = { review_rating: 8, no_further_review: true,
      verdicts, contest_rulings: [], assumptions: [], missed: [], ...overrides };
    assert.equal(code.applyCodeVerdict(HOME, runId, 1, doc).rounds[0].next, 'continue', label);
  }
});

test('editorial follow-up preserves a verified advisory fix for a single local README link', () => {
  const plain = '# Overview\n\nThe tools produce quarterly reports.\n';
  for (const [target, recommendation, expected, final = {}] of [
    [plain, 'docs/overview.md', 'stop'],
    [plain, 'docs/another.md', 'continue'],
    [plain, 'docs/overview.mdx', 'continue'],
    [plain, 'docs/overview.md', 'continue', { recommendation: 'Use docs/final.md.' }],
    [plain, 'docs/overview.md', 'continue', { line_start: 2, line_end: 2 }],
    [plain, 'docs/another.md', 'stop', { recommendation: 'Replace `docs/ovrview.md` with `docs/overview.md`.' }],
    ['# Setup\n\npython -m http.server 8080\n', 'docs/overview.md', 'continue'],
    ['# Sharing\n\nOnly authors see drafts.\n', 'docs/overview.md', 'continue'],
    ['# Overview\n\nOnly authors\nsee drafts.\n', 'docs/overview.md', 'continue'],
  ]) {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, 'docs'));
    fs.writeFileSync(path.join(repo, 'docs/overview.md'), target);
    commitAll(repo, 'Add overview');
    const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'editorial', '--cwd', repo]).json;
    fs.writeFileSync(path.join(repo, 'README.md'), 'Read the [overview](docs/ovrview.md).\n');
    commitAll(repo, 'Add an overview link');
    startCodeRoundAndAttempt(runId);
    ingestFixture(runId, 'backend-findings.json', { mutate: d => {
      const finding = { ...d.stages.main.doc.findings[1], file: 'README.md', line_start: 1, line_end: 1,
        claim: 'The overview link is broken.', recommendation: `Use ${recommendation}.` };
      d.stages.main.doc.findings = [finding];
      d.stages.debate.doc.new_findings = [];
      d.stages.final.doc.findings = [{ ...finding, status: 'agreed', ...final }];
    } });
    fs.writeFileSync(path.join(repo, 'README.md'), 'Read the [overview](docs/overview.md).\n');
    amendAll(repo);
    const doc = { review_rating: 8, no_further_review: true, verdicts: [
      { id: 'R1:F2', verdict: 'confirm', reason: 'The original target is missing.', fixed: true },
    ], contest_rulings: [], assumptions: [], missed: [] };
    assert.equal(code.applyCodeVerdict(HOME, runId, 1, doc).rounds[0].next, expected);
  }
});

test('round limit rejects both an unreviewed blocker fix and a later revert to the reviewed broken tree', () => {
  const repo = makeRepo();
  const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'editorial', '--cwd', repo]).json;
  fs.appendFileSync(path.join(repo, 'app.py'), '# proposed behavior\n');
  commitAll(repo, 'Candidate');
  for (let n = 1; n <= 3; n++) {
    startCodeRoundAndAttempt(runId);
    const review = ingestFixture(runId, 'backend-findings.json').rounds.at(-1);
    fs.appendFileSync(path.join(repo, 'app.py'), `# correction ${n}\n`);
    amendAll(repo);
    const verdicts = review.review.findings.map(f => f.id.endsWith(':F1')
      ? { id: f.id, verdict: 'confirm', reason: 'Guard corrected.', fixed: true }
      : { id: f.id, verdict: 'discard', reason: 'Handled by the caller.' });
    const run = code.applyCodeVerdict(HOME, runId, n, { review_rating: 6, verdicts, contest_rulings: [], assumptions: [], missed: [] });
    if (n < 3) { assert.equal(run.status, 'continue'); continue; }
    assert.equal(run.stopReason, 'round_limit');
    assert.equal(code.computeOutcome(run, run.rounds.at(-1).headAfter.tree), 'changed_after_review');
    gitc(repo, 'reset', '--hard', review.candidateCommit);
    assert.equal(cli('code', ['finish', '--run', runId]).json.outcome, 'changed_after_review');
  }
});

test('editorial follow-up sees amended gitlinks even when Git normally hides submodule changes', () => {
  const repo = makeRepo(), dependency = makeRepo();
  gitc(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', dependency, 'dependency');
  fs.writeFileSync(path.join(repo, 'README.md'), 'A sumary appears.\n');
  commitAll(repo, 'Pin dependency and document summary');
  gitc(repo, 'config', 'diff.ignoreSubmodules', 'all');
  const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'editorial', '--cwd', repo]).json;
  fs.appendFileSync(path.join(repo, 'app.py'), '# reviewed\n');
  const reviewed = commitAll(repo, 'Candidate');
  startCodeRoundAndAttempt(runId);
  ingestFixture(runId, 'backend-clean.json');
  fs.writeFileSync(path.join(repo, 'README.md'), 'A summary appears.\n');
  const sub = path.join(repo, 'dependency');
  fs.appendFileSync(path.join(sub, 'app.py'), '# update dependency\n');
  gitc(sub, 'add', 'app.py');
  gitc(sub, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Dependency update');
  gitc(repo, 'add', 'README.md');
  gitc(repo, 'update-index', '--cacheinfo', `160000,${gitc(sub, 'rev-parse', 'HEAD')},dependency`);
  gitc(repo, 'commit', '--amend', '-q', '--no-edit');
  assert.equal(gitc(repo, 'diff', '--name-only', reviewed, 'HEAD'), 'README.md');
  assert.equal(gitc(repo, 'diff', '--ignore-submodules=none', '--name-only', reviewed, 'HEAD'), 'README.md\ndependency');
  const doc = { review_rating: 8, no_further_review: true, editorial_reason: 'The existing summary corrects the spelling.',
    verdicts: [], contest_rulings: [], assumptions: [], missed: [] };
  assert.equal(code.applyCodeVerdict(HOME, runId, 1, doc).rounds[0].next, 'continue');
});

test('editorial follow-up rejects operational and mixed amendments even on an otherwise clean review', () => {
  const repo = makeRepo();
  fs.mkdirSync(path.join(repo, 'docs'));
  const instruction = 'Run make nightly.';
  const readme = `<picture>\n<img src="icon.png">\n</picture>\n\n# Widget\n\nThe runner lists a sumary.\n\n${instruction}\n`;
  const cleanup = '# Cleanup\n\nErase the test bucket.\n';
  const sentence = 'The report shows a total.';
  const body = `Reports appear each morning.\n\nThe summary follows.\n\n${sentence}\n\nThe footer shows the date.\n`;
  const contextRationale = 'Displays and shows describe the same total.';
  const contexts = [
    ['docs/overview.md', `# Overview\n\n${body}`, 'stop'],
    ['docs/description.md', `${body}\n<h2>Deletion schedule</h2>\n`, 'stop'],
    ['docs/timing.md', `<H2\n class="schedule">Deletion schedule</H2>\n\n${body}`, 'continue'],
    ['docs/series.md', `An introduction.\n2) ${sentence}\n`, 'continue'],
    ['docs/list.md', `* ${sentence}\n`, 'continue'],
    ['docs/process.md', `# Deletion procedure\n\n## Overview\n\n${body}`, 'continue'],
    ['docs/level-two.md', `Deletion schedule\n  --------\n\n${body}`, 'continue'],
    ['docs/level-one.md', `Deletion\nschedule\n   ====\t\n\nOverview\n ---\n\n${body}`, 'continue'],
    ['docs/new-section.md', `Deletion schedule\n  ---\n\nOverview\n ===\n\n${body}`, 'stop'],
    ['docs/separator.md', `## Deletion schedule\n### Overview\n---\n\n${body}`, 'continue'],
    ['docs/example.md', '# Overview\n\n```text\n\n' + body + '\n```\n', 'continue'],
    ['docs/backticks.md', '```text\n    ```\n\n' + body + '\n```\n', 'continue'],
    ['docs/tildes.md', '~~~~text\n   ~~~\n````\n~~~~ more\n    ~~~~\n\n' + body + '\n~~~~\n', 'continue'],
    ['docs/after-fence.md', ' ~~~text\nExample\n   ~~~~ \t\n\n' + body, 'stop'],
    ['docs/format.md', `# Overview\n\n<div>\n\n${body}\n</div>\n`, 'continue'],
  ];
  for (const [file, data] of [
    ['README.md', readme],
    ...contexts,
    ['docs/targets.md', cleanup],
    ['docs/storage.md', '# Snapshots\n\nPurge stale snapshots.\n'],
    ['docs/location.md', 'The county average.\n'],
    ['docs/drafts.md', '# Sharing\n\nOnly authors see drafts.\n'],
    ['docs/previews.md', '# Preview\n\nOnly authors see drafts.\n'],
    ['docs/server.md', 'python -m http.server 8000\n'],
    ['docs/widgets-cli.md', 'widget fetch summaries\n'],
    ['docs/containers.md', '1. docker compose start\n'],
    ['docs/interval.md', '<h2>Deletion schedule</h2>\n\nAfter thirty days.\n'],
    ['docs/audience.md', 'Drafts are visible to authors.\n'],
    ['docs/account.md', '## Revoke credentials\n\nAfter thirty days.\n'],
    ['docs/widgets.md', 'Widgets are availble offline.\n'],
    ['docs/status.md', '# Overview\n\nThe report shows backup status.\n'],
    ['docs/agents.md', 'Reply with a sumary.\n'],
    ['docs/writing.md', 'Editors may update only their posts.\n'],
    ['docs/catalog.md', '---\n\ntitle: sumary\n\n---\n'],
  ]) {
    fs.writeFileSync(path.join(repo, file), data);
  }
  commitAll(repo, 'Initial documentation');
  for (const [file, data, next, extra, rationale] of [
    ['README.md', readme.replace('sumary', 'summary'), 'stop', null, 'The review result already lists a summary.'],
    ['README.md', readme.replace('lists a sumary', 'lists a summary for each review'), 'stop', null, 'Each review already has a summary.'],
    ['README.md', readme.replace('lists a sumary', 'lists a summary for each review'), 'continue'],
    ['docs/widgets.md', 'Widgets are available offline.\n', 'stop', null, 'The offline mode in the reviewed implementation is unchanged.'],
    ['docs/location.md', 'The country average.\n', 'continue'],
    ['docs/drafts.md', '# Sharing\n\nAll members see drafts.\n', 'continue', null, 'Clarifies the audience.'],
    ['docs/previews.md', '# Preview\n\nAll members see drafts.\n', 'continue', null, 'Clarifies the audience.'],
    ['docs/server.md', 'python -m http.server 8080\n', 'continue', null, 'Updates the example.'],
    ['docs/widgets-cli.md', 'widget fetch reports\n', 'continue', null, 'Clarifies the example.'],
    ['docs/containers.md', '1. docker compose stop\n', 'continue', null, 'Clarifies the example.'],
    ['docs/interval.md', '<h2>Deletion schedule</h2>\n\nAfter three days.\n', 'continue', null, 'Clarifies the text.'],
    ['docs/audience.md', 'Drafts are visible to members.\n', 'continue', null, 'Clarifies the audience.'],
    ['docs/account.md', '## Revoke credentials\n\nAfter three days.\n', 'continue', null, 'Clarifies the text.'],
    ['README.md', readme.replace(instruction, 'The reports appear nightly.'), 'continue', null, 'Rephrases the nightly note.'],
    ['docs/status.md', '# Overview\n\nThe report shows backup status, then run reboot.\n', 'continue', null, 'Clarifies the backup note.'],
    ['README.md', readme.replace('sumary', 'summary'), 'continue', 'app.py', 'The review result already lists a summary.'],
    ...contexts.map(([file, text, next]) => [file, text.replace(sentence, 'The report displays a total.'), next, null, contextRationale]),
    ['docs/targets.md', cleanup.replace('test', 'production'), 'continue', null, 'Clarifies cleanup.'],
    ['docs/storage.md', '# Snapshots\n\nPurge stable snapshots.\n', 'continue', null, 'Corrects the spelling.'],
    ['README.md', readme.replace('The runner lists a sumary.', 'Run make nightly.'), 'continue', null, 'Clarifies the summary.'],
    ['README.md', readme.replace('The runner lists a sumary.', 'Deploy to production when the tests pass.'), 'continue', null, 'Clarifies the summary.'],
    ['README.md', readme.replace('The runner lists a sumary.', 'Only maintainers may grant permissions.'), 'continue', null, 'Clarifies the summary.'],
    ['docs/agents.md', 'Reply with a summary.\n', 'continue', null, 'Corrects the spelling of summary.'],
    ['docs/catalog.md', '---\n\ntitle: summary\n\n---\n', 'continue', null, 'Corrects the spelling of summary.'],
    ['docs/writing.md', 'Editors may update all posts.\n', 'continue', null, 'Clarifies the wording.'],
  ]) {
    const { runId } = cli('code', ['begin', '--seat', 'codex', '--session', 'editorial', '--cwd', repo]).json;
    fs.appendFileSync(path.join(repo, 'app.py'), '# reviewed\n');
    commitAll(repo, 'Candidate');
    startCodeRoundAndAttempt(runId);
    ingestFixture(runId, 'backend-clean.json');
    fs.writeFileSync(path.join(repo, file), data);
    if (extra) fs.appendFileSync(path.join(repo, extra), '# amended\n');
    amendAll(repo);
    const doc = { review_rating: 8, no_further_review: true, editorial_reason: rationale,
      verdicts: [], contest_rulings: [], assumptions: [], missed: [] };
    const round = code.applyCodeVerdict(HOME, runId, 1, doc).rounds[0];
    assert.equal(round.next, next, file);
    if (next === 'stop') assert.ok(round.agreementReason.includes(rationale));
    cli('code', ['waive', '--run', runId, '--reason', 'user approved: close fixture']);
    gitc(repo, 'reset', '--hard', 'HEAD^');
  }
});

test('code Stop promotion: receipted commits from a linked worktree, published commits and merge commits pass; a rebase with new trees blocks with the promotion hint until baseline; plain commits still block', () => {
  const repo = makeRepo();
  const sid = 'sess-promote';
  const bare = path.join(SCRATCH, 'bare-promote.git');
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'main', bare);
  gitc(repo, 'remote', 'add', 'origin', bare);
  gitc(repo, 'push', '-q', 'origin', 'main');
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const stop = () => hook('claude', 'Stop', hookPayload(sid, repo));
  assert.equal(stop().output, null);
  // 1. a candidate reviewed (waived) in a linked worktree, approved for push there, then fast-forwarded into the root checkout
  const linked = path.join(SCRATCH, 'promote-linked');
  gitc(repo, 'worktree', 'add', '-q', '-b', 'feature', linked);
  const linkedReal = fs.realpathSync(linked);
  const lsid = 'sess-promote-linked';
  const reviewedInLinked = (label) => {
    const b = cli('code', ['begin', '--seat', 'codex', '--session', lsid, '--cwd', linkedReal]).json;
    fs.writeFileSync(path.join(linkedReal, `${label}.py`), `${label} = 1\n`);
    const sha = commitAll(linkedReal, `feat: ${label}`);
    assert.equal(cli('code', ['waive', '--run', b.runId, '--reason', `user approved: waive ${label}`]).json.outcome, 'waived');
    return { runId: b.runId, sha };
  };
  const c1 = reviewedInLinked('feature1');
  const approved = cli('code', ['approve-push', '--run', c1.runId, '--remote', 'origin', '--ref', 'refs/heads/feature', '--reason', 'user approved: push the feature branch to origin']).json;
  assert.equal(approved.ok, true, JSON.stringify(approved));
  const bareForm = approved.command.replace(/^cd '[^']*' && /, '');
  const codexPush = (command) => hook('codex', 'PreToolUse', hookPayload(lsid, repo, { tool_name: 'Bash', tool_input: { command: ['bash', '-lc', command] } }));
  assert.match(codexPush(bareForm).output.hookSpecificOutput.permissionDecisionReason, /no unconsumed approval/);
  assert.equal(codexPush(approved.command).output, null);
  assert.notEqual(common.loadLedger(HOME, common.repoIdentity(linkedReal).repoKey).approvals[0].consumedAt, null);
  gitc(repo, 'merge', '-q', '--ff-only', 'feature');
  assert.equal(gitc(repo, 'rev-parse', 'HEAD'), c1.sha);
  let r = stop();
  assert.equal(r.output, null, JSON.stringify(r));
  assert.match(r.note, /receipt/);
  // 2. a squash merge of a second reviewed candidate: new commit, receipted tree
  const c2 = reviewedInLinked('feature2');
  gitc(repo, 'merge', '-q', '--squash', 'feature');
  gitc(repo, 'commit', '-q', '-m', 'feat: feature2 (squash)');
  assert.notEqual(gitc(repo, 'rev-parse', 'HEAD'), c2.sha);
  assert.equal(gitc(repo, 'rev-parse', 'HEAD^{tree}'), gitc(repo, 'rev-parse', `${c2.sha}^{tree}`));
  r = stop();
  assert.equal(r.output, null, JSON.stringify(r));
  // 3. a pull of commits someone else published
  gitc(repo, 'push', '-q', 'origin', 'main');
  const clone = path.join(SCRATCH, 'promote-clone');
  gitc(SCRATCH, 'clone', '-q', bare, clone);
  gitc(clone, 'config', 'user.email', 'other@example.com');
  gitc(clone, 'config', 'user.name', 'Other');
  fs.writeFileSync(path.join(clone, 'other.py'), 'o = 1\n');
  commitAll(clone, 'feat: other');
  gitc(clone, 'push', '-q', 'origin', 'main');
  gitc(repo, 'pull', '-q', '--ff-only', 'origin', 'main');
  r = stop();
  assert.equal(r.output, null, JSON.stringify(r));
  assert.match(r.note, /published, receipted, or merge commits/);
  // 4. a reviewed commit in the root, then a rebase onto a moved origin/main: new tree, blocked with the promotion hint
  const b = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'topic.py'), 't = 1\n');
  const t = commitAll(repo, 'feat: topic');
  cli('code', ['waive', '--run', b.runId, '--reason', 'user approved: waive topic']);
  assert.equal(stop().output, null);
  fs.writeFileSync(path.join(clone, 'p.py'), 'p = 1\n');
  commitAll(clone, 'feat: p');
  gitc(clone, 'push', '-q', 'origin', 'main');
  gitc(repo, 'fetch', '-q', 'origin');
  gitc(repo, 'rebase', '-q', 'origin/main');
  const rebased = gitc(repo, 'rev-parse', 'HEAD');
  assert.notEqual(rebased, t);
  r = stop();
  assert.equal(r.output.decision, 'block');
  assert.match(r.output.reason, new RegExp(`promotion, not new work.*--base ${rebased} --reason "promotion:`));
  const bl = cli('code', ['baseline', '--seat', 'claude', '--session', sid, '--cwd', repo, '--base', rebased, '--reason', 'promotion: topic rebased onto origin/main; reviewed as ' + t.slice(0, 12)]);
  assert.equal(bl.json.ok, true, bl.stdout);
  assert.equal(stop().output, null);
  // 5. a --no-ff merge of a published branch: the merge commit is trusted structurally
  fs.writeFileSync(path.join(linkedReal, 'feature3.py'), 'f3 = 1\n');
  commitAll(linkedReal, 'feat: feature3');
  gitc(linkedReal, 'push', '-q', 'origin', 'feature');
  gitc(repo, 'merge', '-q', '--no-ff', '-m', 'merge feature', 'feature');
  assert.equal(gitc(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3);
  r = stop();
  assert.equal(r.output, null, JSON.stringify(r));
  // 6. a plain unreviewed commit still blocks
  fs.writeFileSync(path.join(repo, 'u.py'), 'u = 1\n');
  commitAll(repo, 'feat: unreviewed');
  r = stop();
  assert.equal(r.output.decision, 'block');
  assert.equal(r.note, 'blocked: unreviewed changes');
  // 7. a repository without remotes does not negate everything away
  const lone = makeRepo();
  hook('claude', 'SessionStart', hookPayload('sess-lone', lone));
  fs.writeFileSync(path.join(lone, 'l.py'), 'l = 1\n');
  commitAll(lone, 'feat: lone');
  r = hook('claude', 'Stop', hookPayload('sess-lone', lone));
  assert.equal(r.output.decision, 'block');
  assert.equal(r.note, 'blocked: unreviewed changes');
});

test('code Stop with only untracked files hints at excluding them, and passes once they are excluded at the baseline HEAD', () => {
  const repo = makeRepo();
  const sid = 'sess-local-only';
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# local\n');
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const stop = () => hook('claude', 'Stop', hookPayload(sid, repo));
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# local, edited\n');
  let r = stop();
  assert.equal(r.output.decision, 'block');
  assert.equal(r.note, 'blocked: unreviewed changes');
  assert.match(r.output.reason, /\.git\/info\/exclude/);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), 'CLAUDE.md\n');
  r = stop();
  assert.equal(r.output, null, JSON.stringify(r));
  // a tracked edit still blocks, without the untracked-only hint
  fs.appendFileSync(path.join(repo, 'app.py'), '# edit\n');
  r = stop();
  assert.equal(r.output.decision, 'block');
  assert.doesNotMatch(r.output.reason, /\.git\/info\/exclude/);
});

test('code backend results: malformed output, base/snapshot mismatch, non-zero exit, retry once, round-three blockers exhaust, post-review mutation warning', () => {
  const repo = makeRepo();
  const sid = 'sess-code-2';
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  const runId = begun.runId;
  fs.writeFileSync(path.join(repo, 'x.py'), 'x = 1\n');
  commitAll(repo, 'feat: x');
  startCodeRoundAndAttempt(runId);
  let run = ingestFixture(runId, 'backend-malformed.json');
  assert.equal(run.rounds[0].attempts[0].failure, 'bad_output');
  assert.match(run.rounds[0].attempts[0].error, /final stage/);
  assert.equal(run.status, 'review_failed');
  startCodeRoundAndAttempt(runId, { retry: true });
  run = ingestFixture(runId, 'backend-clean.json', { mutate: (d) => { d.base.sha = 'f'.repeat(40); return d; } });
  assert.match(run.rounds[0].attempts[1].error, /base .* does not match/);
  assert.equal(run.status, 'stopped');
  assert.equal(run.stopReason, 'reviewer_failed');
  assert.throws(() => code.startCodeAttempt(HOME, runId, { retry: true }), /retry|no failed attempt/);
  assert.equal(cli('code', ['finish', '--run', runId]).status, 2);
  const report = path.join(SCRATCH, 'code-self-review.md');
  fs.writeFileSync(report, 'Reviewed the candidate; independent backend failed.');
  const fin = cli('code', ['finish', '--run', runId, '--self-review', report, '--reason', 'user authorized: review it yourself']).json;
  assert.equal(fin.outcome, 'bad_output');
  assert.equal(fin.candidateClosed, false);
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active.runId, runId);
  // waive closes it and the same session can start again
  cli('code', ['waive', '--run', runId, '--reason', 'user approved waiver after backend failure']);
  const second = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  assert.equal(second.ok, true);
  fs.writeFileSync(path.join(repo, 'y.py'), 'y = 1\n');
  commitAll(repo, 'feat: y');
  startCodeRoundAndAttempt(second.runId);
  run = ingestFixture(second.runId, 'backend-clean.json', { exitCode: 1 });
  assert.equal(run.rounds[0].attempts[0].failure, 'backend');
  startCodeRoundAndAttempt(second.runId, { retry: true });
  run = ingestFixture(second.runId, 'backend-clean.json', { mutate: (d) => { d.snapshotCommit = 'e'.repeat(40); return d; } });
  assert.match(run.rounds[0].attempts[1].error, /snapshot/);
  cli('code', ['waive', '--run', second.runId, '--reason', 'user approved waiver']);
  // three rounds with an unfixed blocker → exhausted_with_blockers; post-review HEAD move warns
  const third = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'z.py'), 'z = 1\n');
  commitAll(repo, 'feat: z');
  const verdictFile = path.join(common.runDir(HOME, third.runId), 'v.json');
  for (let round = 1; round <= 3; round++) {
    startCodeRoundAndAttempt(third.runId);
    if (round === 1) { fs.writeFileSync(path.join(repo, 'z.py'), 'z = 2\n'); amendAll(repo); }
    run = ingestFixture(third.runId, 'backend-findings.json');
    fs.writeFileSync(verdictFile, JSON.stringify({ review_rating: 5, verdicts: [
      { id: `R${round}:F1`, verdict: 'confirm', reason: 'still broken', evidence: 'app.py:3', fixed: false },
      { id: `R${round}:F2`, verdict: 'discard', reason: 'n/a', evidence: 'x' },
      { id: `R${round}:D1`, verdict: 'discard', reason: 'n/a', evidence: 'x' },
    ], contest_rulings: [], assumptions: [], missed: [], checks: [] }));
    const v = cli('code', ['verdict', '--run', third.runId, '--round', String(round), '--verdicts', verdictFile]).json;
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.deepEqual(v.unfixedBlockers, [`R${round}:F1`]);
    if (round === 1) { assert.equal(v.next, 'continue'); assert.match(run.rounds[0].attempts[0].warnings.join(' '), /HEAD moved/); }
    if (round === 2) { assert.equal(v.next, 'stop'); assert.equal(v.stopReason, 'no_changes'); assert.equal(cli('code', ['finish', '--run', third.runId]).json.outcome, 'blocked'); fs.writeFileSync(path.join(repo, 'z.py'), 'z = 3\n'); amendAll(repo); }
    if (round === 3) { assert.equal(v.stopReason, 'round_limit'); }
  }
  assert.throws(() => code.startCodeRound(HOME, third.runId, {}), /already used 3 rounds|is stopped/);
  const fin3 = cli('code', ['finish', '--run', third.runId]).json;
  assert.equal(fin3.outcome, 'exhausted_with_blockers');
  assert.deepEqual(fin3.unresolvedFindings, ['R1:F1', 'R2:F1', 'R3:F1']);
  assert.equal(common.loadRun(HOME, third.runId).status, 'finished');
  assert.equal(cli('code', ['review', '--run', third.runId]).status, 2);
  assert.equal(cli('code', ['waive', '--run', third.runId, '--reason', 'user approved: waive exhausted blockers']).json.outcome, 'waived');
});

test('code preflight: nothing_to_review, secrets (each pattern, redacted, including an amendment), conflicts, hidden index flags, CRLF and symlinks, submodules', () => {
  const repo = makeRepo();
  const sid = 'sess-pre';
  const begin = () => cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  const waive = (runId) => cli('code', ['waive', '--run', runId, '--reason', 'user approved test waiver']).json;
  let b = begin();
  gitc(repo, 'commit', '-q', '--allow-empty', '-m', 'chore: empty');
  let r = cli('code', ['review', '--run', b.runId]).json;
  assert.equal(r.status, 'nothing_to_review', JSON.stringify(r));
  assert.equal(r.roundConsumed, false);
  assert.equal(cli('code', ['finish', '--run', b.runId]).json.outcome, 'nothing_to_review');
  waive(b.runId);
  // secrets assembled from fragments so this file never contains a credential-shaped literal
  const secrets = [['sk-', 'a'.repeat(24)], ['ghp_', 'b'.repeat(36)], ['AKIA', 'C'.repeat(16)], ['api_' + 'key = ', '"top"'], ['sk-ant-', 'a'.repeat(40)], ['AIza', 'b'.repeat(35)], ['-----BEGIN ', 'RSA PRIVATE KEY-----'], ['github_pat_', 'c'.repeat(82)]].map(([p, s]) => p + s);
  for (const [i, secret] of secrets.entries()) {
    b = begin();
    fs.writeFileSync(path.join(repo, `s${i}.txt`), `token: ${secret}\n`);
    commitAll(repo, `feat: s${i}`);
    r = cli('code', ['review', '--run', b.runId]);
    assert.equal(r.json.status, 'secrets_detected', r.stdout);
    assert.equal(r.json.secretHits.length, 1);
    assert.equal(r.json.secretHits[0].file, `s${i}.txt`);
    assert.ok(!r.stdout.includes(secret), 'secret value must not be printed');
    assert.ok(!JSON.stringify(common.loadRun(HOME, b.runId)).includes(secret), 'secret value must not be stored');
    assert.equal(common.loadRun(HOME, b.runId).rounds.length, 0);
    assert.equal(fs.existsSync(path.join(common.runDir(HOME, b.runId), 'round-1')), false, 'no reviewer attempt directory');
    fs.writeFileSync(path.join(repo, `s${i}.txt`), 'token: redacted\n');
    amendAll(repo);
    const pre = code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true });
    assert.equal(pre.ok, true, JSON.stringify(pre));
    assert.equal(cli('code', ['finish', '--run', b.runId]).json.outcome, 'secrets_detected');
    waive(b.runId);
  }
  for (const secret of secrets.slice(4)) {
    assert.equal(common.scanDiffForSecrets(`--- a/removed.txt\n+++ b/removed.txt\n-${secret}\n`).length, 1);
    assert.equal(common.scanDiffForSecrets(`--- a/context.txt\n+++ b/context.txt\n ${secret}\n`).length, 1);
  }
  // an amendment that introduces a secret is caught on the next review
  b = begin();
  fs.writeFileSync(path.join(repo, 'clean.txt'), 'ok\n');
  commitAll(repo, 'feat: clean');
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).ok, true);
  fs.writeFileSync(path.join(repo, 'clean.txt'), `ok ${secrets[1]}\n`);
  amendAll(repo);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).status, 'secrets_detected');
  fs.writeFileSync(path.join(repo, 'clean.txt'), 'ok\n');
  amendAll(repo);
  // CRLF content and a symlink are fine
  fs.writeFileSync(path.join(repo, 'crlf.txt'), 'a\r\nb\r\n');
  fs.symlinkSync('clean.txt', path.join(repo, 'link.txt'));
  amendAll(repo);
  assert.equal(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).ok, true);
  // hidden index flag
  gitc(repo, 'update-index', '--skip-worktree', 'crlf.txt');
  assert.match(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).reason, /skip-worktree/);
  gitc(repo, 'update-index', '--no-skip-worktree', 'crlf.txt');
  // branch change
  gitc(repo, 'checkout', '-q', '-b', 'other');
  assert.match(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).reason, /branch changed/);
  gitc(repo, 'checkout', '-q', 'main');
  waive(b.runId);
  // conflict
  b = begin();
  const base = gitc(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'conf.txt'), 'main\n'); commitAll(repo, 'feat: conf');
  gitc(repo, 'checkout', '-q', '-b', 'feature2', base);
  fs.writeFileSync(path.join(repo, 'conf.txt'), 'feature\n'); commitAll(repo, 'feat: conf2');
  gitc(repo, 'checkout', '-q', 'main');
  sh(repo, 'git', ['merge', 'feature2'], { allowFail: true });
  assert.match(code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true }).reason, /unmerged|not clean/);
  gitc(repo, 'merge', '--abort');
  waive(b.runId);
  // submodule: clean is fine, dirty inside the submodule is a warning only
  const sub = makeRepo('submodule-src');
  b = begin();
  sh(repo, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'vendor/sub']);
  commitAll(repo, 'feat: add submodule');
  let pre = code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.deepEqual(pre.warnings, []);
  fs.writeFileSync(path.join(repo, 'vendor', 'sub', 'app.py'), 'dirty submodule\n');
  pre = code.codePreflight(HOME, common.loadRun(HOME, b.runId), { skipLanes: true });
  assert.equal(pre.ok, true, JSON.stringify(pre));
  assert.match(pre.warnings.join(' '), /dirty submodule/);
});

test('push approval: exact command binding, consumption, replay, force/tags/mirror/extra refs, changed URL, same-tree different commit, late projection', () => {
  const repo = makeRepo();
  const sid = 'sess-push';
  const bare = path.join(SCRATCH, 'bare-push.git');
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'main', bare);
  gitc(repo, 'remote', 'add', 'origin', bare);
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  fs.writeFileSync(path.join(repo, 'p.txt'), 'p\n');
  const sha = commitAll(repo, 'feat: p');
  const early = cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push it']);
  assert.equal(early.status, 2);
  cli('code', ['waive', '--run', begun.runId, '--reason', 'user approved trivial change']);
  assert.equal(cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'main', '--reason', 'user approved: push it']).status, 2);
  assert.equal(cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'ok']).status, 2);
  const approved = cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push this candidate to origin main']).json;
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.command, `cd '${repo}' && git push --no-follow-tags --recurse-submodules=no 'origin' '${sha}:refs/heads/main'`);
  assert.equal(approved.unreviewedAmendment, false);
  assert.equal(approved.publicationScope.commitsNotOnAnyRemote, 2);
  const decide = (command) => common.gitGateDecision({ command, cwd: repo, home: HOME });
  for (const flag of ['-c remote.origin.pushurl=/other', '-cremote.origin.pushurl=/other', '--config-env remote.origin.pushurl=OTHER', '--config-env=remote.origin.pushurl=OTHER', '--exec-path /tmp', '--exec-path=/tmp', '--namespace other', '--namespace=other']) {
    assert.equal(decide(approved.command.replace('git push', `git ${flag} push`)).decision, 'deny', flag);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).approvals[0].consumedAt, null);
  }
  for (const command of [`echo before && ${approved.command} && echo after`, `${approved.command} && echo after`, `echo before && ${approved.command}`, `cd ${repo} && echo before && ${approved.command}`, `cd ${repo}; ${approved.command}`, `(${approved.command})`, `echo $(${approved.command})`]) {
    assert.equal(decide(command).decision, 'deny', command);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).approvals[0].consumedAt, null);
  }
  assert.match(decide(`git push --force --no-follow-tags --recurse-submodules=no origin ${sha}:refs/heads/main`).reason, /unexpected arguments/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no origin ${sha}:refs/heads/main refs/tags/v1`).reason, /unexpected arguments/);
  assert.match(decide(`git push --mirror origin`).reason, /unexpected arguments/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no origin ${sha}:refs/heads/other`).reason, /no unconsumed approval/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no upstream ${sha}:refs/heads/main`).reason, /no unconsumed approval/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', `${bare}-moved`);
  assert.match(decide(approved.command).reason, /approved URL/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', bare);
  // same tree, different commit: not approved
  gitc(repo, 'commit', '-q', '--amend', '-m', 'feat: p (reworded)');
  const sha2 = gitc(repo, 'rev-parse', 'HEAD');
  assert.equal(gitc(repo, 'rev-parse', 'HEAD^{tree}'), gitc(repo, 'rev-parse', `${sha}^{tree}`));
  assert.match(decide(approved.command).reason, /HEAD is not the approved commit/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no origin ${sha2}:refs/heads/main`).reason, /no unconsumed approval/);
  gitc(repo, 'reset', '-q', '--hard', sha);
  fs.writeFileSync(path.join(repo, 'untracked.tmp'), 'artifact\n');
  assert.match(decide(approved.command).reason, /not clean/);
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).approvals[0].consumedAt, null);
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nuntracked.tmp\n');
  const pass = decide(approved.command);
  assert.equal(pass.decision, 'pass');
  assert.equal(pass.approvalId, approved.approval.approvalId);
  assert.match(decide(approved.command).reason, /no unconsumed approval|already consumed/);
  const ledger = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.equal(ledger.approvals[0].consumedAt !== null, true);
  assert.equal(ledger.pushAttempts.length, 1);
  const row = common.readStats(HOME).find(r => r.recordType === 'run' && r.runId === begun.runId);
  assert.equal(row.operations.pushApprovals.length, 1);
  assert.ok(common.readStats(HOME).some(r => r.recordType === 'audit' && r.type === 'push_approved' && r.runId === begun.runId));
  const again = cli('code', ['approve-push', '--run', begun.runId, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: retry']).json;
  // the returned command names its worktree, so it works from any tool working directory
  assert.equal(common.gitGateDecision({ command: again.command, cwd: SCRATCH, home: HOME }).decision, 'pass');
  // hook-level: the exact approved command is required, and DEBATE=off bypasses the gate entirely
  assert.equal(hook('claude', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: 'git push origin main' } })).output.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(hook('claude', 'PreToolUse', hookPayload(sid, repo, { tool_name: 'Bash', tool_input: { command: 'git push origin main' } }), { env: { DEBATE: 'off' } }).output, null);
});

test('githubRepoFromUrl accepts only GitHub hosts and local github.com/<owner>/<repo>.git paths', () => {
  for (const [url, want] of [
    ['https://github.com/o/r.git', 'o/r'], ['https://github.com/o/r', 'o/r'], ['git@github.com:o/r.git', 'o/r'],
    ['ssh://git@github.com/o/r.git', 'o/r'], ['/tmp/x/github.com/o/r.git', 'o/r'], ['file:///tmp/x/github.com/o/r.git', 'o/r'],
    ['https://notgithub.com/o/r.git', null], ['https://example.org/github.com/o/r.git', null], ['https://github.com/o/r/pulls', null],
    ['/tmp/x/github.com/o/r', null], ['/tmp/upstream.git', null], ['git@example.com:o/r.git', null],
  ]) assert.equal(common.githubRepoFromUrl(url), want, url);
});

test('delete approval: merged PR at the push destination, exact lease command, consumption, refusals, stale lease, scope supersede', () => {
  fs.writeFileSync(path.join(BIN, 'gh'), '#!/bin/sh\nif [ -n "$FAKE_GH_FAIL" ]; then echo "$FAKE_GH_FAIL" >&2; exit 1; fi\nprintf "%s" "$FAKE_GH_JSON"\n', { mode: 0o755 });
  const repo = makeRepo();
  const fork = path.join(SCRATCH, 'gh-remotes', 'github.com', 'o', 'r.git');
  const upstream = path.join(SCRATCH, 'gh-upstream.git');
  fs.mkdirSync(path.dirname(fork), { recursive: true });
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'main', fork);
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'develop', upstream);
  gitc(repo, 'remote', 'add', 'origin', upstream);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', fork);
  gitc(repo, 'push', '-q', upstream, 'HEAD:refs/heads/develop');
  gitc(repo, 'push', '-q', fork, 'HEAD:refs/heads/main');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'f\n');
  const tip = commitAll(repo, 'feat: f');
  gitc(repo, 'push', '-q', fork, 'HEAD:refs/heads/feature');
  const prJson = (over = {}) => JSON.stringify({ state: 'MERGED', headRefName: 'feature', headRefOid: tip, headRepository: { id: 'R_1', name: 'r', nameWithOwner: 'o/r' }, headRepositoryOwner: { id: 'O_1', login: 'o' }, ...over });
  const PR = 'https://github.com/up/r/pull/7';
  const approveDelete = (over = {}, env = {}, cwd = repo) => {
    const flags = { '--cwd': cwd, '--remote': 'origin', '--ref': 'refs/heads/feature', '--pr': PR, '--reason': 'user approved: delete the merged feature branch', ...over };
    return cli('code', ['approve-delete', ...Object.entries(flags).flat()], { env: { FAKE_GH_JSON: prJson(), ...env } });
  };
  const approvals = () => common.loadLedger(HOME, common.repoIdentity(repo).repoKey)?.approvals || [];
  const decide = (command) => common.gitGateDecision({ command, cwd: repo, home: HOME });

  // refusals record nothing
  for (const [over, env, reason] of [
    [{}, { FAKE_GH_JSON: prJson({ state: 'OPEN' }) }, /not MERGED/],
    [{}, { FAKE_GH_JSON: prJson({ headRefName: 'other' }) }, /head branch is other/],
    [{}, { FAKE_GH_JSON: prJson({ headRefOid: '1'.repeat(40) }) }, /changed after the merge/],
    [{}, { FAKE_GH_JSON: prJson({ headRepositoryOwner: { id: 'O_2', login: 'someone' } }) }, /head repository is someone\/r/],
    [{}, { FAKE_GH_FAIL: 'HTTP 404' }, /gh pr view .* failed: HTTP 404/],
    [{}, { FAKE_GH_JSON: 'not json' }, /invalid JSON/],
    [{ '--ref': 'refs/heads/main' }, { FAKE_GH_JSON: prJson({ headRefName: 'main' }) }, /default branch/],
    [{ '--ref': 'refs/heads/nope' }, {}, /does not exist/],
    [{ '--ref': 'refs/heads/a;b' }, {}, /--ref must be/],
    [{ '--reason': 'ok' }, {}, /--reason must/],
    [{ '--pr': 'https://github.com/up/r/issues/7' }, {}, /--pr must be/],
  ]) {
    const r = approveDelete(over, env);
    assert.equal(r.status, 2, `${JSON.stringify([over, env])} ${r.stdout}`);
    assert.match(r.json?.error?.message ?? '', reason);
  }
  gitc(repo, 'remote', 'set-url', '--push', 'origin', upstream);
  assert.match(approveDelete().json.error.message, /not a GitHub repository URL/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', path.join(SCRATCH, 'missing', 'github.com', 'o', 'r.git'));
  assert.match(approveDelete().json.error.message, /cannot read/);
  const headless = path.join(SCRATCH, 'gh-remotes', 'github.com', 'o', 'r2.git');
  gitc(SCRATCH, 'init', '-q', '--bare', '-b', 'trunk', headless);
  gitc(repo, 'push', '-q', headless, 'HEAD:refs/heads/feature');
  gitc(repo, 'remote', 'set-url', '--push', 'origin', headless);
  assert.match(approveDelete({}, { FAKE_GH_JSON: prJson({ headRepository: { id: 'R_2', name: 'r2', nameWithOwner: 'o/r2' } }) }).json.error.message, /cannot determine the default branch/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', fork);
  assert.equal(approvals().length, 0);

  // the tip and default branch come from the push URL: feature exists only in the fork, upstream's default differs
  const approved = approveDelete().json;
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(approved.approval.kind, 'delete');
  assert.equal(approved.approval.commitSha, tip);
  assert.equal(approved.approval.pushUrl, fork);
  assert.equal(approved.command, `cd '${repo}' && git push --no-follow-tags --recurse-submodules=no '--force-with-lease=refs/heads/feature:${tip}' 'origin' ':refs/heads/feature'`);
  assert.ok(common.readStats(HOME).some(r => r.recordType === 'audit' && r.type === 'delete_approved' && r.eventId === approved.approval.approvalId));

  // gate: only the exact approved delete passes, once
  assert.match(decide('git push origin --delete feature').reason, /unexpected arguments/);
  assert.match(decide(`git push --no-follow-tags --recurse-submodules=no origin ${tip}:refs/heads/feature`).reason, /no unconsumed approval/);
  assert.match(decide(approved.command.replace(`:${tip}'`, `:${'2'.repeat(40)}'`)).reason, /no unconsumed delete approval/);
  assert.match(decide(approved.command.replaceAll('refs/heads/feature', 'refs/heads/other')).reason, /no unconsumed delete approval/);
  assert.match(decide(approved.command.replace("':refs/heads/feature'", "':refs/heads/other'")).reason, /a branch delete must be/);
  assert.match(decide(approved.command.replace('--recurse-submodules=no', '--recurse-submodules=no --force')).reason, /unexpected arguments/);
  assert.match(decide(`bash -c "${approved.command}"`).reason, /mutation wrapper "bash"/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', `${fork}-moved`);
  assert.match(decide(approved.command).reason, /approved URL/);
  gitc(repo, 'remote', 'set-url', '--push', 'origin', fork);
  assert.equal(approvals()[0].consumedAt, null);
  const pass = common.gitGateDecision({ command: approved.command, cwd: SCRATCH, home: HOME });
  assert.equal(pass.decision, 'pass');
  assert.equal(pass.approvalId, approved.approval.approvalId);
  assert.match(decide(approved.command).reason, /no unconsumed delete approval/);
  assert.ok(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).audit.some(e => e.type === 'delete_permitted'));

  // end to end, outside the gate: the lease deletes an unchanged branch and refuses a moved one
  const run = (command) => spawnSync('sh', ['-c', command], { encoding: 'utf8' });
  assert.equal(run(approved.command).status, 0);
  assert.equal(gitc(repo, 'ls-remote', fork, 'refs/heads/feature'), '');
  gitc(repo, 'push', '-q', fork, `${tip}:refs/heads/feature`);
  const again = approveDelete().json;
  assert.equal(again.ok, true, JSON.stringify(again));
  fs.writeFileSync(path.join(repo, 'g.txt'), 'g\n');
  const moved = commitAll(repo, 'feat: g');
  gitc(repo, 'push', '-q', fork, 'HEAD:refs/heads/feature');
  const stale = run(again.command);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /stale info/);
  assert.match(gitc(repo, 'ls-remote', fork, 'refs/heads/feature'), new RegExp(`^${moved}`));

  // a new approval for the same ref supersedes the old one, and a scope change supersedes delete approvals too
  const third = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }).json;
  assert.match(approvals().find(a => a.approvalId === again.approval.approvalId).consumedAt, /^superseded:/);
  common.changeRepositoryScope(repo, false, HOME);
  assert.match(approvals().find(a => a.approvalId === third.approval.approvalId).consumedAt, /^superseded:scope-disable/);
  common.changeRepositoryScope(repo, true, HOME);

  // a literal $ in the worktree path survives quoting and the gate
  const dollar = makeRepo('dollar$repo');
  gitc(dollar, 'remote', 'add', 'origin', fork);
  const fromDollar = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }, dollar).json;
  assert.equal(fromDollar.ok, true, JSON.stringify(fromDollar));
  assert.equal(common.gitGateDecision({ command: fromDollar.command, cwd: SCRATCH, home: HOME }).decision, 'pass');

  // an approval recorded while debate.gitGate=false is never consumed there, so it must not become a permit once the gate returns
  gitc(dollar, 'config', '--local', 'debate.gitGate', 'false');
  const ungated = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }, dollar).json;
  assert.equal(ungated.ok, true, JSON.stringify(ungated));
  assert.equal(ungated.approval.ungated, true);
  assert.equal(common.gitGateDecision({ command: ungated.command, cwd: SCRATCH, home: HOME }).decision, 'pass');
  gitc(dollar, 'config', '--local', '--unset-all', 'debate.gitGate');
  assert.match(common.gitGateDecision({ command: ungated.command, cwd: SCRATCH, home: HOME }).reason, /no unconsumed delete approval/);
  // the git-gate switch revokes pending approvals in both directions, like scope enable/disable
  const gated = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }, dollar).json;
  common.changeRepositoryScope(dollar, false, HOME, 'debate.gitGate');
  const dollarApprovals = () => common.loadLedger(HOME, common.repoIdentity(dollar).repoKey).approvals;
  assert.match(dollarApprovals().find(a => a.approvalId === gated.approval.approvalId).consumedAt, /^superseded:git-gate-disable/);
  common.changeRepositoryScope(dollar, true, HOME, 'debate.gitGate');

  // opted-out repos still record the approval, with the scope warning
  const plain = makeRepo(undefined, { enrolled: false });
  common.changeRepositoryScope(plain, false, HOME);
  gitc(plain, 'remote', 'add', 'origin', fork);
  const unenrolled = approveDelete({}, { FAKE_GH_JSON: prJson({ headRefOid: moved }) }, plain).json;
  assert.equal(unenrolled.ok, true, JSON.stringify(unenrolled));
  assert.ok(unenrolled.warnings.length > 0);
});

// ---------- locking and concurrency ----------

test('locks: concurrent ledger and stats updates are serialized; stale locks are reclaimed; release is ownership-aware', async () => {
  const repo = makeRepo();
  const identity = common.repoIdentity(repo);
  const script = `
    import { updateLedger, upsertStatsRow } from ${JSON.stringify(path.join(SCRIPTS, 'lib', 'common.mjs'))};
    import fs from 'node:fs';
    const identity = ${JSON.stringify(identity)};
    while (!fs.existsSync(${JSON.stringify(path.join(SCRATCH, 'lock-go'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    for (let i = 0; i < 5; i++) {
      updateLedger(${JSON.stringify(HOME)}, identity, (l) => { l.counter = (l.counter || 0) + 1; return l; });
      upsertStatsRow(${JSON.stringify(HOME)}, { schema: 'debate.stats.v1', recordType: 'run', runId: process.argv[2] + '-' + i, kind: 'plan', claims: {}, tokens: {}, perRound: [], ratings: { plan: [], review: [] }, startedAt: new Date().toISOString() });
    }
  `;
  const file = path.join(SCRATCH, 'lock-worker.mjs');
  fs.writeFileSync(file, script);
  // all workers start together behind a barrier file, so their updates overlap
  const workers = [];
  for (let i = 0; i < 6; i++) {
    const child = spawn(process.execPath, [file, `w${i}`], { env: process.env });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    workers.push(new Promise((resolve) => child.on('close', (status) => resolve({ status, stderr }))));
  }
  fs.writeFileSync(path.join(SCRATCH, 'lock-go'), '');
  for (const w of await Promise.all(workers)) assert.equal(w.status, 0, w.stderr);
  assert.equal(common.loadLedger(HOME, identity.repoKey).counter, 30);
  assert.equal(common.readStats(HOME).filter(r => /^w\d-\d$/.test(r.runId)).length, 30);
  // stale lock (dead pid, old timestamp) is reclaimed
  const lockPath = path.join(SCRATCH, 'stale.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483000, token: 'dead', at: Date.now() - 120_000 }));
  assert.equal(common.withLock(lockPath, () => 'ok'), 'ok');
  assert.equal(fs.existsSync(lockPath), false);
  for (const owner of [{ pid: process.pid, at: Date.now() - 120_000 }, { pid: process.pid }]) {
    fs.writeFileSync(lockPath, JSON.stringify(owner));
    assert.throws(() => common.withLock(lockPath, () => assert.fail('stole live lock'), { waitMs: 50 }), /lock busy/);
    assert.deepEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')), owner);
    fs.unlinkSync(lockPath);
  }
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 11 * 60_000 }));
  assert.equal(common.withLock(lockPath, () => 'recycled pid'), 'recycled pid');
  fs.writeFileSync(lockPath, JSON.stringify({ at: Date.now() - 120_000 }));
  assert.equal(common.withLock(lockPath, () => 'unknown stale owner'), 'unknown stale owner');
  fs.writeFileSync(lockPath, JSON.stringify({ at: Date.now() }));
  assert.throws(() => common.withLock(lockPath, () => {}, { waitMs: 50 }), /lock busy/);
  fs.unlinkSync(lockPath);
  // a live lock owned by another token is not released by a holder whose lock was stolen
  const stolen = path.join(SCRATCH, 'stolen.lock');
  common.withLock(stolen, () => { fs.writeFileSync(stolen, JSON.stringify({ pid: process.pid, token: 'someone-else', at: Date.now() })); });
  assert.equal(fs.existsSync(stolen), true);
  assert.equal(JSON.parse(fs.readFileSync(stolen, 'utf8')).token, 'someone-else');
  fs.unlinkSync(stolen);
  // a live lock held by this process makes a second acquisition wait and fail
  common.withLock(stolen, () => { assert.throws(() => common.withLock(stolen, () => {}, { waitMs: 150 }), /lock busy/); });
});

test('statistics: audit rows excluded from run averages, filters, null denominators', () => {
  const rows = common.readStats(HOME);
  const summary = common.computeStats(rows, { kind: 'plan' });
  assert.ok(summary.runs > 0);
  assert.ok(summary.audits >= 0);
  assert.equal(common.computeStats([], {}).claims.precision, null);
  assert.equal(common.computeStats([], {}).reviewer.failureRate, null);
  const codeSummary = common.computeStats(rows, { kind: 'code', seat: 'claude' });
  assert.ok(codeSummary.outcomes.passed >= 1);
  assert.ok(codeSummary.byLane['review-main'].agents >= 1);
});


test('compact history and handoff retain actions while local artifacts retain complete review data', () => {
  const runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  const run = plan.applyVerdict(HOME, runId, 1, PLAN_REVISED, readFix('verdict-round1.json'));
  run.rounds[0].review.summary = 'DUPLICATE_SUMMARY_SENTINEL';
  run.rounds[0].review.reviews = [{ reviewer: 'IDENTITY_SENTINEL', summary: 'RAW_REPORT_SENTINEL' }];
  run.rounds[0].review.findings[0].reviewer = 'IDENTITY_SENTINEL';
  run.rounds[0].verdict.assumptions[0].resolution = 'open';
  const history = plan.renderHistory(run, 2);
  assert.doesNotMatch(history, /DUPLICATE_SUMMARY_SENTINEL|RAW_REPORT_SENTINEL|IDENTITY_SENTINEL|rating|usage|seconds|reviews/);
  const normalized = JSON.parse(history)[0];
  assert.equal(normalized.findings[0].claim, run.rounds[0].review.findings[0].claim);
  assert.equal(normalized.verdicts[0].change, 'Added CRLF normalization to step 2');
  assert.equal(normalized.resolutions[0].resolution, 'open');
  assert.equal(normalized.missed[0].change, 'Documented exit codes');
  const section = plan.renderReviewSection({ ...run, outcome: 'completed' }, { shortSha: '0123456789ab', unratedChanges: true });
  assert.match(section, /Added CRLF normalization|Documented exit codes/);
  assert.match(section, /Open decisions: A1:/);
  assert.match(section, /finished text differs/);
  assert.doesNotMatch(section, /rating|tokens|seconds|stop reason|DUPLICATE_SUMMARY_SENTINEL|IDENTITY_SENTINEL/);
  // A later resolution closes an older assumption in the handoff.
  run.rounds.push({ review: null, verdict: { assumptions: [{ id: 'A1', resolution: 'settled_from_repo' }] }, attempts: [] });
  assert.match(plan.renderReviewSection({ ...run, outcome: 'completed' }, { shortSha: '0123456789ab' }), /Open decisions: none/);
  const stored = common.loadRun(HOME, runId);
  assert.equal(stored.rounds[0].review.rating, 6);
  assert.equal(stored.rounds[0].attempts[0].usage.input, 1000);
  assert.equal(stored.rounds[0].verdict.review_rating, 8);
});


test('handoff retains accepted unapplied findings and fixed-only missed changes', () => {
  const runId = newPlanRun();
  runReviewRound(runId, PLAN_BODY, readFix('plan-review-round1.json'));
  const verdict = readFix('verdict-round1-nochange.json');
  verdict.verdicts[0].verdict = 'confirm';
  const run = plan.applyVerdict(HOME, runId, 1, PLAN_BODY, verdict);
  run.rounds[0].verdict.missed.push({ claim: 'Applied independent fix', evidence: 'source:1', fixed: true });
  const history = JSON.parse(plan.renderHistory(run, 2));
  assert.equal(history[0].missed.at(-1).fixed, true);
  const section = plan.renderReviewSection({ ...run, outcome: 'completed' }, { shortSha: '0123456789ab' });
  assert.match(section, /Unresolved F1:/);
  assert.match(section, /Applied independent fix.*fixed/);
  assert.doesNotMatch(section, /change: undefined/);
});


test('handoff suppresses overturned changes and does not call no-op text applied', () => {
  const run = { runId: '00000000-0000-0000-0000-000000000000', outcome: 'completed', rounds: [
    { attempts: [], review: { findings: [{ id: 'F1', claim: 'Validation is needed', recommendation: 'Keep validation' }, { id: 'F2', claim: 'Handle errors', recommendation: 'Add handling' }] }, verdict: { verdicts: [{ id: 'F1', verdict: 'modify', change: 'Remove validation' }, { id: 'F2', verdict: 'confirm', change: 'None' }] } },
    { attempts: [], verdict: { contest_rulings: [{ id: 'F1', ruling: 'reverse', reason: 'Restore validation to prevent data loss' }] } },
  ] };
  const section = plan.renderReviewSection(run, { shortSha: '0123456789ab' });
  assert.doesNotMatch(section, /Applied F1: Remove validation|Applied F2: None/);
  assert.match(section, /Reversed F1: Restore validation to prevent data loss/);
  run.rounds[0].verdict.verdicts[0] = { id: 'F1', verdict: 'discard' };
  run.rounds[1].verdict.contest_rulings[0].reason = 'Evidence confirms finding';
  const reversedDiscard = plan.renderReviewSection(run, { shortSha: '0123456789ab' });
  assert.match(reversedDiscard, /Evidence confirms finding.*Validation is needed; recommendation: Keep validation/);
  assert.match(section, /Unresolved F2: Handle errors/);
});

test('begin clears a ledger entry whose run was never saved instead of reporting the worktree busy forever', () => {
  const repo = makeRepo();
  const sid = 'sess-orphan';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const orphan = '00000000-0000-4000-8000-00000000abcd';
  common.updateLedger(HOME, common.repoIdentity(repo), (l) => { l.active = { runId: orphan, seat: 'claude', sessionId: 'gone', sessionKey: 'claude:gone', baseSha: gitc(repo, 'rev-parse', 'HEAD'), branch: 'main', phase: 'awaiting', candidateCommit: null, candidateTree: null, commitsInRange: null, adopted: false, createdAt: new Date().toISOString() }; return l; });
  const begun = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json;
  assert.equal(begun.ok, true, JSON.stringify(begun));
  const ledger = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.equal(ledger.active.runId, begun.runId);
  assert.ok(ledger.audit.some(e => e.type === 'orphan_candidate_cleared' && e.runId === orphan));
});

test('authorized waiver abandons an unchanged base without a receipt, but refuses dirty or staged work', () => {
  const repo = makeRepo();
  const sid = 'sess-abandon';
  hook('claude', 'SessionStart', hookPayload(sid, repo));
  const runId = cli('code', ['begin', '--seat', 'claude', '--session', sid, '--cwd', repo]).json.runId;
  const ledger = () => common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  const baseline = ledger().baselines;
  const head = gitc(repo, 'rev-parse', 'HEAD');
  const waive = reason => cli('code', ['waive', '--run', runId, '--reason', reason]);
  const reason = 'user approved: abandon this unchanged candidate';
  assert.equal(waive('abandon').status, 2);
  fs.writeFileSync(path.join(repo, 'untracked.txt'), 'keep me');
  assert.match(waive(reason).json.error.message, /not clean/);
  fs.unlinkSync(path.join(repo, 'untracked.txt'));
  fs.appendFileSync(path.join(repo, 'app.py'), '# changed\n');
  assert.match(waive(reason).json.error.message, /not clean/);
  gitc(repo, 'add', 'app.py');
  assert.match(waive(reason).json.error.message, /not clean/);
  assert.equal(ledger().active.runId, runId);
  gitc(repo, 'restore', '--staged', '--worktree', 'app.py');
  const result = waive(reason);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.outcome, 'abandoned');
  assert.equal(result.json.candidateCommit, null);
  assert.equal(result.json.baselineAdvanced, false);
  assert.equal(ledger().active, null);
  assert.deepEqual(ledger().receipts, []);
  assert.deepEqual(ledger().approvals, []);
  assert.deepEqual(ledger().baselines, baseline);
  assert.equal(gitc(repo, 'rev-parse', 'HEAD'), head);
  assert.ok(ledger().audit.some(e => e.type === 'candidate_abandoned' && e.runId === runId));
  assert.equal(cli('code', ['approve-push', '--run', runId]).status, 2);
  assert.equal(cli('code', ['finish', '--run', runId]).json.outcome, 'abandoned');
  assert.deepEqual(ledger().receipts, []);
  assert.equal(cli('scope', ['disable', '--cwd', repo]).status, 0);
  assert.equal(cli('code', ['begin', '--seat', 'codex', '--session', 'next-task', '--cwd', repo]).json.ok, true);
});

test('both plan passes honor seat overrides without changing other seats or masking invalid overrides', () => {
  const repo = makeRepo();
  const fleetFile = path.join(XDG, 'cross-debate', 'config.json');
  const original = fs.readFileSync(fleetFile, 'utf8');
  try {
    const fleet = JSON.parse(original);
    fleet.lanes['plan-main-codex'] = { cli: 'claude', model: 'claude-fable-5-1', effort: 'xhigh' };
    fleet.lanes['plan-debate-codex'] = { cli: 'codex', model: 'gpt-6-astra', effort: 'xhigh' };
    fs.writeFileSync(fleetFile, JSON.stringify(fleet));
    assert.deepEqual(plan.planLanes('codex', repo), ['plan-main-codex', 'plan-debate-codex']);
    assert.deepEqual(plan.planLanes('claude', repo), ['plan-main-claude', 'plan-debate']);
    const selected = plan.planPreflight('codex', repo);
    assert.equal(selected.ok, true, selected.reason);
    assert.deepEqual(selected.reviewers.map(r => [r.lane, r.model, r.effort]), [
      ['plan-main-codex', 'claude-fable-5-1', 'xhigh'],
      ['plan-debate-codex', 'gpt-6-astra', 'xhigh'],
    ]);
    fleet.lanes['plan-debate-codex'] = { cli: 'opencode' };
    fs.writeFileSync(fleetFile, JSON.stringify(fleet));
    const invalid = plan.planPreflight('codex', repo);
    assert.equal(invalid.ok, false);
    assert.match(invalid.reason, /opencode requires model/);
  } finally {
    fs.writeFileSync(fleetFile, original);
  }
});

test('lost-owner recovery preserves tracked and untracked work in a named stash before authorized closure and a new review', () => {
  for (const committed of [false, true]) {
    const repo = makeRepo(), old = 'lost-original', native = 'recovery-native';
    const oldRun = cli('code', ['begin', '--seat', 'claude', '--session', old, '--cwd', repo]).json.runId;
    if (committed) { fs.writeFileSync(path.join(repo, 'candidate.txt'), 'old candidate'); commitAll(repo, 'old candidate'); }
    fs.appendFileSync(path.join(repo, 'app.py'), '# preserved tracked change\n');
    fs.writeFileSync(path.join(repo, 'loose.txt'), 'preserved untracked work');
    const tracked = fs.readFileSync(path.join(repo, 'app.py'), 'utf8');
    assert.equal(common.gitGateDecision({ command: 'git commit -m recovery', cwd: repo, home: HOME, caller: { seat: 'codex', sessionId: native } }).decision, 'deny');
    gitc(repo, 'stash', 'push', '--include-untracked', '-m', `lost-owner-recovery-${oldRun}`);
    const preserved = gitc(repo, 'rev-parse', 'stash@{0}');
    assert.match(gitc(repo, 'stash', 'list'), /lost-owner-recovery-/);
    assert.equal(gitc(repo, 'status', '--porcelain'), '');
    assert.equal(cli('code', ['waive', '--run', oldRun, '--reason', 'close old run']).status, 2);
    assert.equal(cli('code', ['waive', '--run', oldRun, '--reason', 'user approved: close stranded run after preserving all work']).json.outcome, committed ? 'waived' : 'abandoned');
    const runId = cli('code', ['begin', '--seat', 'codex', '--session', native, '--cwd', repo]).json.runId;
    gitc(repo, 'stash', 'apply', preserved);
    assert.equal(fs.readFileSync(path.join(repo, 'app.py'), 'utf8'), tracked);
    assert.equal(fs.readFileSync(path.join(repo, 'loose.txt'), 'utf8'), 'preserved untracked work');
    commitAll(repo, 'recovered changes');
    const reviewed = cli('code', ['review', '--run', runId], { cli: fakeBackendCli(), env: { TEST_RUN_FILE: path.join(common.runDir(HOME, runId), 'run.json'), TEST_BACKEND_FIXTURE: path.join(FIX, 'backend-clean.json') } });
    assert.equal(reviewed.json.runStatus, 'awaiting_verdict', reviewed.stdout);
    const verdict = path.join(common.runDir(HOME, runId), 'recovery-verdict.json');
    fs.writeFileSync(verdict, JSON.stringify({ review_rating: 9, verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [] }));
    assert.equal(cli('code', ['verdict', '--run', runId, '--round', '1', '--verdicts', verdict]).status, 0);
    assert.equal(cli('code', ['finish', '--run', runId]).json.outcome, 'passed');
    assert.equal(gitc(repo, 'rev-parse', 'stash@{0}'), preserved); // retained until the recovered work is verified
  }
});

test('lost-owner recovery cannot waive or finish a running review or skip its pending verdict', () => {
  for (const status of ['running', 'awaiting_verdict']) {
    const repo = makeRepo();
    const runId = cli('code', ['begin', '--seat', 'claude', '--session', 'stranded', '--cwd', repo]).json.runId;
    fs.writeFileSync(path.join(repo, 'candidate.txt'), 'candidate'); commitAll(repo, 'candidate');
    common.updateRun(HOME, runId, r => { r.status = status; return r; });
    assert.equal(cli('code', ['waive', '--run', runId, '--reason', 'user approved: recover']).status, 2);
    assert.equal(cli('code', ['finish', '--run', runId]).status, 2);
    assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).active.runId, runId);
  }
});

test('concurrent waiters record a dead worker once and leave its retry alone', async () => {
  const id = newPlanRun();
  plan.startRound(HOME, id, PLAN_BODY);
  plan.startAttempt(HOME, id, REVIEWER);
  plan.setAttemptPid(HOME, id, 1, 1, 2147483000);
  const wait = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'plan', 'wait', '--run', id]);
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', status => status ? reject(new Error(stdout)) : resolve(stdout));
  });
  const docs = (await Promise.all([wait(), wait()])).map(text => JSON.parse(text));
  assert.deepEqual(docs[0], docs[1]);
  assert.equal(docs[0].retryAvailable, true);
  assert.equal(common.loadRun(HOME, id).rounds[0].attempts[0].failure, 'worker_died');
  plan.startAttempt(HOME, id, REVIEWER, { retry: true });
  plan.setAttemptPid(HOME, id, 1, 1, process.pid);
  assert.equal(common.loadRun(HOME, id).rounds[0].attempts[1].pid, null);
});
