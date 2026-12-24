import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  parseRelayUsage,
  freezeSuite,
  checkoutCodeRound,
  checkoutPlanRepo,
  analyzeSuite,
  compareReplayResults,
  buildTrialSchedule,
  renderAnalysisMarkdown,
  renderComparisonMarkdown,
  runReplay,
  validateFixtureId,
  matchCodeBlockers,
  matchPlanBlockers,
  resolvePlanAgentDirs,
} from '../scripts/replay-benchmark.mjs';
import { commitAll, git, makeRepo, makeTmp } from './helpers/repo.mjs';

const SCRIPT = path.resolve('scripts/replay-benchmark.mjs');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|OPENCODE_)/.test(name)) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });

const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const writeJson = (file, doc) => write(file, JSON.stringify(doc));
const mode = (...parts) => fs.statSync(path.join(...parts)).mode & 0o777;

/** What a reviewer CLI leaves behind. Codex and OpenCode report their tokens in events.jsonl, Claude in result.json. */
function writeRelay(dir, result, events = []) {
  writeJson(path.join(dir, 'result.json'), { status: 'completed', ...result });
  if (events.length) write(path.join(dir, 'events.jsonl'), `${events.map(e => JSON.stringify(e)).join('\n')}\n`);
}
const codexTurn = (input, output, cached = 0) => ({ type: 'turn.completed', usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } });
const claudeResult = (totalCostUsd, input, read, created, output) => ({ totalCostUsd, usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: created, output_tokens: output } });
const stepFinish = (cost, tokens) => ({ type: 'step_finish', part: { cost, ...(tokens && { tokens: { input: tokens[0], output: tokens[1], reasoning: tokens[2], cache: { read: tokens[3], write: tokens[4] } } }) } });

function setup(t) {
  const dir = makeTmp('debate-bench-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...parts) => path.join(dir, ...parts);
  return {
    at,
    /** Save a run of the workflow, with the plan text of each round if it is a plan. */
    saveRun: (runId, { plans = [], ...run }) => {
      plans.forEach((text, i) => write(at('home', 'runs', runId, `round-${i + 1}`, 'plan.md'), text));
      writeJson(at('home', 'runs', runId, 'run.json'), { schema: 'debate.run.v1', runId, seat: 'claude', ...run });
      return at('home', 'runs', runId);
    },
    freeze: (manifest, name = 'suite') => { freezeSuite({ home: at('home'), outDir: at(name), manifest }); return at(name); },
    /** A stand-in for debate.mjs. `body` answers a command with `reply`; any other command fails. */
    stubCli: (body) => {
      write(at('stub-cli.mjs'), `import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2), home = process.env.DEBATE_HOME;
const command = argv.slice(0, 2).join(' ');
const option = flag => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null;
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, doc) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(doc)); };
const relay = (dir, input, output, cached) => {
  writeJson(path.join(dir, 'result.json'), { status: 'completed' });
  writeJson(path.join(dir, 'events.jsonl'), { type: 'turn.completed', usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cached } });
};
const reply = (doc, status = 0) => { console.log(JSON.stringify({ ok: true, runStatus: 'awaiting_verdict', findings: [], assumptions: [], contests: [], ...doc })); process.exit(status); };
const runFile = id => path.join(home, 'runs', id, 'run.json'), attemptDir = (id, round) => path.join(home, 'runs', id, 'round-' + round, 'attempt-1');
${body}
process.exit(2);
`);
      return at('stub-cli.mjs');
    },
  };
}

const NULL_BLOCKER = { severity: 'blocking', status: 'agreed', file: 'app.js', line_start: 2, line_end: 2, claim: 'Null input returns NaN' };

/** A base commit, then two versions of one amended candidate commit. */
function candidateRepo(dir) {
  const calc = body => `export function calc(x) {\n${body}}\n`;
  makeRepo(dir, { 'app.js': calc('  return x + 1;\n') });
  const baseSha = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'app.js'), calc('  return x * 2;\n'));
  const r1Sha = commitAll(dir, 'feat: round 1');
  fs.writeFileSync(path.join(dir, 'app.js'), calc('  if (x == null) return 0;\n  return x * 2;\n'));
  git(dir, 'commit', '-q', '-a', '--amend', '-m', 'feat: round 2');
  return { baseSha, r1Sha, r2Sha: git(dir, 'rev-parse', 'HEAD') };
}

test('parseRelayUsage parses Claude, Antigravity, Codex, and OpenCode complete and partial-step lower bounds uniformly', (t) => {
  const { at } = setup(t);
  const start = { type: 'step_start' };
  for (const [name, implementer, result, events, expected] of [
    ['Claude', 'claude', claudeResult(0.42, 100, 900, 200, 55), [], { usage: { input: 1200, cacheRead: 900, cacheWrite: 200, output: 55 }, costUsd: 0.42, partial: false }],
    // Antigravity's cached tokens are not part of input_tokens.
    ['Antigravity', 'agy', { usage: { input_tokens: 100, cache_read_tokens: 900, output_tokens: 55 } }, [], { usage: { input: 1000, cacheRead: 900, output: 55 } }],
    ['Codex, two turns', 'codex', {}, [codexTurn(5000, 120, 3000), { type: 'turn.completed', usage: { input_tokens: 6000, cached_input_tokens: 4500, cache_write_input_tokens: 250, output_tokens: 80 } }],
      { usage: { input: 11000, cacheRead: 7500, cacheWrite: 250, output: 200 }, costUsd: null, partial: false }],
    ['OpenCode', 'opencode', {}, [start, stepFinish(0.25, [1000, 50, 30, 500, 100]), start, stepFinish(0.5, [1200, 70, 20, 800, 0])],
      { usage: { input: 3600, cacheRead: 1300, cacheWrite: 100, output: 170 }, costUsd: 0.75, partial: false, stepsStarted: 2, stepsFinished: 2 }],
    ['OpenCode without its last step_finish', 'opencode', {}, [start, stepFinish(0.12, [2000, 40, 10, 400, 0]), start],
      { usage: { input: 2400, cacheRead: 400, cacheWrite: 0, output: 50 }, partial: true, stepsStarted: 2, stepsFinished: 1 }],
    ['OpenCode with a step that reports only its cost', 'opencode', {}, [start, stepFinish(0.1, [1500, 30, undefined, 0, 0]), start, stepFinish(0.05)],
      { usage: { input: 1500, cacheRead: 0, cacheWrite: 0, output: 30 }, partial: true }],
  ]) {
    writeRelay(at(name), result, events);
    const parsed = parseRelayUsage(implementer, at(name));
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(parsed[key], value, `${name}: ${key}`);
  }
});

