// Native mode: the agent starts the reviewers and hands their answers back with `native submit`. Offline and hermetic.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeFakeBin, writeCrossDebateConfig } from './helpers/fake-cli.mjs';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'cross-agent-review', 'scripts');
const CLI = path.join(SCRIPTS, 'debate.mjs');
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-native-')));
const XDG = path.join(SCRATCH, 'xdg');
const HOME = path.join(SCRATCH, 'debate-home');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(name)) delete process.env[name];
Object.assign(process.env, { HOME: path.join(SCRATCH, 'user'), DEBATE_HOME: HOME, XDG_CONFIG_HOME: XDG, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', DEBATE_CODEX_ISOLATE: '0' });
fs.mkdirSync(process.env.HOME, { recursive: true });
// The background codex answers from $FAKE_CODEX and logs that it ran; claude must never start.
const CODEX_LOG = path.join(SCRATCH, 'codex.log');
const BIN = makeFakeBin(SCRATCH, {
  claude: `#!/bin/sh\necho ran >> "${SCRATCH}/claude.log"\nexit 99\n`,
  codex: `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('codex-cli 0.99.0'); process.exit(0); }
fs.readFileSync(0); fs.appendFileSync(${JSON.stringify(CODEX_LOG)}, 'ran\\n');
fs.writeFileSync(process.argv[process.argv.indexOf('-o') + 1], fs.readFileSync(process.env.FAKE_CODEX, 'utf8'));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
`,
});
process.env.PATH = `${BIN}:/usr/bin:/bin`;

const common = await import(path.join(SCRIPTS, 'lib', 'common.mjs'));
const native = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'native.mjs'));
const { handleHook } = await import(path.join(SCRIPTS, 'hooks.mjs'));
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const LANES = { lead: { cli: 'claude', model: 'opus' }, challenger: { cli: 'codex' } };
const NATIVE_ON = { ...LANES, options: { nativeReviewers: true } };
beforeEach(() => { writeCrossDebateConfig(XDG, NATIVE_ON); fs.rmSync(CODEX_LOG, { force: true }); });

