// Which reviewer stages a candidate review runs, end to end with stub reviewers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRun, loadRun, statsRowFromRun } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { findReusableStage } from '../skills/cross-agent-review/scripts/review.mjs';
import { makeFakeBin, writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import { git, makeRepo, makeTmp } from './helpers/repo.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
const REVIEW = path.resolve('skills/cross-agent-review/scripts/review.mjs');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|OPENCODE_)/.test(name)) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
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

const CONFIG = { lead: { cli: 'codex', model: 'lead' }, challenger: { cli: 'claude', model: 'rival' }, judge: { cli: 'codex', model: 'judge' }, lanes: { spare: { cli: 'codex', model: 'spare' } } };

/** A repository with a candidate that changes `file`, ready to be reviewed. */
function setup(t, { file = 'app.js' } = {}) {
  const root = makeTmp('code-stages-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  const repo = makeRepo(at('repo'), { 'app.js': 'export const div = (a, b) => a;\n' });
  const home = at('home');
  makeFakeBin(root, { codex: stub('codex'), claude: stub('claude') });
  const env = { ...process.env, PATH: `${at('bin')}:/usr/bin:/bin`, HOME: root, DEBATE_HOME: home, XDG_CONFIG_HOME: at('xdg'), DEBATE_CODEX_ISOLATE: '0', RULES_FILE: at('rules.json'), CALL_LOG: at('calls.txt') };
  const commit = (text, ...args) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', ...args);
  };
  const configure = extra => writeCrossDebateConfig(at('xdg'), { ...CONFIG, ...extra });
  const rules = doc => fs.writeFileSync(at('rules.json'), JSON.stringify(doc));
  /** Run Node and report which reviewers it started. */
  const node = (args, extraEnv) => {
    fs.writeFileSync(at('calls.txt'), '');
    const res = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...env, ...extraEnv } });
    return { ...res, calls: fs.readFileSync(at('calls.txt'), 'utf8').split('\n').filter(Boolean) };
  };
  const cli = (args, extraEnv) => {
    const res = node([CLI, 'code', ...args], extraEnv);
    return { ...res, doc: res.status === 0 ? JSON.parse(res.stdout) : null };
  };
  const base = git(repo, 'rev-parse', 'HEAD');
  commit('export const div = (a, b) => a / b;\n', '-m', 'candidate');
  configure();
  const begun = cli(['begin', '--cwd', repo, '--seat', 'claude', '--session', SESSION, '--adopt', '--base', base, '--reason', 'local only']);
  assert.equal(begun.status, 0, begun.stderr);
  const { runId } = begun.doc;
  /** Fix the confirmed blocker in the candidate and record the verdict. */
  const fix = (isFixed = true) => {
    commit('fixed\n', '--amend', '--no-edit');
    fs.writeFileSync(at('verdicts.json'), JSON.stringify({ review_rating: 7, verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'real', evidence: `${file}:1`, change: 'fixed', fixed: isFixed }], contest_rulings: [], assumptions: [], missed: [] }));
    assert.equal(cli(['verdict', '--run', runId, '--round', '1', '--verdicts', at('verdicts.json')]).doc.next, 'continue');
  };
  const review = (args = [], extraEnv) => cli(args[0] === 'resume'
    ? ['resume', '--run', runId, '--seat', 'claude', '--session', SESSION, '--reason', 'user authorized: try again', ...args.slice(1)]
    : ['review', '--run', runId, ...args], extraEnv);
  /** Run the review backend with the options a candidate review gives it, plus `opts`. */
  const backend = (opts) => {
    const all = { local: true, repoDir: repo, base, globalLanesOnly: true, finalLane: 'review-final', candidate: { judge: true, singleReviewer: null }, native: null, outDir: fs.mkdtempSync(at('backend-')), ...opts };
    const res = node(['--input-type=module', '-e', 'const { runReview } = await import(process.argv[1]); await runReview(JSON.parse(process.argv[2]), { quiet: true });', REVIEW, JSON.stringify(all)]);
    assert.equal(res.status, 0, res.stderr);
    return res.calls;
  };
  /** The plain `review --local` command, which shows its review instead of handing it to a candidate. */
  const standalone = (...args) => {
    const outDir = fs.mkdtempSync(at('standalone-'));
    const res = node([CLI, 'review', '--local', '--repo-dir', repo, '--base', base, '--out-dir', outDir, ...args]);
    assert.equal(res.status, 0, res.stderr);
    return { calls: res.calls, stdout: res.stdout, hasFinalDir: fs.existsSync(path.join(outDir, 'final')), ...JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8')).stages };
  };
  return { home, runId, configure, rules, commit, review, fix, backend, standalone, run: () => loadRun(home, runId) };
}

