// Which reviewer stages a candidate review runs, end to end with stub reviewers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRun, loadRun, statsRowFromRun } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { findReusableStage } from '../skills/cross-agent-review/scripts/review.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
const REVIEW = path.resolve('skills/cross-agent-review/scripts/review.mjs');
const SESSION = 'stages';
const HEAD = '0'.repeat(40);
const NOTE = { id: 'F1', axis: 'correctness', severity: 'non-blocking', confidence: 0.9, file: 'app.js', line_start: 1, line_end: 1, claim: 'b can be zero', evidence: 'no guard', recommendation: 'guard b' };

const payloads = (finding, verdict = 'confirm') => ({
  main: { schema: 'debate-review.findings.v1', head: HEAD, verdict: 'needs-attention', summary: 'One finding.', findings: [finding] },
  debate: { schema: 'debate-review.debate.v1', head: HEAD, verdicts: [{ id: 'F1', verdict, reason: 'checked' }], new_findings: [] },
  final: { schema: 'debate-review.final.v1', head: HEAD, summary: 'One finding.', findings: [{ ...finding, suggestion: undefined, status: 'agreed' }] },
});

/** Both stubs log their stage and model, then answer from rules.json: an answer, a crash, or a rate limit. */
const stub = (name) => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('${name === 'codex' ? 'codex-cli 0.99.0' : '2.1.0 (Claude Code)'}'); process.exit(0); }
const model = args[args.indexOf('${name === 'codex' ? '-m' : '--model'}') + 1];
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
fs.appendFileSync(process.env.CALL_LOG, stage + ':' + model + '\\n');
const rules = JSON.parse(fs.readFileSync(process.env.RULES_FILE, 'utf8'));
if ((rules.limited || []).includes(model)) { process.stderr.write('HTTP 429 Too Many Requests\\n'); process.exit(1); }
if ((rules.crash || []).includes(stage)) { process.stderr.write('service outage\\n'); process.exit(1); }
const answer = '\`\`\`json\\n' + JSON.stringify(rules.payloads[stage]) + '\\n\`\`\`';
${name === 'codex' ? `fs.writeFileSync(args[args.indexOf('-o') + 1], answer);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-' + stage }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }));`
    : `console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-' + stage, usage: { input_tokens: 7, output_tokens: 3 }, result: answer }));`}