const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const run = (args, { input = '', env = {} } = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: SCRATCH, input, encoding: 'utf8', env: { ...process.env, ...env } });
const ok = (args, options) => { const r = run(args, options); assert.equal(r.status, 0, `${args.join(' ')}\n${r.stdout}${r.stderr}`); return JSON.parse(r.stdout); };
const refused = (args, pattern, options) => { const r = run(args, options); assert.notEqual(r.status, 0, r.stdout); assert.match(r.stdout + r.stderr, pattern); };
const fence = doc => `Here is my review.\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;
const submit = (request, { provider = request.provider, model = request.model === 'provider default' ? 'some-model' : request.model, extra = [] } = {}) =>
  ['native', 'submit', '--request', request.id, '--provider', provider, '--model', model, '--answer', '-', ...extra];
const answer = (request, doc, options = {}) => ok(submit(request, options), { input: typeof doc === 'string' ? doc : fence(doc) });
const wait = (kind, id, max = '20s') => run([kind, 'wait', '--run', id, '--max-wait', max, '--compact']);
const waitDoc = (kind, id, max) => { const r = wait(kind, id, max); assert.ok(r.stdout, r.stderr); return JSON.parse(r.stdout); };

function makeRepo(name, branch = 'main') {
  const dir = path.join(SCRATCH, name);
  git(SCRATCH, 'init', '-q', '-b', branch, dir);
  for (const [key, value] of [['user.email', 't@example.com'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(dir, 'config', key, value);
  commit(dir, 'app.js', 'export const value = 1;\n');
  return dir;
}
function commit(dir, file, text) { fs.writeFileSync(path.join(dir, file), text); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', `feat: ${file}`); return git(dir, 'rev-parse', 'HEAD'); }

const PLAN = '# Plan\n\nChange the value in app.js to 2.\n';
const planReview = (round = 1) => ({
  schema: 'debate-plan.review.v1', round, plan_rating: 8, summary: 'Fine',
  findings: [{ id: 'F1', severity: 'non-blocking', axis: 'verification', confidence: 0.8, where: 'plan', claim: 'No test', evidence: 'app.js:1', recommendation: 'Add one' }],
  assumptions: [], contests: [],
});
const planVerdict = ids => ({ review_rating: 8, verdicts: ids.map(id => ({ id, verdict: 'discard', reason: 'Trivial change', evidence: 'app.js:1' })), contest_rulings: [], assumptions: [], missed: [] });
function startPlan(repo, extra = ['--native'], options = {}) {
  const file = path.join(SCRATCH, `${path.basename(repo)}-plan.md`);
  fs.writeFileSync(file, PLAN);
  return { file, args: ['plan', 'review', '--seat', 'opencode', '--session', `s-${path.basename(repo)}`, '--cwd', repo, '--new', '--plan', file, ...extra], options };
}
const beginPlan = (repo, extra, options) => { const { file, args } = startPlan(repo, extra, options); return { file, ...ok(args, options) }; };

const FINDING = { file: 'app.js', line_start: 1, line_end: 1, severity: 'non-blocking', claim: 'The value has no test' };
const codeDocs = {
  main: { schema: 'debate-review.findings.v1', verdict: 'approve', summary: 'ok', findings: [{ id: 'F1', axis: 'tests', confidence: 0.9, evidence: 'app.js:1', ...FINDING }] },
  debate: { schema: 'debate-review.debate.v1', verdicts: [{ id: 'F1', verdict: 'refute', evidence: 'app.js:1', reasoning: 'Covered' }], new_findings: [] },
  final: { schema: 'debate-review.final.v1', verdict: 'approve', summary: 'ok', findings: [{ id: 'F1', status: 'contested', ...FINDING }] },
};
function beginCode(repo, session = 's-code') {
  const { runId } = ok(['code', 'begin', '--seat', 'claude', '--session', session, '--cwd', repo]);
  commit(repo, 'app.js', 'export const value = 2;\n');
  return runId;
}
/** Answers requests until the round is reviewed; returns every request seen. */
function answerAll(kind, id, docs, onRequest = () => {}) {
  const seen = [];
  for (let i = 0; i < 12; i++) {
    const doc = waitDoc(kind, id);
    if (!doc.nativeRequests) return { seen, doc };
    for (const request of doc.nativeRequests.filter(r => r.new)) { seen.push(request); onRequest(request); answer(request, docs[request.role] ?? docs); }
  }
  assert.fail('the review never finished');
}
const areas = repo => [...fs.readdirSync(repo), ...(fs.statSync(path.join(repo, '.git')).isDirectory() ? fs.readdirSync(path.join(repo, '.git')) : [])].filter(name => name.startsWith('.debate-native-'));

test('a plan review finishes through native submit; the receipt says the agent carried the answers', () => {
  const repo = makeRepo('plan-flow');
  const { runId, file } = beginPlan(repo);
  const doc = waitDoc('plan', runId);
  assert.deepEqual(doc.nativeRequests.map(({ new: isNew, role, provider, model }) => [isNew, role, provider, model]).sort(), [[true, 'primary', 'codex', 'provider default'], [true, 'secondary-1', 'claude', 'opus']]);
  for (const { id, task } of doc.nativeRequests) {
    const brief = task.match(/Read the whole brief at (\S+) and/)[1];
    assert.ok(task.includes(id) && task.includes(`Review the directory ${repo}:`), task);
    assert.ok(brief.startsWith(path.join(repo, '.git') + path.sep), 'readable without leaving the project');
    assert.match(fs.readFileSync(brief, 'utf8'), /Change the value in app\.js to 2/);
  }
  assert.equal(git(repo, 'status', '--porcelain', '--ignored'), '');
  const again = waitDoc('plan', runId, '2s');
  assert.deepEqual(again.nativeRequests.map(r => r.new), [false, false], 'a second wait waits, and repeats them only as already handed out');
  for (const request of doc.nativeRequests) answer(request, planReview());
  const reviewed = waitDoc('plan', runId);
  assert.equal(reviewed.status, 'completed', JSON.stringify(reviewed));
  assert.ok(reviewed.warnings.some(w => /started by the agent, which carried the answer; not an isolated reviewer/.test(w)), JSON.stringify(reviewed.warnings));
  assert.deepEqual(areas(repo), []);
  const verdicts = path.join(SCRATCH, 'plan-flow-verdicts.json');
  fs.writeFileSync(verdicts, JSON.stringify(planVerdict(reviewed.findings.map(f => f.id))));
  ok(['plan', 'verdict', '--run', runId, '--round', '1', '--plan', file, '--verdicts', verdicts]);
  ok(['plan', 'finish', '--run', runId]);
  const { receipt } = common.loadRun(HOME, runId).plan;
  assert.equal(receipt.transport, 'native', JSON.stringify(receipt));
  assert.deepEqual(receipt.nativeReviewers.map(r => [r.stage, r.requestedProvider, r.requestedModel, r.provider, r.model]).sort(), [['primary', 'codex', null, 'codex', 'some-model'], ['secondary-1', 'claude', 'opus', 'claude', 'opus']]);
  assert.match(fs.readFileSync(file, 'utf8'), /those reviews were not isolated/);
  assert.equal(fs.existsSync(path.join(SCRATCH, 'claude.log')), false);
});

test('every code review stage finishes through native submit, in a snapshot inside the project, also with a diff too large to inline', () => {
  writeCrossDebateConfig(XDG, { ...NATIVE_ON, options: { ...NATIVE_ON.options, codeReviewJudge: true } });
  const repo = makeRepo('code-flow');
  const runId = beginCode(repo);
  ok(['code', 'review', '--run', runId, '--native'], { env: { DEBATE_INLINE_INPUT_BYTES: '0' } });
  const { seen, doc: reviewed } = answerAll('code', runId, codeDocs, ({ task }) => {
    const [, brief] = task.match(/Read the whole brief at (\S+) and/);
    const [, dir] = task.match(/Review the directory (\S+): /);
    assert.ok(dir.startsWith(path.join(repo, '.git') + path.sep), dir);
    const named = [...new Set(fs.readFileSync(brief, 'utf8').match(/\.debate-review\/[\w.-]+\w/g) ?? [])];
    assert.ok(named.length, 'the brief points to input files');
    assert.ok(named.some(name => fs.existsSync(path.join(dir, name))), `none of ${named} is in ${dir}`);
    assert.match(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), /value = 2/);
  });
  assert.deepEqual(seen.map(r => [r.role, r.provider]), [['main', 'claude'], ['debate', 'codex'], ['final', 'claude']]);
  assert.equal(reviewed.status, 'completed', JSON.stringify(reviewed));
  assert.deepEqual(reviewed.agents.map(a => a.transport), ['native', 'native', 'native']);
  assert.deepEqual(areas(repo), []);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  const verdicts = path.join(SCRATCH, 'code-flow-verdicts.json');
  fs.writeFileSync(verdicts, JSON.stringify({ review_rating: 8, verdicts: reviewed.findings.map(({ id }) => ({ id, verdict: 'discard', reason: 'Trivial', evidence: 'app.js:1' })), contest_rulings: [], assumptions: [], missed: [] }));
  ok(['code', 'verdict', '--run', runId, '--round', '1', '--verdicts', verdicts]);
  const finished = ok(['code', 'finish', '--run', runId]);
  assert.deepEqual([finished.outcome, finished.transport], ['passed', 'native'], JSON.stringify(finished));
  const { receipts: [receipt] } = common.loadLedger(HOME, common.repoIdentity(repo).repoKey);
  assert.deepEqual([receipt.transport, receipt.nativeReviewers.length], ['native', 3]);
  const push = ['code', 'approve-push', '--run', runId, '--remote', 'origin', '--ref', 'refs/heads/main'];
  git(repo, 'remote', 'add', 'origin', repo);
  refused(push, /reason/);
  assert.equal(ok([...push, '--reason', 'user approved: push it']).transport, 'native', 'the push request says how it was reviewed');
});

test('a reviewer of code that edits the checkout, not just its snapshot, voids the review', () => {
  const repo = makeRepo('code-edits');
  const runId = beginCode(repo, 's-edits');
  ok(['code', 'review', '--run', runId, '--native']);
  const { nativeRequests: [main] } = waitDoc('code', runId);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 3;\n');
  answer(main, codeDocs.main);
  const doc = waitDoc('code', runId);
  assert.equal(doc.status, 'failed', JSON.stringify(doc));
  assert.equal(doc.failureDetails.failureClass, 'read_only_violation');
});

test('a reviewer that commits its edits or switches the branch voids the review, although Git reports no changed files', () => {
  const edit = dir => { fs.writeFileSync(path.join(dir, 'app.js'), 'export const value = 4;\n'); git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qam', 'fix: by the reviewer'); };
  const snapshot = request => request.task.match(/Review the directory (.+?): resolve/)[1];
  for (const [name, kind, act] of [
    ['plan-commit', 'plan', (request, repo) => edit(repo)],
    ['plan-switch', 'plan', (request, repo) => git(repo, 'switch', '-q', '-c', 'elsewhere')],
    ['snapshot-commit', 'code', request => edit(snapshot(request))],
  ]) {
    const repo = makeRepo(name);
    const runId = kind === 'plan' ? beginPlan(repo).runId : beginCode(repo, `s-${name}`);
    if (kind === 'code') ok(['code', 'review', '--run', runId, '--native']);
    const { nativeRequests } = waitDoc(kind, runId);
    act(nativeRequests[0], repo);
    assert.equal(git(kind === 'code' ? snapshot(nativeRequests[0]) : repo, 'status', '--porcelain', '-uno'), '');
    for (const request of nativeRequests) answer(request, kind === 'code' ? codeDocs.main : planReview());
    const doc = waitDoc(kind, runId);
    assert.equal(doc.failureDetails?.failureClass, 'read_only_violation', `${name}: ${JSON.stringify(doc)}`.slice(0, 600));
  }
});

test('a reviewer that edited files and is then reported as failed still voids the review, and no background one hides it', () => {
  const repo = makeRepo('failed-edits');
  const { runId } = beginPlan(repo);
  const { nativeRequests: [first, second] } = waitDoc('plan', runId);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 3;\n');
  ok(['native', 'submit', '--request', first.id, '--failed', 'it stopped without an answer']);
  answer(second, planReview());
  const doc = waitDoc('plan', runId);
  assert.equal(doc.status, 'failed', JSON.stringify(doc));
  assert.equal(doc.failureDetails.failureClass, 'read_only_violation');
  assert.equal(fs.existsSync(CODEX_LOG) || fs.existsSync(path.join(SCRATCH, 'claude.log')), false, 'no background reviewer started');
});

test('the printed submit command takes the answer from a file and survives any shell', () => {
  const model = 'opus[1m]';
  writeCrossDebateConfig(XDG, { ...NATIVE_ON, lead: { cli: 'claude', model } });
  const { runId } = beginPlan(makeRepo('submit-command'));
  const { nativeRequests, nativeNext } = waitDoc('plan', runId), folders = new Set();
  assert.match(nativeNext, /file tool.*never through a heredoc/);
  for (const request of nativeRequests) {
    const [, file] = request.submit.match(/--answer '([^']+)'$/);
    assert.ok(!file.startsWith(SCRATCH + path.sep + 'submit-command'), file);
    folders.add(path.dirname(file));
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700, 'other users of this computer cannot read the answer');
    fs.writeFileSync(file, fence(planReview()));
    if (request.provider === 'claude') assert.match(request.submit, /--model 'opus\[1m\]' /);
    const r = spawnSync(fs.existsSync('/bin/zsh') ? '/bin/zsh' : 'sh', ['-c', request.submit.replace('<model it ran>', 'some-model')], { cwd: SCRATCH, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(file), false, 'an accepted answer file is removed');
  }
  assert.equal(waitDoc('plan', runId).status, 'completed');
  assert.deepEqual([...folders].filter(dir => fs.existsSync(dir)), [], 'their folder goes with the run');
});

test('a waived candidate and a later push of its commit still say that a native reviewer was used', () => {
  const repo = makeRepo('waived');
  git(repo, 'remote', 'add', 'origin', repo);
  const runId = beginCode(repo, 's-waived');
  ok(['code', 'review', '--run', runId, '--native']);
  const { doc } = answerAll('code', runId, codeDocs);
  const verdicts = path.join(SCRATCH, 'waived-verdicts.json');
  fs.writeFileSync(verdicts, JSON.stringify({ review_rating: 8, verdicts: doc.findings.map(({ id }) => ({ id, verdict: 'discard', reason: 'Trivial', evidence: 'app.js:1' })), contest_rulings: [], assumptions: [], missed: [] }));
  ok(['code', 'verdict', '--run', runId, '--round', '1', '--verdicts', verdicts]);
  const waive = id => ok(['code', 'waive', '--run', id, '--reason', 'user approved: skip the rest']);
  assert.equal(waive(runId).transport, 'native');
  assert.equal(common.loadLedger(HOME, common.repoIdentity(repo).repoKey).receipts[0].transport, 'native');
  const first = git(repo, 'rev-parse', 'HEAD');
  const next = ok(['code', 'begin', '--seat', 'claude', '--session', 's-waived', '--cwd', repo]).runId;
  commit(repo, 'app.js', 'export const value = 4;\n');
  assert.equal(waive(next).transport, undefined, 'this commit had no review');
  const push = ok(['code', 'approve-push', '--run', next, '--remote', 'origin', '--ref', 'refs/heads/main', '--reason', 'user approved: push it']);
  assert.deepEqual([push.transport, push.nativeCommits], ['native', [first]]);
});

test('in a linked worktree the review files stay inside the worktree and out of its status', () => {
  const main = makeRepo('linked-main');
  const repo = path.join(SCRATCH, 'linked');
  git(main, 'worktree', 'add', '-q', '-b', 'topic', repo);
  const { runId } = beginPlan(repo);
  const { nativeRequests } = waitDoc('plan', runId);
  assert.ok(nativeRequests[0].task.match(/brief at (\S+) and/)[1].startsWith(repo + path.sep));
  assert.equal(git(repo, 'status', '--porcelain'), '');
  for (const request of nativeRequests) answer(request, planReview());
  assert.equal(waitDoc('plan', runId).status, 'completed');
  assert.deepEqual(areas(repo), []);
});

test('submit refuses reused, unknown and expired requests, other identities, malformed answers and files inside the repository', () => {
  const repo = makeRepo('refusals');
  const { runId } = beginPlan(repo);
  const [first, second] = waitDoc('plan', runId).nativeRequests.sort((a, b) => a.provider.localeCompare(b.provider));
  const good = { input: fence(planReview()) };
  refused(submit(first, { provider: 'codex' }), /asks for claude opus, not codex opus/, good);
  refused(submit(first, { model: 'haiku' }), /asks for claude opus, not claude haiku/, good);
  refused(submit(second, { provider: 'opencode', model: 'host/own-model' }), /asks for codex \(any model\), not opencode host\/own-model/, good);
  refused(submit(first, { model: 'haiku', extra: ['--reason', 'it was faster'] }), /user authorized/, good);
  refused(submit(first), /no complete JSON block/, { input: 'Looks good to me.' });
  refused(submit({ ...first, id: `native-${'0'.repeat(32)}` }), /not pending/, good);
  refused(submit({ ...first, id: '../../config' }), /must be a request ID/, good);
  const inside = path.join(repo, 'answer.md'), outside = path.join(SCRATCH, 'answer.md');
  for (const file of [inside, outside]) fs.writeFileSync(file, fence(planReview()));
  const withFile = file => submit(first).map(arg => (arg === '-' ? file : arg));
  refused(withFile(inside), /keep the answer file outside the repository/);
  fs.rmSync(inside);
  ok(withFile(outside));
  refused(submit(first), /not pending/, good);
  const file = path.join(HOME, 'native', `${second.id}.json`);
  const request = common.readJsonIfExists(file);
  common.writeJson(file, { ...request, expiresAt: '2026-01-01T00:00:00.000Z' });
  refused(submit(second), /not pending/, good);
  const doc = waitDoc('plan', runId);
  assert.equal(doc.nativeRequests, undefined);
  assert.equal(doc.status, 'failed', JSON.stringify(doc));
});

test('an authorised substitute is accepted, recorded and warned about', () => {
  const repo = makeRepo('substitute');
  const { runId } = beginPlan(repo);
  for (const request of waitDoc('plan', runId).nativeRequests) answer(request, planReview(), request.provider === 'claude' ? { provider: 'cursor', model: 'composer', extra: ['--reason', 'user authorized: use Cursor today'] } : {});
  const doc = waitDoc('plan', runId);
  assert.equal(doc.status, 'completed');
  assert.ok(doc.warnings.some(w => /answered by cursor composer instead of claude opus \(user authorized: use Cursor today\)/.test(w)), JSON.stringify(doc.warnings));
});

test('--failed runs the lane in the background without spending the retry; a lane without a CLI fails', () => {
  const repo = makeRepo('failed');
  const FAKE_CODEX = path.join(SCRATCH, 'codex-answer.md');
  fs.writeFileSync(FAKE_CODEX, fence(planReview()));
  const { runId } = beginPlan(repo, ['--native'], { env: { FAKE_CODEX } });
  for (const request of waitDoc('plan', runId).nativeRequests) {
    if (request.provider === 'codex') ok(['native', 'submit', '--request', request.id, '--failed', 'no Codex thread available']);
    else answer(request, planReview());
  }
  const doc = waitDoc('plan', runId);
  assert.equal(doc.status, 'completed', JSON.stringify(doc));
  assert.equal(fs.readFileSync(CODEX_LOG, 'utf8'), 'ran\n');
  assert.equal(common.loadRun(HOME, runId).rounds[0].attempts.length, 1);
  assert.ok(doc.warnings.some(w => /could not start this reviewer \(no Codex thread available\); it ran in the background instead/.test(w)), JSON.stringify(doc.warnings));

  const only = { cli: 'native', provider: 'cursor', model: 'composer' };
  writeCrossDebateConfig(XDG, { lead: only, challenger: only });
  const lone = beginPlan(makeRepo('failed-lone'), []);
  const { nativeRequests } = waitDoc('plan', lone.runId);
  for (const request of nativeRequests) { assert.deepEqual([request.provider, request.model], ['cursor', 'composer']); ok(['native', 'submit', '--request', request.id, '--failed', 'not signed in']); }
  const failed = waitDoc('plan', lone.runId);
  assert.notEqual(failed.status, 'completed');
  assert.match(JSON.stringify(failed), /could not start this reviewer: not signed in/);
});

test('only the config turns native mode on: --native is refused without it, and an active app is needed without --native', () => {
  const active = { T3CODE_THREAD_ID: 't' }, settings = { nativeReviewers: true }, codex = [{ implementer: 'codex' }];
  assert.equal(native.nativeReviewers({}, codex, { settings, env: {} }), null);
  assert.deepEqual(native.nativeReviewers({}, codex, { settings, env: active }), { all: true });
  assert.equal(native.nativeReviewers({}, codex, { settings: {}, env: active }), null);
  assert.deepEqual(native.nativeReviewers({}, [{ implementer: 'native' }], { settings: {}, env: {} }), { all: false });
  writeCrossDebateConfig(XDG, LANES);
  const repo = makeRepo('option-off');
  const runs = () => (fs.existsSync(path.join(HOME, 'runs')) ? fs.readdirSync(path.join(HOME, 'runs')).length : 0);
  const before = runs();
  refused(startPlan(repo).args, /nativeReviewers.*: true under options in .*config\.json; only the user turns it on/);
  assert.equal(runs(), before, 'nothing was created');
  const runId = beginCode(repo, 's-off');
  refused(['code', 'review', '--run', runId, '--native'], /only the user turns it on/);
  for (const [lane, pattern] of [[{ cli: 'native', model: 'm' }, /provider/], [{ cli: 'native', provider: 'cursor' }, /model/], [{ cli: 'codex', provider: 'x' }, /provider/]]) {
    writeCrossDebateConfig(XDG, { ...LANES, lead: lane });
    const preflight = ok(startPlan(repo, []).args);
    assert.equal(preflight.status, 'preflight_failed');
    assert.match(preflight.error, pattern);
  }
});

test('the plan judge is asked for natively too', () => {
  writeCrossDebateConfig(XDG, { ...NATIVE_ON, lanes: { 'plan-judge': { cli: 'claude', model: 'opus' } } });
  const repo = makeRepo('judge');
  const { runId } = beginPlan(repo);
  for (const request of waitDoc('plan', runId).nativeRequests) answer(request, planReview());
  assert.equal(waitDoc('plan', runId).status, 'completed');
  const disputes = path.join(SCRATCH, 'disputes.json');
  fs.writeFileSync(disputes, JSON.stringify({ round: 1, disputes: [{ id: 'D1', findingIds: ['F1'], question: 'Is a test needed?', positions: [{ position: 'Yes', reason: 'Behaviour', evidence: 'app.js:1' }, { position: 'No', reason: 'Constant', evidence: 'app.js:1' }] }] }));
  ok(['plan', 'judge', '--run', runId, '--disputes', disputes]);
  const [request] = waitDoc('plan', runId).nativeRequests;
  assert.equal(request.role, 'judge');
  answer(request, { schema: 'debate-plan.judge.v1', round: 1, recommendations: [{ id: 'D1', recommendation: 'inconclusive', rationale: 'Too small to matter', evidence: 'app.js:1' }] });
  const doc = waitDoc('plan', runId);
  assert.equal(doc.judge.status, 'completed', JSON.stringify(doc.judge));
  assert.ok(doc.warnings.some(w => /judge: started by the agent/.test(w)), JSON.stringify(doc.warnings));
});

test('a GitHub pull request review skips native lanes, uses the background fallback, and stops before any reviewer when none is left', () => {
  const origin = makeRepo('pr-origin');
  const base = git(origin, 'rev-parse', 'HEAD');
  const head = commit(origin, 'app.js', 'export const value = 2;\n');
  git(origin, 'update-ref', 'refs/pull/7/head', head);
  git(SCRATCH, 'clone', '-q', origin, path.join(process.env.HOME, '.cache', 'debate-review', 'clones', 'github__github.com__up__r'));
  const pr = JSON.stringify({ title: 'feat: value', body: '', url: 'https://github.com/up/r/pull/7', headRefOid: head, headRefName: 'topic', baseRefName: 'main' });
  const gh = path.join(BIN, 'gh');
  fs.writeFileSync(gh, `#!/bin/sh\ncase "$*" in *"pr view"*) echo '${pr}';; *.base.sha*) echo ${base};; esac\n`, { mode: 0o755 });
  const FAKE_CODEX = path.join(SCRATCH, 'pr-answer.md');
  const review = (config) => {
    writeCrossDebateConfig(XDG, { ...config, options: { nativeReviewers: true } });
    return run(['review', 'https://github.com/up/r/pull/7', '--dry-run', '--out-dir', path.join(SCRATCH, 'pr-out')], { env: { FAKE_CODEX, T3CODE_THREAD_ID: 't' } });
  };
  const lead = { cli: 'native', provider: 'cursor', model: 'composer' };
  fs.writeFileSync(FAKE_CODEX, 'not a review');
  const none = review({ lead, challenger: { cli: 'codex' } });
  assert.notEqual(none.status, 0);
  assert.match(none.stdout + none.stderr, /main: this review needs an isolated background reviewer.*No reviewer ran/);
  assert.equal(fs.existsSync(CODEX_LOG), false);
  const fallback = review({ lead: { ...lead, fallbacks: [{ cli: 'codex' }] }, challenger: { cli: 'codex' } });
  assert.match(fallback.stdout + fallback.stderr, /main: skipped the native reviewer of lane review-main/);
  assert.equal(fs.readFileSync(CODEX_LOG, 'utf8').split('\n')[0], 'ran', 'the main stage reached the fallback');
  assert.deepEqual(native.pendingRequests(HOME), []);
  fs.rmSync(gh);
});