const BLOCKER = { ...NOTE, severity: 'blocking' };
const PATCH = { suggestion: 'export const div = (a, b) => (b ? a / b : 0);' };
const BOTH = ['main:lead', 'debate:rival'];
const ALL = [...BOTH, 'final:judge'];
const disputed = finding => payloads(finding, 'refute');
const dispositions = doc => doc.findings.map(f => [f.id, f.status, f.severity]);

test('a patch on a minor, confirmed finding does not start the final stage of a candidate review', (t) => {
  const s = setup(t);
  s.rules({ payloads: payloads({ ...NOTE, ...PATCH }) });
  const { doc, calls } = s.review();
  assert.deepEqual(calls, BOTH);
  assert.equal(doc.runStatus, 'awaiting_verdict');
  assert.deepEqual(doc.findings.map(f => [f.id, f.status, f.severity, f.recommendation]), [['R1:F1', 'agreed', 'non-blocking', 'guard b']]);
  assert.doesNotMatch(JSON.stringify(doc), /suggestion|a \/ b : 0/, 'the agent never gets the patch');
});

test('the judge runs only when it is on and the reviewers really disagree', (t) => {
  const review = (config, answers) => {
    const s = setup(t);
    s.configure(config);
    s.rules({ payloads: answers });
    const { calls, doc } = s.review();
    return { calls, doc, result: [calls, dispositions(doc)] };
  };
  assert.deepEqual(review({}, payloads(BLOCKER)).result, [BOTH, [['R1:F1', 'agreed', 'blocking']]]);
  const answers = payloads(BLOCKER, 'downgrade');
  answers.debate.verdicts[0].severity = 'non-blocking';
  const lowered = review({}, answers);
  assert.deepEqual(lowered.result, [BOTH, [['R1:F1', 'agreed', 'non-blocking']]]);
  assert.equal(lowered.doc.findings[0].debateNote, 'Lowered from blocking by the second reviewer: checked', 'the agent is told');
  assert.deepEqual(review({}, disputed(BLOCKER)).calls, ALL);
  const contested = [BOTH, [['R1:F1', 'contested', 'blocking']]];
  assert.deepEqual(review({ judge: undefined }, disputed(BLOCKER)).result, contested, 'off by default');
  const lanes = { 'review-final': { cli: 'codex', model: 'by-hand' } };
  assert.deepEqual(review({ judge: undefined, lanes }, disputed(BLOCKER)).calls, [...BOTH, 'final:by-hand'], 'naming a judge turns it on');
  assert.deepEqual(review({ mode: 'pair' }, disputed(BLOCKER)).result, contested, 'two reviewers without the judge');
});

test('with one reviewer, only the Lead reviews every round, also when it still sees an earlier blocker', (t) => {
  const s = setup(t);
  s.configure({ mode: 'single', challenger: undefined });
  s.rules({ payloads: payloads(BLOCKER) });
  const { doc, calls } = s.review();
  assert.deepEqual(calls, ['main:lead']);
  assert.deepEqual([dispositions(doc), doc.findings[0].debateVerdict], [[['R1:F1', 'agreed', 'blocking']], null]);
  assert.deepEqual(Object.keys(s.run().rounds[0].attempts[0].reviewers), ['main']);
  s.fix(false);
  const again = payloads(NOTE);
  again.main = { ...again.main, findings: [], prior_blockers: [{ id: 'R1:F1', status: 'still_present', evidence: 'app.js:1 still divides' }] };
  s.rules({ payloads: again });
  const second = s.review();
  assert.deepEqual(second.calls, ['main:lead'], second.stderr);
  assert.deepEqual(s.run().rounds[1].review.priorBlockers.map(p => [p.id, p.status]), [['R1:F1', 'still_present']]);
  assert.equal(s.run().warnings.some(w => /only one reviewer ran/.test(w)), false, 'the user chose it');
});