`;

const CONFIG = { lead: { cli: 'codex', model: 'lead' }, challenger: { cli: 'claude', model: 'rival' }, lanes: { spare: { cli: 'codex', model: 'spare' } }, options: { codeReviewJudge: true } };

/** A repository with a candidate that changes `file`, ready to be reviewed. */
function setup(t, { file = 'app.js' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-stages-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  const repo = at('repo');
  const home = at('home');
  for (const dir of [repo, home, at('bin'), at('xdg', 'cross-agent-review')]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, at('bin', 'node'));
  for (const name of ['codex', 'claude']) fs.writeFileSync(at('bin', name), stub(name), { mode: 0o755 });
  const env = { ...process.env, PATH: `${at('bin')}:/usr/bin:/bin`, DEBATE_HOME: home, XDG_CONFIG_HOME: at('xdg'), DEBATE_CODEX_ISOLATE: '0', RULES_FILE: at('rules.json'), CALL_LOG: at('calls.txt'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'DEBATE', 'DEBATE_CHILD']) delete env[name];
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', env }).trim();
  const commit = (text, ...args) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
    git('add', '-A');
    git('commit', '-q', ...args);
  };
  const configure = extra => fs.writeFileSync(at('xdg', 'cross-agent-review', 'config.json'), JSON.stringify({ version: 'cross-agent-review.config.v1', ...CONFIG, ...extra }));
  const rules = doc => fs.writeFileSync(at('rules.json'), JSON.stringify(doc));
  const cli = (args, extraEnv = {}) => {
    const res = spawnSync(process.execPath, [CLI, 'code', ...args], { encoding: 'utf8', env: { ...env, ...extraEnv } });
    return { ...res, doc: res.status === 0 ? JSON.parse(res.stdout) : null };
  };
  git('init', '-q', '-b', 'main');
  commit('export const div = (a, b) => a;\n', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  commit('export const div = (a, b) => a / b;\n', '-m', 'candidate');
  configure();
  const begun = cli(['begin', '--cwd', repo, '--seat', 'claude', '--session', SESSION, '--adopt', '--base', base, '--reason', 'local only']);
  assert.equal(begun.status, 0, begun.stderr);
  const { runId } = begun.doc;
  /** Fix the confirmed blocker in the candidate and record the verdict. */
  const fix = () => {
    commit('fixed\n', '--amend', '--no-edit');
    const verdicts = at('verdicts.json');
    fs.writeFileSync(verdicts, JSON.stringify({ review_rating: 7, verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'real', evidence: `${file}:1`, change: 'fixed', fixed: true }], contest_rulings: [], assumptions: [], missed: [] }));
    assert.equal(cli(['verdict', '--run', runId, '--round', '1', '--verdicts', verdicts]).doc.next, 'continue');
  };
  /** Run one review command and report which reviewers it started. */
  const review = (args = [], extraEnv) => {
    fs.writeFileSync(at('calls.txt'), '');
    const command = args[0] === 'resume' ? ['resume', '--run', runId, '--seat', 'claude', '--session', SESSION, '--reason', 'user authorized: try again', ...args.slice(1)] : ['review', '--run', runId, ...args];
    const res = cli(command, extraEnv);
    return { ...res, calls: fs.readFileSync(at('calls.txt'), 'utf8').split('\n').filter(Boolean) };
  };
  /** Run the review backend with the options a candidate review gives it, plus `opts`. */
  const backend = (opts) => {
    fs.writeFileSync(at('calls.txt'), '');
    const all = { local: true, repoDir: repo, globalLanesOnly: true, candidate: { judge: true, singleReviewer: null }, native: null, outDir: fs.mkdtempSync(at('backend-')), ...opts };
    const script = `const { runReview } = await import(process.argv[1]); await runReview(JSON.parse(process.argv[2]), { quiet: true });`;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script, REVIEW, JSON.stringify(all)], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr);
    return fs.readFileSync(at('calls.txt'), 'utf8').split('\n').filter(Boolean);
  };
  return { repo, home, runId, configure, rules, commit, review, backend, fix, run: () => loadRun(home, runId) };
}

test('a patch on a minor, confirmed finding does not start the final stage of a candidate review', (t) => {
  const s = setup(t);
  s.rules({ payloads: payloads({ ...NOTE, suggestion: 'export const div = (a, b) => (b ? a / b : 0);' }) });
  const { doc, calls } = s.review();
  assert.deepEqual(calls, ['main:lead', 'debate:rival']);
  assert.equal(doc.runStatus, 'awaiting_verdict');
  assert.deepEqual(doc.findings.map(f => [f.id, f.status, f.severity, f.recommendation]), [['R1:F1', 'agreed', 'non-blocking', 'guard b']]);
  assert.doesNotMatch(JSON.stringify(doc), /suggestion|a \/ b : 0/, 'the agent never gets the patch');
});

const BLOCKER = { ...NOTE, severity: 'blocking' };
const disputed = finding => payloads(finding, 'refute');
const dispositions = doc => doc.findings.map(f => [f.id, f.status, f.severity]);

test('the agent is told when the second reviewer lowered a blocking finding', (t) => {
  const s = setup(t);
  const lowered = payloads(BLOCKER, 'downgrade');
  lowered.debate.verdicts[0].severity = 'non-blocking';
  s.rules({ payloads: lowered });
  const [finding] = s.review().doc.findings;
  assert.equal(finding.severity, 'non-blocking');
  assert.equal(finding.debateNote, `Lowered from blocking by the second reviewer: ${lowered.debate.verdicts[0].reason}`);
});

test('the judge runs only when it is on and the reviewers really disagree', (t) => {
  const both = ['main:lead', 'debate:rival'];
  const lowered = payloads(BLOCKER, 'downgrade');
  lowered.debate.verdicts[0].severity = 'non-blocking';
  const review = (config, answers) => {
    const s = setup(t);
    s.configure(config);
    s.rules({ payloads: answers });
    const { calls, doc } = s.review();
    return [calls, dispositions(doc)];
  };
  assert.deepEqual(review({}, payloads(BLOCKER)), [both, [['R1:F1', 'agreed', 'blocking']]]);
  assert.deepEqual(review({}, lowered), [both, [['R1:F1', 'agreed', 'non-blocking']]]);
  assert.deepEqual(review({}, disputed(BLOCKER))[0], [...both, 'final:lead']);
  const contested = [both, [['R1:F1', 'contested', 'blocking']]];
  assert.deepEqual(review({ options: {} }, disputed(BLOCKER)), contested, 'off by default');
  const judge = { 'review-final': { cli: 'codex', model: 'judge' } };
  assert.deepEqual(review({ options: {}, lanes: judge }, disputed(BLOCKER))[0], [...both, 'final:judge'], 'naming a judge turns it on');
  assert.deepEqual(review({ options: { codeReviewJudge: false }, lanes: judge }, disputed(BLOCKER)), contested, 'an explicit no wins');
});

test('one reviewer checks the first round of a docs-only or tests-only change', (t) => {
  for (const [file, kind] of [['docs/setup.md', 'docs'], ['tests/app.test.js', 'tests'], ['AGENTS.md', null]]) {
    const s = setup(t, { file });
    s.rules({ payloads: payloads({ ...NOTE, file }) });
    const { calls, doc } = s.review();
    assert.deepEqual(calls, kind ? ['main:lead'] : ['main:lead', 'debate:rival'], file);
    assert.deepEqual(dispositions(doc), [['R1:F1', 'agreed', 'non-blocking']]);
    assert.equal(doc.findings[0].debateVerdict, kind ? null : 'confirm');
    assert.equal(s.run().warnings.some(w => w === `round 1: only one reviewer ran, because the change only touches ${kind}`), Boolean(kind));
  }
  const s = setup(t, { file: 'docs/setup.md' });
  s.rules({ payloads: payloads({ ...BLOCKER, file: 'docs/setup.md' }) });
  assert.deepEqual(s.review().calls, ['main:lead']);
  s.fix();
  assert.deepEqual(s.review().calls, ['main:lead', 'debate:rival'], 'a blocker brings the second reviewer in');
});

const reused = doc => doc.agents.filter(a => a.reusedFromAttempt).map(a => `${a.stage}<${a.reusedFromAttempt}`);

test('a retry reuses the stages that finished before one failed', async (t) => {
  await t.test('after one invalid field in the debate answer', (t) => {
    const s = setup(t);
    s.rules({ payloads: payloads(BLOCKER, 'maybe') });
    const failed = s.review();
    assert.deepEqual(failed.calls, ['main:lead', 'debate:rival']);
    assert.equal(failed.doc.failureDetails.failureClass, 'bad_output');
    s.rules({ payloads: disputed(BLOCKER) });
    const { calls, doc } = s.review(['--retry']);
    assert.deepEqual(calls, ['debate:rival', 'final:lead']);
    assert.equal(doc.runStatus, 'awaiting_verdict');
    assert.deepEqual(reused(doc), ['main<1']);
    assert.deepEqual(doc.findings.map(f => [f.id, f.status, f.lane]), [['R1:F1', 'agreed', 'review-main']]);
    assert.deepEqual([doc.usage.input, doc.usage.output, doc.tokensComplete], [57, 13, true], 'the reused stage used no new tokens');
    const dir = path.join(doc.artifacts.attemptDir, 'backend', 'main');
    assert.equal(path.dirname(JSON.parse(fs.readFileSync(path.join(dir, 'result.json'), 'utf8')).eventsPath), dir, 'artifacts point into the new attempt');
  });
  await t.test('after the final stage crashed, also through a later resume, and counts each stage once', (t) => {
    const s = setup(t);
    s.rules({ payloads: disputed(BLOCKER), crash: ['final'] });
    assert.deepEqual(s.review().calls, ['main:lead', 'debate:rival', 'final:lead']);
    assert.deepEqual(s.review(['--retry']).calls, ['final:lead']);
    s.rules({ payloads: disputed(BLOCKER) });
    const { calls, doc } = s.review(['resume']);
    assert.deepEqual(calls, ['final:lead']);
    assert.deepEqual(reused(doc), ['main<1', 'debate<1']);
    const { agents, tokens } = statsRowFromRun(s.run());
    assert.deepEqual(agents.map(a => a.stage), ['main', 'debate', 'final', 'final', 'final']);
    assert.deepEqual([tokens.reviewerKnown.input, tokens.reviewerKnown.output], [107, 23]);
  });
  await t.test('and keeps the fallback that answered', (t) => {
    const s = setup(t);
    s.configure({ fallbackLanes: { 'review-main': ['spare'] } });
    s.rules({ payloads: disputed(BLOCKER), limited: ['lead'], crash: ['debate'] });
    assert.deepEqual(s.review().calls, ['main:lead', 'main:spare', 'debate:rival']);
    s.rules({ payloads: disputed(BLOCKER), limited: ['lead'] });
    const { calls, doc } = s.review(['--retry']);
    assert.deepEqual(calls, ['debate:rival', 'final:spare']);
    assert.equal(doc.agents.find(a => a.stage === 'main').lane, 'spare');
  });
});

test('a retry never reuses a stale stage', async (t) => {
  const failFinal = (t) => {
    const s = setup(t);
    s.rules({ payloads: disputed(BLOCKER), crash: ['final'] });
    s.review();
    s.rules({ payloads: disputed(BLOCKER) });
    return s;
  };
  const all = ['main:lead', 'debate:rival', 'final:lead'];

  await t.test('when a reviewer changed', (t) => {
    const s = failFinal(t);
    s.configure({ challenger: { cli: 'claude', model: 'other' } });
    assert.deepEqual(s.review(['--retry']).calls, ['debate:other', 'final:lead']);
  });
  await t.test('when an earlier answer changed', (t) => {
    const s = failFinal(t);
    s.configure({ lead: { cli: 'codex', model: 'other' } });
    s.rules({ payloads: disputed({ ...BLOCKER, claim: 'something else' }) });
    assert.deepEqual(s.review(['--retry']).calls, ['main:other', 'debate:rival', 'final:other']);
  });
  await t.test('when a review option changed', (t) => {
    const s = failFinal(t);
    s.configure({ options: { ...CONFIG.options, webLookup: false } });
    assert.deepEqual(s.review(['--retry']).calls, all);
  });
  await t.test('when the inputs changed', (t) => {
    const s = failFinal(t);
    assert.deepEqual(s.review(['--retry'], { DEBATE_REVIEW_CONTEXT_INDEX: '0' }).calls, all);
  });
  await t.test('when the stated intent changed, but reuses it when the intent is the same', (t) => {
    const s = setup(t);
    const plan = (runId, finalBody) => { createRun(s.home, { schema: 'debate.run.v1', kind: 'plan', runId, status: 'finished', rounds: [], plan: { finalBody } }); return runId; };
    const [first, second] = [plan('11111111-1111-4111-8111-111111111111', '# Return zero for zero'), plan('22222222-2222-4222-8222-222222222222', '# Throw for zero')];
    s.rules({ payloads: disputed(BLOCKER), crash: ['final'] });
    assert.deepEqual(s.review(['--plan-run', first]).calls, all);
    assert.deepEqual(s.review(['--retry']).calls, ['final:lead'], 'the random tag around the intent does not count');
    // The plan of the run changes between the attempts, as --plan-run would do on a retry.
    const file = path.join(s.home, 'runs', s.runId, 'run.json');
    fs.writeFileSync(file, JSON.stringify({ ...s.run(), code: { ...s.run().code, planRunId: second } }));
    s.rules({ payloads: disputed(BLOCKER) });
    assert.deepEqual(s.review(['resume']).calls, all);
  });
  await t.test('when the user resumes with another lane', (t) => {
    const s = failFinal(t);
    s.rules({ payloads: disputed({ ...BLOCKER, claim: 'something else' }), crash: ['final'] });
    s.review(['--retry']);
    assert.deepEqual(s.review(['resume', '--main-lane', 'spare']).calls, ['main:spare', 'debate:rival', 'final:spare']);
  });
  await t.test('when an attempt broke the read-only rule', (t) => {
    const s = failFinal(t);
    const file = path.join(s.home, 'runs', s.runId, 'run.json');
    const run = JSON.parse(fs.readFileSync(file, 'utf8'));
    run.rounds[0].attempts[0].failure = 'read_only_violation';
    fs.writeFileSync(file, JSON.stringify(run));
    assert.deepEqual(s.review(['--retry']).calls, all);
  });
  await t.test('when the commit changed, even with the same diff', (t) => {
    const s = failFinal(t);
    const earlier = path.join(s.home, 'runs', s.runId, s.run().rounds[0].attempts[0].dir, 'backend');
    // The same earlier attempt, given straight to the backend, because a retry on another commit is refused.
    const again = () => s.backend({ base: s.run().code.baseSha, reuseFrom: [{ attempt: 1, dir: earlier }] });
    assert.deepEqual(again(), ['final:lead']);
    s.commit('export const div = (a, b) => a / b;\n', '--amend', '-m', 'reworded');
    const refused = s.review(['--retry']);
    assert.notEqual(refused.status, 0);
    assert.deepEqual(refused.calls, []);
    assert.deepEqual(again(), all);
  });
  await t.test('when the earlier attempt finished every stage or its artifacts are damaged', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-stages-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'main'));
    const main = { doc: {}, inputKey: 'k', candidateIndex: 0, who: {} };
    const find = (run, result = { status: 'completed', finalMessage: 'x' }) => {
      fs.writeFileSync(path.join(dir, 'run.json'), typeof run === 'string' ? run : JSON.stringify(run));
      fs.writeFileSync(path.join(dir, 'main', 'result.json'), JSON.stringify(result));
      return findReusableStage([{ attempt: 1, dir }], 'main', 'k');
    };
    assert.equal(find({ stages: { main } })?.text, 'x', 'the worker died after main');
    assert.equal(find({ stages: { main, debate: { failed: true } }, finishedAt: 'now' })?.text, 'x');
    assert.equal(find({ stages: { main, debate: { doc: {} } }, finishedAt: 'now' }), null, 'no reviewer failed');
    assert.equal(find({ stages: { main, debate: { doc: {} }, final: { doc: {} } } }), null);
    assert.equal(find({ stages: { main: { ...main, failed: true } } }), null);
    assert.equal(find({ stages: { main: { ...main, inputKey: 'other' } } }), null);
    assert.equal(find({ stages: { main } }, { status: 'completed', finalMessage: 'x', readOnlyViolation: true }), null);
    assert.equal(find({ stages: { main } }, { status: 'failed', finalMessage: 'x' }), null);
    assert.equal(find('{"stages":'), null);
  });
});