test('cleaning up after a dead worker removes only its own request and folder, also when it had no request', () => {
  const target = path.join(SCRATCH, 'victim');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
  fs.writeFileSync(path.join(HOME, 'victim.json'), '{}');
  const { pid } = spawnSync('true');
  const { id } = pendingRequest('11111111-1111-4111-8111-111111111113', { id: '../victim', pid });
  const repo = makeRepo('sweep');
  const inGitDir = name => path.join(repo, '.git', name);
  const [dead, live, link, other] = [`.debate-native-${pid}-abc123`, `.debate-native-${process.pid}-abc123`, `.debate-native-${pid}-link12`, '.debate-native-mine'].map(inGitDir);
  for (const dir of [dead, live, other]) { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'brief.md'), 'x'); }
  fs.symlinkSync(target, link);
  // Like the folder of another user in a shared temporary directory.
  const locked = inGitDir(`.debate-native-${pid}-locked`);
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'brief.md'), 'x');
  fs.chmodSync(locked, 0o500);
  const { runId } = beginPlan(repo);
  for (const request of waitDoc('plan', runId).nativeRequests ?? []) answer(request, planReview());
  const { status } = waitDoc('plan', runId);
  fs.chmodSync(locked, 0o700);
  assert.equal(status, 'completed', 'a folder that cannot be removed does not stop the review');
  assert.equal(fs.existsSync(path.join(HOME, 'native', `${id}.json`)), false, 'the dead request is gone');
  assert.deepEqual([dead, live, link, other].map(file => fs.existsSync(file)), [false, true, true, true]);
  assert.ok(fs.existsSync(path.join(HOME, 'victim.json')) && fs.existsSync(path.join(target, 'keep.txt')));
});