test('with one reviewer, a second reviewer the user resumes with runs for that review', (t) => {
  const s = setup(t);
  s.configure({ mode: 'single' });
  s.rules({ payloads: payloads(NOTE), crash: ['main'] });
  s.review();
  s.review(['--retry']);
  s.rules({ payloads: payloads(NOTE) });
  const refused = s.review(['resume', '--final-lane', 'review-final']);
  assert.deepEqual(refused.calls, []);
  assert.match(refused.stdout, /--final-lane needs a second reviewer/);
  assert.equal(s.run().rounds[0].attempts.length, 2, 'the refused resume used nothing up');
  assert.deepEqual(s.review(['resume', '--debate-lane', 'review-debate']).calls, BOTH);
});

test('review --local uses one reviewer, two, or the judge, as the mode says', (t) => {
  const s = setup(t);
  s.rules({ payloads: disputed(BLOCKER) });
  assert.deepEqual(s.standalone().calls, ALL);
  s.configure({ mode: 'pair' });
  assert.deepEqual(s.standalone().calls, [...BOTH, 'final:lead'], 'nobody rules on the findings afterwards, so the Lead does');
  s.configure({ mode: 'single', challenger: undefined });
  const single = s.standalone();
  assert.deepEqual([single.calls, single.final.shortCircuited, single.debate.skipped], [['main:lead'], true, true]);
  assert.match(single.stdout, /reviewer `codex`/);
  assert.doesNotMatch(single.stdout, /both reviewers|second/);
  assert.match(single.stdout, /\*\*P1\.\*\* b can be zero/);
  assert.deepEqual(s.standalone('--debate', 'claude').calls.map(call => call.split(':')[0]), ['main', 'debate', 'final'], 'a second reviewer on the command line runs once');
});

test('one reviewer checks the first round of a docs-only or tests-only change', (t) => {
  for (const [file, kind] of [['docs/setup.md', 'docs'], ['tests/app.test.js', 'tests'], ['AGENTS.md', null]]) {
    const s = setup(t, { file });
    s.rules({ payloads: payloads({ ...NOTE, file }) });
    const { calls, doc } = s.review();
    assert.deepEqual(calls, kind ? ['main:lead'] : BOTH, file);
    assert.deepEqual(dispositions(doc), [['R1:F1', 'agreed', 'non-blocking']]);
    assert.equal(doc.findings[0].debateVerdict, kind ? null : 'confirm');
    assert.equal(s.run().warnings.some(w => w === `round 1: only one reviewer ran, because the change only touches ${kind}`), Boolean(kind));
  }
  const s = setup(t, { file: 'docs/setup.md' });
  s.rules({ payloads: payloads({ ...BLOCKER, file: 'docs/setup.md' }) });
  assert.deepEqual(s.review().calls, ['main:lead']);
  s.fix();
  assert.deepEqual(s.review().calls, BOTH, 'a blocker brings the second reviewer in');
});

test('review --local skips the final stage for an agreed minor finding, but not when it would show a patch', (t) => {
  const s = setup(t);
  s.rules({ payloads: payloads(NOTE) });
  const skipped = s.standalone();
  assert.deepEqual([skipped.calls, skipped.hasFinalDir], [BOTH, false]);
  assert.deepEqual([skipped.final.shortCircuited, skipped.final.seconds], [true, 0]);
  s.rules({ payloads: payloads({ ...NOTE, ...PATCH }) });
  const shown = s.standalone();
  assert.deepEqual([shown.calls, shown.final.shortCircuited], [ALL, undefined]);
});

const reused = doc => doc.agents.filter(a => a.reusedFromAttempt).map(a => `${a.stage}<${a.reusedFromAttempt}`);