test('freezeSuite creates offline git bundles and keeps expected findings strictly outside reviewer checkouts', (t) => {
  const { at, saveRun, freeze } = setup(t);
  const repo = at('repo');
  const { baseSha, r1Sha, r2Sha } = candidateRepo(repo);
  const [codeRunId, planRunId] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];

  // Round 1 raises an advisory that the final stage turns into a blocker, round 2 is clean.
  const backend = round => at('home', 'runs', codeRunId, `round-${round}`, 'attempt-1', 'backend');
  writeRelay(path.join(backend(1), 'main'), {}, [codexTurn(10000, 300, 6000)]);
  writeRelay(path.join(backend(1), 'debate'), claudeResult(0.25, 1000, 4000, 500, 200));
  writeRelay(path.join(backend(1), 'final'), {}, [codexTurn(3000, 150, 2000)]);
  writeRelay(path.join(backend(2), 'main'), {}, [codexTurn(8000, 100, 5000)]);
  writeRelay(path.join(backend(2), 'debate'), claudeResult(0.15, 500, 2000, 200, 80));
  const [codex, claude] = [{ implementer: 'codex', lane: 'review-main' }, { implementer: 'claude', lane: 'review-debate' }];
  const finding = { ...NULL_BLOCKER, id: 'F1' };
  const saveBackend = (round, head, findings, final) => writeJson(path.join(backend(round), 'run.json'), {
    schema: 'debate-review.run.v1', local: true,
    stages: {
      main: { seconds: 30, who: codex, doc: { schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Checked', findings: findings.map(({ status, ...f }) => ({ ...f, severity: 'non-blocking' })) } },
      debate: { seconds: 20, who: claude, doc: { schema: 'debate-review.debate.v1', head, verdicts: findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Confirmed' })), new_findings: [] } },
      final: { ...final, doc: { schema: 'debate-review.final.v1', head, summary: 'Checked', findings } },
    },
  });
  saveBackend(1, r1Sha, [finding], { seconds: 10, who: codex });
  saveBackend(2, r2Sha, [], { seconds: 0, shortCircuited: true });
  const codeRound = (round, candidateCommit, findings, verdicts, stages) => ({
    round, candidateCommit,
    attempts: [{
      attempt: 1, status: 'completed', seconds: 60, startedAt: `2026-12-14T10:0${round}:00.000Z`, finishedAt: `2026-12-14T10:0${round}:50.000Z`, dir: `round-${round}/attempt-1`, backend: { dir: backend(round) },
      agents: stages.map(([stage, implementer]) => ({ stage, implementer, seconds: 20 })),
    }],
    review: { summary: 'Checked', findings }, verdict: { verdicts },
  });
  saveRun(codeRunId, {
    kind: 'code', createdAt: '2026-12-14T10:00:00.000Z', finishedAt: '2026-12-14T10:03:00.000Z', status: 'finished', outcome: 'passed',
    orchestratorUsage: { input: 500000, cacheRead: 495000, cacheWrite: 4000, output: 1000, nonAdditive: true },
    code: { worktreeRoot: repo, baseSha, branch: 'feat/test', candidateCommit: r2Sha },
    rounds: [
      codeRound(1, r1Sha, [{ ...finding, id: 'R1:F1', backendId: 'F1' }], [{ id: 'R1:F1', verdict: 'confirm', fixed: true, reason: 'Fixed null guard' }], [['main', 'codex'], ['debate', 'claude'], ['final', 'codex']]),
      codeRound(2, r2Sha, [], [], [['main', 'codex'], ['debate', 'claude']]),
    ],
  });

  const attempt = at('home', 'runs', planRunId, 'round-1', 'attempt-1');
  writeRelay(path.join(attempt, 'relay'), {}, [codexTurn(20000, 400, 10000)]);
  writeRelay(path.join(attempt, 'relay-secondary-1'), {}, [{ type: 'step_start' }, stepFinish(0.3, [30000, 500, 100, 0, 0]), { type: 'step_start' }]);
  saveRun(planRunId, {
    plans: ['# Plan\n\nStep 1: update calc.\n'],
    kind: 'plan', cwd: repo, repoHead: r2Sha, createdAt: '2026-12-14T11:00:00.000Z', finishedAt: '2026-12-14T11:04:00.000Z', status: 'finished', outcome: 'completed',
    orchestratorUsage: { input: 200000, cacheRead: 198000, cacheWrite: 1000, output: 500, nonAdditive: true },
    rounds: [{
      round: 1, planPath: 'round-1/plan.md',
      attempts: [{
        attempt: 1, status: 'completed', seconds: 210, startedAt: '2026-12-14T11:00:10.000Z', finishedAt: '2026-12-14T11:03:40.000Z', dir: 'round-1/attempt-1',
        agents: [{ stage: 'primary', implementer: 'codex', model: 'gpt-6.2-sol', seconds: 120 }, { stage: 'secondary-1', implementer: 'opencode', model: 'agent-platform/google/gemini-4-neon', seconds: 210 }],
      }],
      review: { rating: 8, summary: 'Looks good', findings: [], assumptions: [], contests: [] },
      verdict: { verdicts: [], assumptions: [] },
    }],
  });

  const suite = freeze([
    { id: 'code-escalated', kind: 'code', runId: codeRunId, repoPath: repo, tags: ['multi-round', 'escalated-advisory'] },
    { id: 'plan-neon', kind: 'plan', runId: planRunId, repoPath: repo, tags: ['codex-neon', 'single-round'] },
  ]);
  assert.equal(readJson(suite, 'suite.json').fixtures.length, 2);
  assert.deepEqual(readJson(suite, 'fixtures', 'code-escalated', 'expected.json').knownBlockers.map(b => [b.id, b.escalatedByFinal]), [['R1:F1', true]]);

  // The bundle must work without the original repository.
  fs.rmSync(repo, { recursive: true, force: true });
  const checkout = at('checkout');
  checkoutCodeRound(suite, 'code-escalated', 1, checkout);
  assert.deepEqual(['app.js', 'expected.json'].map(name => fs.existsSync(path.join(checkout, name))), [true, false]);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), r1Sha);

  const analysis = analyzeSuite(suite);
  const summary = ({ fixtures, reviewerTokens, orchestratorNonAdditive, partialStepFinishAgents }) => [fixtures, reviewerTokens.input.total, orchestratorNonAdditive.input.total, partialStepFinishAgents];
  // Round 1 is 10000 + 5500 + 3000 and round 2 is 8000 + 2700; the orchestrator's tokens stay apart.
  assert.deepEqual(summary(analysis.code), [1, 29200, 500000, 0]);
  assert.deepEqual(summary(analysis.plan), [1, 50000, 200000, 1], 'the unfinished OpenCode step makes the plan total a lower bound');
  const md = renderAnalysisMarkdown(analysis);
  for (const text of [/Code Baseline/i, /Plan Baseline/i, /partial lower bound/i, /Orchestrator \(separate, non-additive\)/i]) assert.match(md, text);

  const dry = cli('run', '--suite', suite, '--out', at('dry-out'), '--variant', JSON.stringify({ name: 'test-variant', env: { TEST_OPT: '1' } }), '--repeats', '2', '--alternate', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr + dry.stdout);
  const { dryRun, schedule } = JSON.parse(dry.stdout);
  assert.deepEqual([dryRun, schedule.length], [true, 6], 'three rounds, twice');
  assert.deepEqual(schedule.slice(0, 2).map(s => s.order), [['baseline', 'variant'], ['variant', 'baseline']]);
});

test('buildTrialSchedule alternates baseline and variant execution order across repeats and fixtures', () => {
  const schedule = buildTrialSchedule(['f1', 'f2'].map(fixtureId => ({ fixtureId, round: 1, kind: 'code' })), { repeats: 2, alternate: true });
  assert.deepEqual(schedule.map(s => [s.fixtureId, s.repeat, s.order[0]]), [['f1', 1, 'baseline'], ['f2', 1, 'variant'], ['f1', 2, 'variant'], ['f2', 2, 'baseline']]);
});

test('compareReplayResults reports deltas and recall over valid pairs only, and warns about partial token counts', () => {
  const trial = (fixtureId, elapsedSec, inputTokens, extra) => ({ fixtureId, round: 1, elapsedSec, inputTokens, outputTokens: 500, blockersExpected: 1, blockersMatched: 1, invalidOutput: false, retries: 0, failovers: 0, partialSteps: 0, ...extra });
  const partial = { blockersExpected: 0, blockersMatched: 0, partialSteps: 1 };
  const cmp = compareReplayResults({
    baseline: { code: [trial('c1', 100, 20000)], plan: [trial('p1', 200, 50000, partial)] },
    variant: { code: [trial('c1', 80, 16000)], plan: [trial('p1', 150, 40000, partial)] },
  });
  const { elapsedDeltaPct, inputTokenDeltaPct, blockerRecallVariant, partialTokenWarning } = cmp.code;
  assert.deepEqual([elapsedDeltaPct, inputTokenDeltaPct, blockerRecallVariant, partialTokenWarning], [-20, -20, 1, false]);
  assert.equal(cmp.plan.partialTokenWarning, true);
  const md = renderComparisonMarkdown(cmp, { baselineName: 'base', variantName: 'var' });
  for (const text of [/Code \(base vs var\)/, /Plan \(base vs var\)/, /YES — do not promote/]) assert.match(md, text);

  const { code } = compareReplayResults({
    baseline: { code: [trial('c1', 100, 100), trial('c2', 100, 100)], plan: [] },
    variant: { code: [trial('c1', 100, 100), trial('c2', 5, null, { outputTokens: null, blockersMatched: 0, invalidOutput: true })], plan: [] },
  });
  assert.deepEqual([code.trials.pairedValid, code.trials.excludedPairs, code.inputTokenDeltaPct, code.elapsedDeltaPct], [1, 1, 0, 0]);
});

test('runReplay executes paired code and plan trials against a stub CLI with alternation and expected.json isolation', (t) => {
  const { at, saveRun, freeze, stubCli } = setup(t);
  const repo = at('repo');
  const { baseSha, r1Sha } = candidateRepo(repo);
  const [codeRunId, planRunId] = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'];
  const attempts = [{ attempt: 1, status: 'completed', seconds: 10, agents: [] }];
  saveRun(codeRunId, {
    kind: 'code', outcome: 'passed', code: { worktreeRoot: repo, baseSha, candidateCommit: r1Sha },
    rounds: [{ round: 1, candidateCommit: r1Sha, attempts, review: { findings: [{ ...NULL_BLOCKER, id: 'R1:F1', backendId: 'F1' }] }, verdict: { verdicts: [{ id: 'R1:F1', verdict: 'confirm', fixed: true }] } }],
  });
  saveRun(planRunId, {
    plans: ['# Sample Plan\n\nStep 1.\n'], kind: 'plan', cwd: repo, repoHead: r1Sha, outcome: 'completed',
    rounds: [{ round: 1, planPath: 'round-1/plan.md', attempts, review: { rating: 8, findings: [] }, verdict: { verdicts: [] } }],
  });
  const suiteDir = freeze([{ id: 'c1', kind: 'code', runId: codeRunId, repoPath: repo }, { id: 'p1', kind: 'plan', runId: planRunId, repoPath: repo }]);

  const cliPath = stubCli(`const isVariant = process.env.VARIANT_FLAG === '1';
if (fs.existsSync(path.join(option('--repo-dir') || option('--cwd'), 'expected.json'))) process.exit(99);
if (argv[0] === 'review') {
  const outDir = option('--out-dir');
  relay(path.join(outDir, 'main'), isVariant ? 8000 : 10000, 100);
  writeJson(path.join(outDir, 'run.json'), {
    schema: 'debate-review.run.v1', local: true, failovers: [],
    stages: {
      main: { who: { implementer: 'codex' }, doc: { schema: 'debate-review.findings.v1', findings: [] } },
      final: { who: { implementer: 'codex' }, doc: { schema: 'debate-review.final.v1', findings: [${JSON.stringify({ ...NULL_BLOCKER, id: 'F1' })}] } },
    },
  });
  process.exit(0);
}
if (command === 'plan review') {
  const runId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  relay(path.join(attemptDir(runId, 1), 'relay'), isVariant ? 15000 : 20000, 200);
  writeJson(runFile(runId), { runId, kind: 'plan', rounds: [{ round: 1, attempts: [{ attempt: 1, agents: [{ stage: 'primary', implementer: 'codex' }] }], ...(process.env.OMIT_PLAN_REVIEW ? {} : { review: { rating: 8, findings: [] } }) }] });
  reply({ runId, rating: 8, artifacts: { attemptDir: attemptDir(runId, 1) } });
}`);
  const replay = (name, variantEnv, options) => runReplay({ suiteDir, outDir: at(name), baselineSpec: { name: 'baseline', env: {} }, variantSpec: { name: 'variant', env: variantEnv }, cliPath, ...options });

  const { comparison } = replay('replay-out', { VARIANT_FLAG: '1' }, { repeats: 1, alternate: true });
  assert.deepEqual([comparison.code.inputTokenDeltaPct, comparison.code.blockerRecallVariant], [-20, 1]);
  assert.deepEqual([comparison.plan.inputTokenDeltaPct, comparison.plan.reliability.variantInvalid], [-25, 0]);
  const analyzed = cli('analyze', '--results', at('replay-out', 'results.json'), '--format', 'markdown');
  assert.equal(analyzed.status, 0, analyzed.stderr);
  for (const text of [/-20%/, /-25%/]) assert.match(analyzed.stdout, text);

  // A plan trial whose replayed round has no recorded review is invalid live, matching what rescore accepts.
  const { results } = replay('lost-review-out', { OMIT_PLAN_REVIEW: '1' }, { kindFilter: 'plan' });
  assert.deepEqual([results.baseline.plan[0].invalidOutput, results.variant.plan[0].invalidOutput], [false, true]);
  const rescored = cli('rescore', '--suite', suiteDir, '--results', at('lost-review-out', 'results.json'));
  assert.equal(rescored.status, 0, rescored.stderr);

  assert.throws(() => replay('replay-out', {}), /already exists and is not empty/);
});

test('fixture IDs that leave the suite folder or appear twice are refused', (t) => {
  const { freeze } = setup(t);
  for (const id of ['../../escape', 'a/b']) assert.throws(() => validateFixtureId(id), /invalid fixture id/, id);
  assert.throws(() => freeze([{ id: 'dup', kind: 'code' }, { id: 'dup', kind: 'code' }]), /duplicate fixture id/);
});

test('a frozen suite is private, counts retries and failovers, keeps a root commit, and replays without project instructions or leaked credentials', (t) => {
  const { at, saveRun, freeze, stubCli } = setup(t);
  const repo = at('repo');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{"hooks":{}}\n');
  makeRepo(repo, { 'CLAUDE.md': '# Untrusted instructions\n', 'index.js': 'export const ok = true;\n' });
  const rootSha = git(repo, 'rev-parse', 'HEAD');
  const emptyTree = git(repo, 'hash-object', '-t', 'tree', '/dev/null');
  const [codeRunId, planRunId] = ['55555555-5555-4555-8555-555555555555', '66666666-6666-4666-8666-666666666666'];

  // A review of the first commit of the repository that needed a second attempt.
  const codeAttempt = (attempt, status, input, output) => {
    writeRelay(at('home', 'runs', codeRunId, 'round-1', `attempt-${attempt}`, 'backend', 'main'), { status }, [codexTurn(input, output)]);
    return { attempt, status, seconds: 10, dir: `round-1/attempt-${attempt}`, agents: [{ stage: 'main', implementer: 'codex', seconds: 10 }] };
  };
  saveRun(codeRunId, {
    kind: 'code', outcome: 'passed', code: { worktreeRoot: repo, baseSha: emptyTree, candidateCommit: rootSha },
    rounds: [{
      round: 1, candidateCommit: rootSha, attempts: [codeAttempt(1, 'failed', 10000, 100), codeAttempt(2, 'completed', 5000, 50)],
      review: { attempt: 2, findings: [] }, verdict: { verdicts: [] },
    }],
  });

  // Two plan rounds; in the first, a fallback lane replaced the primary reviewer.
  const planAttempt = (round, ...parts) => at('home', 'runs', planRunId, `round-${round}`, 'attempt-1', ...parts);
  writeRelay(planAttempt(1, 'relay'), { status: 'failed' }, [codexTurn(3000, 10)]);
  writeRelay(planAttempt(1, 'relay-fallback-1'), claudeResult(0.2, 7000, 0, 0, 90));
  writeRelay(planAttempt(2, 'relay'), {}, [codexTurn(4000, 40)]);
  const planRound = (round, agents, review, verdicts) => ({
    round, planPath: `round-${round}/plan.md`, planDigest: `d${round}`, attempts: [{ attempt: 1, status: 'completed', seconds: 30, dir: `round-${round}/attempt-1`, agents }],
    review: { summary: 'Checked', assumptions: [], contests: [], ...review }, verdict: { verdicts, contest_rulings: [], assumptions: [], missed: [] },
  });
  saveRun(planRunId, {
    plans: ['# Plan v1\n', '# Plan v2\n'], kind: 'plan', cwd: repo, repoHead: rootSha, outcome: 'completed',
    rounds: [
      planRound(1, [{ stage: 'primary', implementer: 'codex', seconds: 5, supersededByFailover: true }, { stage: 'primary', implementer: 'claude', seconds: 25 }],
        { rating: 6, findings: [{ id: 'F1', where: 'Step 1', severity: 'blocking', claim: 'Missing auth check' }] }, [{ id: 'F1', verdict: 'confirm', reason: 'added', change: 'added auth check' }]),
      planRound(2, [{ stage: 'primary', implementer: 'codex', seconds: 20 }], { rating: 9, findings: [] }, []),
    ],
  });

  const suiteDir = freeze([{ id: 'root-code', kind: 'code', runId: codeRunId, repoPath: repo }, { id: 'plan-2r', kind: 'plan', runId: planRunId, repoPath: repo }]);
  assert.deepEqual([mode(suiteDir), mode(suiteDir, 'suite.json'), mode(suiteDir, 'fixtures', 'plan-2r', 'expected.json')], [0o700, 0o600, 0o600]);
  const analysis = analyzeSuite(suiteDir);
  assert.equal(analysis.code.reviewerTokens.input.total, 15000, 'both attempts');
  assert.equal(analysis.plan.reviewerTokens.input.total, 14000, 'the replaced reviewer, its fallback and round 2');

  assert.equal(checkoutCodeRound(suiteDir, 'root-code', 1, at('root-checkout')).emptyBase, true);
  assert.equal(git(at('root-checkout'), 'rev-parse', 'HEAD'), rootSha);
  checkoutPlanRepo(suiteDir, 'plan-2r', at('plan-checkout'));
  assert.deepEqual(['index.js', '.claude', 'CLAUDE.md'].map(name => fs.existsSync(at('plan-checkout', name))), [true, false, false]);

  const cliPath = stubCli(`if (command === 'plan review') {
  const seeded = option('--run'), runId = seeded || 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const run = seeded ? readJson(runFile(runId)) : { runId, kind: 'plan', rounds: [] };
  if (seeded) fs.writeFileSync(${JSON.stringify(at('seeded-rounds.txt'))}, String(run.rounds.length));
  const round = run.rounds.length + 1;
  relay(path.join(attemptDir(runId, round), 'relay'), 1000 * round, 10);
  run.rounds.push({ round, attempts: [{ attempt: 1, agents: [{ stage: 'primary', implementer: 'codex' }] }], review: { rating: 8, findings: [] } });
  writeJson(runFile(runId), run);
  reply({ runId, rating: 8, artifacts: { attemptDir: attemptDir(runId, round) } });
}`);
  const sentinel = 'SECRET_API_KEY_SENTINEL_99999';
  const payload = runReplay({
    suiteDir, outDir: at('replay'), kindFilter: 'plan', cliPath,
    baselineSpec: { name: 'base', env: { PROVIDER_API_KEY: sentinel } },
    variantSpec: { name: 'var', env: { PROVIDER_API_KEY: sentinel, OPT: '1' } },
  });
  assert.equal(fs.readFileSync(at('replay', 'results.json'), 'utf8').includes(sentinel), false, 'credential must never appear in results.json');
  assert.equal(JSON.stringify(payload).includes(sentinel), false, 'credential must never appear in stdout payload');
  assert.deepEqual(payload.variant.envKeys, ['OPT', 'PROVIDER_API_KEY']);
  assert.equal(fs.readFileSync(at('seeded-rounds.txt'), 'utf8'), '1', 'R2 plan replay must seed R1 history and pass --run');
  assert.deepEqual([mode(at('replay')), mode(at('replay', 'results.json'))], [0o700, 0o600]);

  fs.rmSync(path.join(suiteDir, 'snapshots', 'plan-2r.bundle'));
  assert.throws(() => checkoutPlanRepo(suiteDir, 'plan-2r', at('missing-out')), /missing frozen plan repository bundle/);
});

test('runReplay passes --prev-tree and prior-rounds.json on Round 2+ code replays when incremental mode is enabled without leaking Round 2 expected findings', (t) => {
  const { at, saveRun, freeze, stubCli } = setup(t);
  const repo = at('repo');
  const { baseSha, r1Sha, r2Sha } = candidateRepo(repo);
  const runId = '77777777-7777-4777-8777-777777777777';
  const round = (number, candidateCommit, claim, fixed) => ({
    round: number, candidateCommit, attempts: [{ attempt: 1, status: 'completed', seconds: 10, agents: [] }],
    review: { findings: [{ ...NULL_BLOCKER, id: `R${number}:F1`, backendId: 'F1', claim }] }, verdict: { verdicts: [{ id: `R${number}:F1`, verdict: 'confirm', fixed }] },
  });
  saveRun(runId, {
    kind: 'code', seat: 'codex', outcome: 'passed', code: { worktreeRoot: repo, baseSha, candidateCommit: r2Sha },
    rounds: [round(1, r1Sha, 'Null input returns NaN', false), round(2, r2Sha, 'SECRET_R2_FINDING_DO_NOT_LEAK: null input still returns NaN', true)],
  });
  const suiteDir = freeze([{ id: 'code-2r', kind: 'code', runId, repoPath: repo }]);

  const cliPath = stubCli(`const prevTree = option('--prev-tree'), prior = option('--prior-rounds'), outDir = option('--out-dir');
fs.appendFileSync(${JSON.stringify(at('seen.jsonl'))}, JSON.stringify({ incremental: process.env.DEBATE_INCREMENTAL_CODE_REVIEW, prevTree, prior: prior && readJson(prior) }) + '\\n');
relay(path.join(outDir, 'main'), prevTree ? 5000 : 10000, 50);
writeJson(path.join(outDir, 'run.json'), {
  schema: 'debate-review.run.v1', local: true, failovers: [], incremental: { active: Boolean(prevTree), fallbackReason: null },
  stages: {
    main: { who: { implementer: 'codex' }, doc: { schema: 'debate-review.findings.v1', findings: [] } },
    final: { who: { implementer: 'codex' }, doc: { schema: 'debate-review.final.v1', findings: [], ...(prevTree ? { prior_blockers: [{ id: 'R1:F1', status: 'still_present', evidence: 'app.js:2 still unguarded' }] } : {}) } },
  },
});
process.exit(0);`);
  const replay = (name, options) => runReplay({
    suiteDir, outDir: at(name), cliPath, ...options,
    baselineSpec: { name: 'base', env: { DEBATE_INCREMENTAL_CODE_REVIEW: '0' } }, variantSpec: { name: 'inc', env: { DEBATE_INCREMENTAL_CODE_REVIEW: '1' } },
  }).results;

  const { variant } = replay('all-rounds');
  const seen = fs.readFileSync(at('seen.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const incremental = seen.find(call => call.incremental === '1' && call.prevTree);
  assert.ok(incremental, 'Round 2 incremental trial must receive --prev-tree and --prior-rounds');
  assert.match(incremental.prevTree, /^[0-9a-f]{40}$/);
  assert.deepEqual(incremental.prior.carriedBlockers.map(b => b.id), ['R1:F1']);
  assert.equal(JSON.stringify(incremental.prior).includes('SECRET_R2_FINDING_DO_NOT_LEAK'), false, 'must never leak current-round expected findings');
  assert.equal(seen.some(call => call.incremental === '0' && call.prevTree), false, 'baseline must not receive --prev-tree');
  assert.equal(variant.code.find(r => r.round === 2).blockersMatched, 1, 'carried blocker kept via prior_blockers still_present must count toward Round 2 recall');

  const secondOnly = replay('round-2-only', { minRound: 2 });
  assert.deepEqual([secondOnly.baseline, secondOnly.variant].map(arm => arm.code.map(r => r.round)), [[2], [2]]);
  for (const [flags, expected] of [
    [['--min-round', '2'], [2]],
    [['--max-round', '1'], [1]],
    [['--min-round', '0'], /min-round/i],
    [['--min-round', '2', '--max-round', '1'], /max-round/i],
    [['--repeats', '0'], /repeats/i],
  ]) {
    const dry = cli('run', '--suite', suiteDir, '--out', at('dry-out'), '--variant', '{"name":"v"}', '--dry-run', ...flags);
    if (expected instanceof RegExp) assert.match(dry.stderr, expected, flags.join(' '));
    else assert.deepEqual(JSON.parse(dry.stdout).schedule.map(s => s.round), expected, flags.join(' '));
    assert.equal(dry.status, expected instanceof RegExp ? 2 : 0, flags.join(' '));
  }
});

test('known blockers are matched one to one, by curated keywords or claim, not by line proximity', () => {
  const codeMjs = 'skills/cross-agent-review/scripts/code.mjs';
  const blocking = (file, line_start, claim) => ({ severity: 'blocking', status: 'agreed', file, line_start, claim });
  const agentFiles = {
    id: 'R2:F3', round: 2, file: codeMjs, line_start: 578,
    claim: 'Agent instruction files without a Markdown extension bypass the mandatory second review.',
    keywords: [['agent instruction', 'cursor', 'agents.md'], ['extension', 'markdown', 'cursor']],
  };
  const secretScan = {
    id: 'R1:F2', round: 1, file: codeMjs, line_start: 583,
    claim: 'Code-only advisory amendments can receive a passed receipt containing a newly introduced credential.',
    keywords: [['secret', 'credential'], ['advisory', 'code-only']],
  };

  // Eight lines away in the same function, but a different defect.
  const credentialAt570 = blocking(codeMjs, 570, "A code-only advisory amendment can still receive a passed receipt with a new credential when Git suppresses the file's textual diff.");
  assert.deepEqual(matchCodeBlockers([agentFiles], [credentialAt570]), []);
  assert.deepEqual(matchCodeBlockers([agentFiles], [blocking(codeMjs, 578, 'A fixed advisory can let changes to Cursor agent instructions skip another review round.')]), ['R2:F3']);

  // The real defect reported in the scanner's file counts; a nearby unrelated finding in the expected file does not.
  assert.deepEqual(matchCodeBlockers([secretScan], [
    blocking(codeMjs, 574, 'Cursor instruction changes can receive an agreed stop through the advisory path.'),
    blocking('skills/cross-agent-review/scripts/lib/editorial.mjs', 137, 'The amendment secret scan omits context lines and skips code-only advisory amendments entirely.'),
  ]), ['R1:F2']);

  // Without keywords, nearness alone no longer counts: the claims must share vocabulary.
  const { keywords, ...uncurated } = agentFiles;
  assert.ok(keywords);
  assert.deepEqual(matchCodeBlockers([uncurated], [credentialAt570]), []);

  // The uncurated fallback needs a named file and numeric lines on both sides, not just shared claim words.
  const nanClaim = 'Null input makes calc return NaN in the summary';
  const nearby = blocking('app.js', 12, 'calc returns NaN when the input is null');
  assert.deepEqual(matchCodeBlockers([{ id: 'R1:F1', file: 'app.js', line_start: 10, claim: nanClaim }], [nearby]), ['R1:F1']);
  assert.deepEqual(matchCodeBlockers([{ id: 'R1:F1', file: 'app.js', claim: nanClaim }], [nearby]), [], 'expected blocker without a line');
  assert.deepEqual(matchCodeBlockers([{ id: 'R1:F1', line_start: 10, claim: nanClaim }], [nearby]), [], 'expected blocker without a file');
  assert.deepEqual(matchCodeBlockers([{ id: 'R1:F1', file: 'app.js', line_start: 10, claim: nanClaim }], [{ ...nearby, line_start: undefined }]), [], 'finding without a line');

  const nanBlocker = (id, line_start) => ({ id, file: 'app.js', line_start, claim: 'calc returns NaN for null input' });
  assert.equal(matchCodeBlockers([nanBlocker('R1:F1', 10), nanBlocker('R1:F2', 30)], [blocking('app.js', 20, 'Null input makes calc return NaN')]).length, 1, 'one finding cannot satisfy two blockers');

  const auth = { id: 'F1', round: 1, where: 'Step 2 auth', claim: 'Missing token expiration validation on refresh endpoint' };
  assert.deepEqual(matchPlanBlockers([auth], [{ severity: 'blocking', where: 'Step 9 docs', claim: 'Typo in changelog heading' }]), []);
  assert.deepEqual(matchPlanBlockers([auth], [{ severity: 'blocking', where: 'Step 2 auth', claim: 'Refresh endpoint lacks token expiration validation' }]), ['R1:F1']);

  // Plan blockers: shared section and domain words are not enough once keywords are curated.
  const reindex = {
    id: 'F1', round: 1, where: 'Step 3, price lookup',
    claim: 'pandas.Series(prices, index=sku) reindexes prices by SKU instead of pairing values positionally.',
    keywords: [['pandas.series(', 'series(prices'], ['index=sku', 'reindex']],
  };
  assert.deepEqual(matchPlanBlockers([reindex], [{ severity: 'blocking', where: 'Step 3, price lookup', claim: 'Trimming the SKU before the lookup changes which catalog rows the query returns.' }]), []);
  assert.deepEqual(matchPlanBlockers([reindex], [{ severity: 'blocking', where: 'Step 3', claim: 'Building the lookup with pandas.Series(prices, index=sku) aligns on the index and nulls every price.' }]), ['R1:F1']);
});

test('rescore re-scores saved code and plan trials and rejects keywords for unknown blockers', (t) => {
  const { at } = setup(t);
  const [suiteDir, outDir] = [at('suite'), at('replay')];
  const codeBlocker = { round: 2, id: 'R2:F3', file: 'code.mjs', line_start: 578, severity: 'blocking', orchestratorVerdict: 'confirm', fixed: true, claim: 'Agent instruction files without a Markdown extension bypass the mandatory second review.' };
  writeJson(path.join(suiteDir, 'fixtures', 'code-x', 'expected.json'), { id: 'code-x', kind: 'code', knownBlockers: [codeBlocker], findings: [codeBlocker] });
  writeJson(path.join(suiteDir, 'fixtures', 'code-x', 'blocker-keywords.json'), { 'R2:F3': [['agent instruction', 'cursor'], ['extension', 'markdown', 'cursor']] });
  const codeTrial = (arm, line_start, claim) => writeJson(path.join(outDir, `code-x-r2-rep1-${arm}`, 'run.json'), {
    stages: { final: { doc: { findings: [{ severity: 'blocking', status: 'agreed', file: 'code.mjs', line_start, claim }] } } },
  });
  codeTrial('baseline', 578, 'A fixed advisory can let changes to Cursor agent instructions skip another review round.');
  codeTrial('variant', 570, 'An advisory amendment can receive a passed receipt with a new credential when Git treats the file as binary.');

  // The baseline's replayed round 2 found nothing, and its seeded round 1 history holds a matching claim that must
  // not count; the variant's replayed round 2 holds the match.
  const planBlocker = { round: 2, id: 'F1', where: 'Step 2', severity: 'blocking', claim: 'Missing token expiration validation on refresh endpoint' };
  writeJson(path.join(suiteDir, 'fixtures', 'plan-x', 'expected.json'), { id: 'plan-x', kind: 'plan', knownBlockers: [planBlocker], findings: [planBlocker] });
  for (const arm of ['baseline', 'variant']) {
    writeJson(path.join(outDir, `plan-x-r2-rep1-${arm}`, 'debate-home', 'runs', 'run-1', 'run.json'), { rounds: [
      { round: 1, attempts: [], review: { findings: [{ id: 'F1', severity: 'blocking', where: 'Step 2', claim: 'Refresh endpoint lacks token expiration validation' }] } },
      { round: 2, attempts: [{ attempt: 1 }], review: { findings: arm === 'variant' ? [{ id: 'F1', severity: 'blocking', where: 'Step 2', claim: 'Refresh endpoint lacks token expiration validation' }] : [] } },
    ] });
  }

  const row = (fixtureId, arm) => ({ fixtureId, round: 2, repeat: 1, arm, elapsedSec: 10, inputTokens: 1, outputTokens: 1, blockersExpected: 1, blockersMatched: 1, invalidOutput: false });
  const resultsFile = path.join(outDir, 'results.json');
  writeJson(resultsFile, { baseline: { name: 'full' }, variant: { name: 'incremental' }, results: {
    baseline: { code: [row('code-x', 'full')], plan: [row('plan-x', 'full')] },
    variant: { code: [row('code-x', 'incremental')], plan: [row('plan-x', 'incremental')] },
  } });

  const rescore = (...flags) => cli('rescore', '--suite', suiteDir, '--results', resultsFile, ...flags);

  // A custom output file leaves the permissions of its existing directory alone.
  fs.mkdirSync(at('shared'));
  fs.chmodSync(at('shared'), 0o755);
  const res = rescore('--out', at('shared', 'comparison.json'), '--format', 'markdown');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(mode(at('shared')), 0o755);
  const { results: { baseline, variant }, comparison } = readJson(at('shared', 'comparison.json'));
  assert.deepEqual(baseline.code[0].matchedBlockerIds, ['R2:F3']);
  assert.equal(variant.code[0].blockersMatched, 0);
  assert.equal(baseline.plan[0].blockersMatched, 0, 'seeded history findings must not count for the replayed round');
  assert.deepEqual(variant.plan[0].matchedBlockerIds, ['R2:F1']);
  const recall = ({ blockerRecallBaseline, blockerRecallVariant, uncuratedBlockerTrials }) => [blockerRecallBaseline, blockerRecallVariant, uncuratedBlockerTrials];
  assert.deepEqual([recall(comparison.code), recall(comparison.plan)], [[1, 0, 0], [0, 1, 2]]);
  assert.match(res.stdout, /Known blocker recall \(keywords-1to1\): 1 -> 0\n/);
  assert.match(res.stdout, /2 trial\(s\) scored by the uncurated claim-word fallback/);
  assert.equal(readJson(resultsFile).results.variant.code[0].blockersMatched, 1, 'the original results stay untouched');

  /** Rescore with one file changed, or removed when `edit` returns nothing, and restore it. */
  const rescoreWith = (file, edit) => {
    const saved = fs.readFileSync(file, 'utf8');
    const doc = edit(JSON.parse(saved));
    if (doc) writeJson(file, doc); else fs.rmSync(file);
    const result = rescore();
    fs.writeFileSync(file, saved);
    return result;
  };
  const keywords = path.join(suiteDir, 'fixtures', 'code-x', 'blocker-keywords.json');
  // A trial recorded as valid whose review is gone fails rescoring instead of scoring zero matches.
  for (const [file, edit, error] of [
    [path.join(outDir, 'code-x-r2-rep1-variant', 'run.json'), () => null, /code-x-r2-rep1-variant: no readable final findings/],
    [path.join(outDir, 'plan-x-r2-rep1-baseline', 'debate-home', 'runs', 'run-1', 'run.json'), run => ({ rounds: run.rounds.filter(r => r.round === 1) }), /plan-x-r2-rep1-baseline: no recorded review for round 2/],
    [keywords, () => ({ 'R2:F9': [['agent']] }), /unknown blocker R2:F9/],
    [keywords, () => ({ 'R2:F3': [[]] }), /non-empty array of non-empty string arrays/],
  ]) {
    const failed = rescoreWith(file, edit);
    assert.equal(failed.status, 2, String(error));
    assert.match(failed.stderr, error);
  }
  // An invalid trial has no review to lose.
  fs.rmSync(path.join(outDir, 'code-x-r2-rep1-variant', 'run.json'));
  const invalid = rescoreWith(resultsFile, (doc) => { doc.results.variant.code[0].invalidOutput = true; return doc; });
  assert.equal(invalid.status, 0, invalid.stderr);
});

test('plan fixtures freeze the commit their run reviewed, never the repository HEAD at freeze time', (t) => {
  const { at, saveRun, freeze } = setup(t);
  const repo = at('repo');
  // Unlike the shared helper, these commits have fixed dates: without a recorded commit, the reflog decides by date.
  const commitOn = (date, message, text) => {
    fs.writeFileSync(path.join(repo, 'app.js'), text);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-a', '-m', message], { env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
    return git(repo, 'rev-parse', 'HEAD');
  };
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'app.js'), '');
  git(repo, 'add', '-A');
  const reviewedSha = commitOn('2026-12-01T10:00:00Z', 'reviewed', 'export const v = 1;\n');
  const laterSha = commitOn('2026-12-05T10:00:00Z', 'later', 'export const v = 2; // the planned work, landed later\n');

  let runs = 0;
  /** Freeze a new plan run as the only fixture. */
  const freezePlan = (run, manifest = { repoPath: repo }) => {
    runs += 1;
    const runId = `77777777-7777-4777-8777-${String(runs).padStart(12, '0')}`;
    saveRun(runId, {
      plans: ['# Plan\n'], kind: 'plan', cwd: repo, createdAt: '2026-12-03T00:00:00.000Z', outcome: 'completed',
      rounds: [{ round: 1, planPath: 'round-1/plan.md', attempts: [], review: { rating: 8, findings: [] }, verdict: { verdicts: [] } }], ...run,
    });
    const suite = freeze([{ id: 'p', kind: 'plan', runId, ...manifest }], `suite-${runs}`);
    return { suite, ...readJson(suite, 'fixtures', 'p', 'fixture.json') };
  };
  const beforeReflog = { createdAt: '2026-11-01T00:00:00.000Z' };
  const deleted = at('deleted-worktree');

  const byDate = freezePlan({});
  checkoutPlanRepo(byDate.suite, 'p', at('checkout'));
  assert.equal(fs.readFileSync(at('checkout', 'app.js'), 'utf8'), 'export const v = 1;\n');
  for (const [frozen, commit, source] of [
    [byDate, reviewedSha, 'reflog'],
    [freezePlan({ repoHead: laterSha }), laterSha, 'run'],
    [freezePlan(beforeReflog, { repoPath: repo, repoCommit: reviewedSha.slice(0, 7) }), reviewedSha, 'manifest'],
  ]) assert.deepEqual([frozen.repoCommit, frozen.repoCommitSource], [commit, source], source);

  for (const [label, run, manifest, error] of [
    ['older than the reflog, with no record and no pin', beforeReflog, { repoPath: repo }, /set repoCommit for p in the manifest/],
    ['an unknown pin', beforeReflog, { repoPath: repo, repoCommit: 'deadbeef' }, /manifest commit deadbeef is not in/],
    // Symbolic revisions resolve to the current tip, so commits must be hexadecimal.
    ['a pin to HEAD', beforeReflog, { repoPath: repo, repoCommit: 'HEAD' }, /manifest commit .* must be a hexadecimal commit ID/],
    ['a pin to a branch', beforeReflog, { repoPath: repo, repoCommit: 'master' }, /manifest commit .* must be a hexadecimal commit ID/],
    ['a recorded HEAD', { repoHead: 'HEAD' }, { repoPath: repo }, /run commit HEAD must be a hexadecimal commit ID/],
    ['a recorded commit of a worktree that is gone', { cwd: deleted, repoHead: reviewedSha }, {}, /no Git repository is available to freeze it from; set repoPath/],
    ['no record, and the checkout is gone', { cwd: deleted }, {}, /checkout .*deleted-worktree no longer exists; set repoPath and repoCommit/],
  ]) assert.throws(() => freezePlan(run, manifest), error, label);

  // Git translates its reflog warning; a translated warning must not let the oldest entry stand in.
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  write(at('bin', 'git'), `#!/bin/bash
case "$*" in
  *'HEAD@{'*) "${realGit}" "$@" 2> >(sed "s/only goes back to/ne remonte qu'à/" >&2); status=$?; wait; exit $status ;;
esac
exec "${realGit}" "$@"
`);
  fs.chmodSync(at('bin', 'git'), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${at('bin')}${path.delimiter}${savedPath}`;
  try {
    assert.throws(() => freezePlan(beforeReflog), /set repoCommit for p in the manifest/);
  } finally {
    process.env.PATH = savedPath;
  }

  // A run that recorded repoHead: null was reviewed outside Git, whatever became of its folder since.
  const outsideGit = { repoHead: null };
  assert.equal(freezePlan({ ...outsideGit, cwd: deleted }, {}).bundlePath, null);
  assert.equal(freezePlan({ ...outsideGit, cwd: makeRepo(at('later-repo')) }, {}).bundlePath, null, 'a repository only since the review');
});

test('runReplay --chain-plan-rounds chains R1 -> synthetic verdict -> R2 in one shared DEBATE_HOME and tracks per-agent resume metrics', (t) => {
  const { at, saveRun, freeze, stubCli } = setup(t);
  const repo = makeRepo(at('repo'));
  const runId = '88888888-8888-4888-8888-888888888888';
  const blocker = { id: 'F1', severity: 'blocking', where: 'Retries', claim: 'Retry loop unbounded' };
  const round = (number, review, verdicts) => ({ round: number, planPath: `round-${number}/plan.md`, attempts: [{ attempt: 1, status: 'completed', seconds: 10, agents: [] }], review, verdict: { verdicts } });
  saveRun(runId, {
    plans: ['# Plan\n## Retries\nRetry forever.\n', '# Plan\n## Retries\nCap retries at 3.\n'], kind: 'plan', cwd: repo, repoHead: git(repo, 'rev-parse', 'HEAD'), outcome: 'completed',
    rounds: [round(1, { rating: 6, findings: [blocker] }, [{ id: 'F1', verdict: 'confirm', change: 'Cap retries' }]), round(2, { rating: 9, findings: [] }, [])],
  });
  const suiteDir = freeze([{ id: 'plan-chain-2r', kind: 'plan', runId, repoPath: repo }]);
  assert.throws(() => runReplay({ suiteDir, outDir: at('bad-chain'), variantSpec: { name: 'v' }, chainPlanRounds: true, minRound: 2, dryRun: true }), /chain-plan-rounds requires --min-round 1/i);

  const cliPath = stubCli(`const canResume = process.env.DEBATE_PLAN_SESSION_REUSE === '1';
fs.appendFileSync(${JSON.stringify(at('calls.jsonl'))}, JSON.stringify({ command, home, canResume }) + '\\n');
if (command === 'plan review') {
  const runId = option('--run') || 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const run = option('--run') ? readJson(runFile(runId)) : { runId, kind: 'plan', rounds: [] };
  const round = run.rounds.length + 1, dir = attemptDir(runId, round), isResumed = round > 1 && canResume;
  const findings = round === 1 ? [${JSON.stringify({ ...blocker, evidence: 'plan.md:2' })}] : [];
  // A resumed Codex turn reports the totals of the whole session.
  relay(path.join(dir, 'relay'), isResumed ? 16000 : 12000, isResumed ? 200 : 100, isResumed ? 5500 : 2000);
  writeJson(path.join(dir, 'relay-secondary-1', 'result.json'), { status: 'completed', usage: { input_tokens: 500, cache_read_input_tokens: isResumed ? 3000 : 7000, cache_creation_input_tokens: 200, output_tokens: 80 }, totalCostUsd: 0.02 });
  const agent = (stage, implementer, model) => ({ stage, implementer, model, status: 'completed', sessionId: implementer + '-r1', ...(isResumed && { resumedSession: implementer + '-r1' }), seconds: 2 });
  run.rounds.push({ round, review: { findings }, attempts: [{ attempt: 1, agents: [{ ...agent('primary', 'codex', 'gpt-5.4'), ...(round === 1 && { usage: { input: 12000, cacheRead: 2000, cacheWrite: null, output: 100 } }) }, agent('secondary-1', 'claude', 'claude-sonnet')] }] });
  writeJson(runFile(runId), run);
  reply({ runId, round, rating: round === 1 ? 6 : 9, findings, assumptions: round === 1 ? [{ id: 'A1', decision: 'Cap?', recommended: '3', options: ['3', '5'] }] : [], artifacts: { attemptDir: dir } });
}
if (command === 'plan verdict') {
  const { verdicts, assumptions } = readJson(option('--verdicts'));
  if (!verdicts.some(x => x.id === 'F1') || !assumptions.some(x => x.id === 'A1')) process.exit(4);
  reply({ runStatus: 'continue' });
}`);
  const { results, comparison } = runReplay({
    suiteDir, outDir: at('chain-out'), kindFilter: 'plan', chainPlanRounds: true, cliPath,
    baselineSpec: { name: 'fresh', env: { DEBATE_PLAN_SESSION_REUSE: '0' } },
    variantSpec: { name: 'session-reuse', env: { DEBATE_PLAN_SESSION_REUSE: '1' } },
  });
  assert.deepEqual([results.baseline.plan.length, results.variant.plan.length], [2, 2]);
  const [baseline, variant] = [results.baseline, results.variant].map(arm => arm.plan.find(r => r.round === 2));
  assert.deepEqual([variant.chained, variant.resumedCount, baseline.resumedCount], [true, 2, 0]);
  assert.deepEqual(variant.agents.map(a => a.resumedSession), ['codex-r1', 'claude-r1']);
  const { inputTokens, cacheReadTokens, outputTokens } = variant.agents[0];
  assert.deepEqual([inputTokens, cacheReadTokens, outputTokens], [4000, 3500, 100], 'resumed Codex totals must not count round 1 again');
  assert.ok(comparison.plan.inputTokenDeltaPct < 0);

  const calls = fs.readFileSync(at('calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(c => c.canResume);
  assert.deepEqual(calls.map(c => c.command), ['plan review', 'plan verdict', 'plan review']);
  assert.equal(new Set(calls.map(c => c.home)).size, 1, 'all chained calls in one arm must share DEBATE_HOME');
});

test('replay-benchmark handles session-fallback relay dirs, normalized frozen Claude costs and Codex tokens, and later-round preflight failures', (t) => {
  const { at, saveRun, freeze, stubCli } = setup(t);
  assert.deepEqual(resolvePlanAgentDirs(at('attempt-1'), [
    { stage: 'primary', implementer: 'codex', supersededBySessionFallback: true },
    { stage: 'primary', implementer: 'codex', supersededByFailover: true },
    { stage: 'primary', implementer: 'claude' },
    { stage: 'secondary-1', implementer: 'claude', supersededBySessionFallback: true },
    { stage: 'secondary-1', implementer: 'claude' },
  ]).map(r => path.basename(r.dir)), ['relay', 'relay-fresh', 'relay-fallback-1', 'relay-secondary-1', 'relay-secondary-1-fresh']);
  assert.deepEqual(resolvePlanAgentDirs(at('attempt-1'), [
    { stage: 'primary', implementer: 'codex', supersededByFailover: true },
    { stage: 'primary', implementer: 'claude', supersededBySessionFallback: true },
    { stage: 'primary', implementer: 'claude' },
  ]).map(r => path.basename(r.dir)), ['relay', 'relay-fallback-1', 'relay-fallback-1-fresh'], 'a backup whose session was gone');

  // Claude reports the cost of the whole session in round 2; the run recorded what that round added.
  const runId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const relayDir = (round, name) => at('home', 'runs', runId, `round-${round}`, 'attempt-1', name);
  writeRelay(relayDir(1, 'relay'), { usage: { input_tokens: 100, output_tokens: 50 }, totalCostUsd: 2.2304334 });
  writeRelay(relayDir(2, 'relay'), { status: 'failed', error: 'No conversation found' });
  writeRelay(relayDir(2, 'relay-fresh'), { usage: { input_tokens: 200, output_tokens: 75 }, totalCostUsd: 3.0848998 });
  // Codex reports the tokens of the whole session, and older runs stored them as the usage of the round.
  writeRelay(relayDir(1, 'relay-secondary-1'), {}, [codexTurn(400, 20)]);
  writeRelay(relayDir(2, 'relay-secondary-1'), {}, [codexTurn(1000, 50)]);
  const claude = { stage: 'primary', implementer: 'claude', model: 'claude-fable-5-2', status: 'completed' };
  const codex = { stage: 'secondary-1', implementer: 'codex', status: 'completed', sessionId: 'codex-r1' };
  const round = (number, rating, agents) => ({ round: number, planPath: `round-${number}/plan.md`, review: { rating, findings: [] }, attempts: [{ attempt: 1, dir: `round-${number}/attempt-1`, agents }] });
  saveRun(runId, {
    plans: ['# Plan\nRound 1.\n', '# Plan\nRound 2.\n'], kind: 'plan', cwd: at(), repoHead: null,
    rounds: [
      round(1, 6, [{ ...claude, seconds: 10, cost: 2.2304334 }, { ...codex, usage: { input: 400, output: 20 } }]),
      round(2, 9, [{ ...claude, status: 'failed', supersededBySessionFallback: true, seconds: 1 }, { ...claude, seconds: 5, cost: 0.8544664, cumulativeSessionCost: 3.0848998 },
        { ...codex, resumedSession: 'codex-r1', usage: { input: 1000, output: 50 } }]),
    ],
  });
  const suiteDir = freeze([{ id: 'plan-resumed-cost', kind: 'plan', runId }]);
  assert.equal(Number(analyzeSuite(suiteDir).plan.reviewerTokens.costUsd.total.toFixed(7)), 3.0848998, 'frozen Claude cost must not double-count Round 1');
  const fixture = readJson(suiteDir, 'fixtures', 'plan-resumed-cost', 'fixture.json');
  assert.equal(fixture.rounds.find(r => r.round === 2).agents[1].usage.input, 200, 'fresh relay usage must be read from relay-fresh');
  const frozenCodex = fixture.rounds.find(r => r.round === 2).agents[2].usage;
  assert.deepEqual([frozenCodex.input, frozenCodex.output], [600, 30], 'frozen Codex tokens must not count round 1 again');

  // When the checks before round 2 fail, the CLI still replies with the review of round 1.
  const cliPath = stubCli(`if (command === 'plan review') {
  const runId = option('--run') || 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', dir = attemptDir(runId, 1);
  const doc = { runId, round: 1, rating: 6, artifacts: { attemptDir: dir } };
  if (option('--run')) reply({ ...doc, findings: [{ id: 'F1' }] }, 1);
  writeJson(path.join(dir, 'relay', 'result.json'), { status: 'completed', usage: { input_tokens: 9000, output_tokens: 300 }, totalCostUsd: 1.5 });
  writeJson(runFile(runId), { runId, kind: 'plan', rounds: [{ round: 1, review: { findings: [] }, attempts: [{ attempt: 1, dir: 'round-1/attempt-1', agents: [{ stage: 'primary', implementer: 'claude', status: 'completed', seconds: 8, cost: 1.5 }] }] }] });
  reply(doc);
}
if (command === 'plan verdict') reply({ runStatus: 'continue' });`);
  const replay = name => runReplay({ suiteDir, outDir: at(name), kindFilter: 'plan', chainPlanRounds: true, baselineSpec: { name: 'base' }, variantSpec: { name: 'var' }, cliPath });
  const { invalidOutput, inputTokens, rating, agents } = replay('preflight-out').results.baseline.plan.find(r => r.round === 2);
  assert.deepEqual({ invalidOutput, inputTokens, rating, agents }, { invalidOutput: true, inputTokens: null, rating: null, agents: [] }, 'nothing is taken over from round 1');

  fixture.rounds[0].round = `x/../../${path.basename(at())}/escaped-outside`;
  writeJson(path.join(suiteDir, 'fixtures', 'plan-resumed-cost', 'fixture.json'), fixture);
  assert.throws(() => replay('traversal-out'), /round must be a positive integer/);
  assert.equal(fs.existsSync(at('escaped-outside.md')), false, 'traversal round must never write outside workDir');
});