// ---------- hooks ----------

let requests = 0;
/** A pending request whose worker is this process, as the review worker writes it. */
function pendingRequest(runId, extra = {}) {
  const id = `native-${common.sha256(`${runId}-${requests++}`).slice(0, 32)}`, file = path.join(HOME, 'native', `${id}.json`);
  common.writeJson(file, {
    schema: 'debate.native-request.v1', id, runId, kind: 'plan', round: 1, attempt: 1, role: 'primary', seat: 'opencode', sessionId: 'owner', provider: 'claude', model: null, effort: null,
    cwd: SCRATCH, checkout: SCRATCH, task: `Cross-Agent Review request ${id}.`, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), pid: process.pid, handedOutAt: null, reviewer: null, answer: null, ...extra,
  });
  return { id, text: `Cross-Agent Review request ${id}. You are a read-only reviewer.`, close: () => fs.rmSync(file) };
}
const hook = (agent, event, payload, env = {}) => handleHook(agent, event, payload, { home: HOME, env });
/** One session per host: prompt in plan mode, prompt outside it, present a finished plan, and commit. */
function sessionOn(agent, id, cwd) {
  if (agent === 'claude' || agent === 'codex') {
    const base = { session_id: id, cwd };
    return {
      planPrompt: text => hook(agent, 'UserPromptSubmit', { ...base, permission_mode: 'plan', prompt: text }),
      prompt: (text, env) => hook(agent, 'UserPromptSubmit', { ...base, permission_mode: 'default', prompt: text }, env),
      finishPlan: () => (agent === 'claude'
        ? hook(agent, 'PreToolUse', { ...base, permission_mode: 'plan', tool_name: 'ExitPlanMode', tool_input: {} })
        : hook(agent, 'Stop', { ...base, permission_mode: 'plan', last_assistant_message: '<proposed_plan>\n# P\n</proposed_plan>' })),
      stop: () => hook(agent, 'Stop', { ...base, permission_mode: 'default', last_assistant_message: 'done' }),
      push: () => hook(agent, 'PreToolUse', { ...base, tool_name: 'Bash', tool_input: { command: 'git push' } }),
    };
  }
  if (agent === 'opencode') {
    const base = { sessionID: id, directory: cwd };
    return {
      planPrompt: text => hook(agent, 'session.prompt', { ...base, agent: 'plan', promptText: text }),
      prompt: (text, env) => hook(agent, 'session.prompt', { ...base, agent: 'build', promptText: text }, env),
      finishPlan: () => hook(agent, 'session.idle', { ...base, agent: 'plan', lastMessage: '<proposed_plan>\n# P\n</proposed_plan>' }),
      stop: () => hook(agent, 'session.idle', { ...base, agent: 'build', lastMessage: 'done' }),
      push: () => hook(agent, 'tool.execute.before', { ...base, tool: 'shell', args: { command: 'git push' } }),
    };
  }
  const transcriptPath = path.join(SCRATCH, `${id}.jsonl`);
  let index = 0, lastUserInput = '';
  const step = (source, type, content) => fs.appendFileSync(transcriptPath, `${JSON.stringify({ step_index: index++, source, type, status: 'DONE', content })}\n`);
  const send = (event, extra, env) => hook(agent, event, { hookEventName: event, conversationId: id, rootConversationId: id, cwd, workspacePaths: [cwd], transcriptPath, lastUserInput, ...extra }, env);
  const user = (text, env) => { lastUserInput = text; step('USER_EXPLICIT', 'USER_INPUT', `<USER_REQUEST>\n${text}\n</USER_REQUEST>`); return send('PreInvocation', { invocationNum: 0 }, env); };
  const stop = (text) => { step('MODEL', 'PLANNER_RESPONSE', text); return send('Stop', { fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL', error: '' }); };
  return {
    planPrompt: text => user(`/plan ${text}`), prompt: user,
    finishPlan: () => stop('<proposed_plan>\n# P\n</proposed_plan>'), stop: () => stop('done'),
    push: () => send('PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'git push', Cwd: cwd } } }),
  };
}

test('on every host a reviewer session skips the plan reminder and plan gate while its request is pending, and only then', () => {
  for (const agent of ['claude', 'codex', 'opencode', 'agy']) {
    const repo = makeRepo(`reviewer-${agent}`);
    const session = sessionOn(agent, `rev-${agent}`, repo);
    const planText = result => JSON.stringify(result.output ?? '').includes('debate-plan');
    assert.ok(planText(session.planPrompt('make a plan')), `${agent}: an ordinary plan-mode session is reminded`);
    assert.ok(planText(session.finishPlan()), `${agent}: and gated`);
    const request = pendingRequest('11111111-1111-4111-8111-111111111111');
    assert.equal(session.planPrompt(request.text).output, null, `${agent}: no reminder for the reviewer`);
    assert.equal(session.finishPlan().output, null, `${agent}: no plan gate`);
    assert.ok(!planText(session.prompt('go on', { T3CODE_THREAD_ID: 't' })), `${agent}: no app reminder either`);
    assert.ok(session.push().output, `${agent}: the Git gate stays`);
    const other = sessionOn(agent, `other-${agent}`, repo);
    assert.ok(planText(other.planPrompt(request.text)), `${agent}: a request is tied to one session`);
    request.close();
    assert.ok(planText(session.planPrompt('and now a plan of my own')), `${agent}: an ordinary session again`);
    assert.ok(planText(session.finishPlan()), agent);
  }
});

test('a damaged file among the requests turns no gate off', () => {
  const repo = makeRepo('damaged');
  const session = sessionOn('claude', 's-damaged', repo);
  const dir = path.join(HOME, 'native');
  fs.mkdirSync(dir, { recursive: true });
  const files = ['answer.json', `native-${'a'.repeat(32)}.json`].map(name => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, 'My review: {');
  try {
    assert.match(JSON.stringify(session.planPrompt(`Cross-Agent Review request native-${'a'.repeat(32)}.`).output), /debate-plan/);
    assert.match(JSON.stringify(session.finishPlan().output), /debate-plan/);
  } finally { for (const file of files) fs.rmSync(file); }
});

test('only the task itself makes a session the reviewer, not a mention of the request', () => {
  const repo = makeRepo('mention');
  const request = pendingRequest('11111111-1111-4111-8111-111111111114');
  assert.match(JSON.stringify(sessionOn('claude', 's-mention', repo).planPrompt(`how far is ${request.id}?`).output), /debate-plan/);
  assert.equal(sessionOn('claude', 's-real', repo).planPrompt(`# Task\n\n  ${request.text.replaceAll(' ', '\n  ')}`).output, null, 'an app may wrap or indent it');
  request.close();
});

test('an owner known to the hooks under another session ID is not taken for the reviewer, in any worktree', () => {
  const repo = makeRepo('alias');
  const { runId } = ok(['code', 'begin', '--seat', 'claude', '--session', 'workflow-1', '--cwd', repo]);
  ok(['code', 'bind-session', '--run', runId, '--seat', 'claude', '--session', 'workflow-1', '--hook-session', 'hook-1', '--reason', 'user confirmed: same conversation']);
  const elsewhere = path.join(SCRATCH, 'alias-other');
  git(repo, 'worktree', 'add', '-q', '-b', 'other', elsewhere);
  const request = pendingRequest(runId, { kind: 'code', seat: 'claude', sessionId: 'workflow-1', repoKey: common.repoIdentity(repo).repoKey });
  assert.match(JSON.stringify(sessionOn('claude', 'hook-1', elsewhere).planPrompt(request.text).output), /debate-plan/);
  request.close();
});

test('a reviewer session is still held by an unfinished review of its own, and a repeated prompt still counts as a new one', () => {
  const repo = makeRepo('reviewer-stop');
  const session = sessionOn('claude', 'rev-stop', repo);
  const request = pendingRequest('11111111-1111-4111-8111-111111111112');
  for (const generation of [1, 2]) { session.prompt(request.text); assert.equal(common.loadSession(HOME, 'claude', 'rev-stop').generation, generation); }
  assert.equal(session.stop().output, null);
  const runId = beginCode(repo, 'rev-stop');
  assert.match(session.stop().output.reason, new RegExp(runId));
  request.close();
});

test('the session that owns the run is never treated as its reviewer', () => {
  const repo = makeRepo('own-run');
  const { runId } = ok(['plan', 'review', '--seat', 'claude', '--session', 's-own', '--cwd', repo, '--new', '--plan', startPlan(repo).file, '--native']);
  const { nativeRequests } = waitDoc('plan', runId);
  const own = sessionOn('claude', 's-own', repo);
  assert.match(JSON.stringify(own.planPrompt(nativeRequests[0].task).output), /debate-plan/);
  const rebound = pendingRequest(runId, { sessionId: 'another-owner' });
  assert.match(JSON.stringify(own.planPrompt(rebound.text).output), /debate-plan/, 'its runs are known from the session too');
  rebound.close();
  const reviewer = sessionOn('codex', 's-own-reviewer', repo);
  assert.equal(reviewer.planPrompt(nativeRequests[0].task).output, null);
  for (const request of nativeRequests) answer(request, planReview());
  waitDoc('plan', runId);
  assert.match(JSON.stringify(reviewer.planPrompt('plan something').output), /debate-plan/);
});

test('Stop blocks until wait has handed out every pending request, then lets the turn end', () => {
  const repo = makeRepo('stop-gate');
  const runId = beginCode(repo, 's-stop');
  ok(['code', 'review', '--run', runId, '--native']);
  const session = sessionOn('claude', 's-stop', repo);
  const until = Date.now() + 15_000;
  while (!native.pendingRequests(HOME, runId).length) { assert.ok(Date.now() < until, 'no request appeared'); spawnSync('sleep', ['0.2']); }
  const blocked = session.stop();
  assert.match(blocked.output.reason, new RegExp(`needs reviewers that you start.*code wait --run ${runId} --max-wait 180s --compact`));
  const { nativeRequests: [main] } = waitDoc('code', runId);
  assert.equal(session.stop().output, null, 'handed out, and the reviewer (a subagent, say) never contacted our hooks');
  answer(main, codeDocs.main);
  const { doc } = answerAll('code', runId, codeDocs);
  assert.equal(doc.status, 'completed');
  assert.match(session.stop().output.reason, /awaiting a verdict/);
});