test('a retry reuses the stages that finished before one failed', async (t) => {
  await t.test('after one invalid field in the debate answer', (t) => {
    const s = setup(t);
    s.rules({ payloads: payloads(BLOCKER, 'maybe') });
    const failed = s.review();
    assert.deepEqual(failed.calls, BOTH);
    assert.equal(failed.doc.failureDetails.failureClass, 'bad_output');
    s.rules({ payloads: disputed(BLOCKER) });
    const { calls, doc } = s.review(['--retry']);
    assert.deepEqual(calls, ['debate:rival', 'final:judge']);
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
    assert.deepEqual(s.review().calls, ALL);
    assert.deepEqual(s.review(['--retry']).calls, ['final:judge']);
    s.rules({ payloads: disputed(BLOCKER) });
    const { calls, doc } = s.review(['resume']);
    assert.deepEqual(calls, ['final:judge']);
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
    assert.deepEqual(calls, ['debate:rival', 'final:judge']);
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

  await t.test('when a reviewer changed', (t) => {
    const s = failFinal(t);
    s.configure({ challenger: { cli: 'claude', model: 'other' } });
    assert.deepEqual(s.review(['--retry']).calls, ['debate:other', 'final:judge']);
  });
  await t.test('when an earlier answer changed', (t) => {
    const s = failFinal(t);
    s.configure({ lead: { cli: 'codex', model: 'other' } });
    s.rules({ payloads: disputed({ ...BLOCKER, claim: 'something else' }) });
    assert.deepEqual(s.review(['--retry']).calls, ['main:other', 'debate:rival', 'final:judge']);
  });
  await t.test('when a review option changed', (t) => {
    const s = failFinal(t);
    s.configure({ options: { webLookup: false } });
    assert.deepEqual(s.review(['--retry']).calls, ALL);
  });
  await t.test('when the inputs changed', (t) => {
    const s = failFinal(t);
    assert.deepEqual(s.review(['--retry'], { DEBATE_REVIEW_CONTEXT_INDEX: '0' }).calls, ALL);
  });
  await t.test('when the stated intent changed, but reuses it when the intent is the same', (t) => {
    const s = setup(t);
    const plan = (runId, finalBody) => { createRun(s.home, { schema: 'debate.run.v1', kind: 'plan', runId, status: 'finished', rounds: [], plan: { finalBody } }); return runId; };
    const [first, second] = [plan('11111111-1111-4111-8111-111111111111', '# Return zero for zero'), plan('22222222-2222-4222-8222-222222222222', '# Throw for zero')];
    s.rules({ payloads: disputed(BLOCKER), crash: ['final'] });
    assert.deepEqual(s.review(['--plan-run', first]).calls, ALL);
    assert.deepEqual(s.review(['--retry']).calls, ['final:judge'], 'the random tag around the intent does not count');
    // The plan of the run changes between the attempts, as --plan-run would do on a retry.
    const file = path.join(s.home, 'runs', s.runId, 'run.json');
    fs.writeFileSync(file, JSON.stringify({ ...s.run(), code: { ...s.run().code, planRunId: second } }));
    s.rules({ payloads: disputed(BLOCKER) });
    assert.deepEqual(s.review(['resume']).calls, ALL);
  });
  await t.test('when the user resumes with another lane', (t) => {
    const s = failFinal(t);
    s.rules({ payloads: disputed({ ...BLOCKER, claim: 'something else' }), crash: ['final'] });
    s.review(['--retry']);
    assert.deepEqual(s.review(['resume', '--main-lane', 'spare']).calls, ['main:spare', 'debate:rival', 'final:judge']);
  });
  await t.test('when an attempt broke the read-only rule', (t) => {
    const s = failFinal(t);
    const file = path.join(s.home, 'runs', s.runId, 'run.json');
    const run = JSON.parse(fs.readFileSync(file, 'utf8'));
    run.rounds[0].attempts[0].failure = 'read_only_violation';
    fs.writeFileSync(file, JSON.stringify(run));
    assert.deepEqual(s.review(['--retry']).calls, ALL);
  });
  await t.test('when the commit changed, even with the same diff', (t) => {
    const s = failFinal(t);
    const earlier = path.join(s.home, 'runs', s.runId, s.run().rounds[0].attempts[0].dir, 'backend');
    // The same earlier attempt, given straight to the backend, because a retry on another commit is refused.
    const again = () => s.backend({ reuseFrom: [{ attempt: 1, dir: earlier }] });
    assert.deepEqual(again(), ['final:judge']);
    s.commit('export const div = (a, b) => a / b;\n', '--amend', '-m', 'reworded');
    const refused = s.review(['--retry']);
    assert.notEqual(refused.status, 0);
    assert.deepEqual(refused.calls, []);
    assert.deepEqual(again(), ALL);
  });
  await t.test('when the earlier attempt finished every stage or its artifacts are damaged', (t) => {
    const dir = makeTmp('code-stages-');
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
