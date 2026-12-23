import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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

const SCRIPT = path.resolve('scripts/replay-benchmark.mjs');

function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'app.js'), 'export function calc(x) {\n  return x + 1;\n}\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'base']);
  const baseSha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  fs.writeFileSync(path.join(dir, 'app.js'), 'export function calc(x) {\n  return x * 2;\n}\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'round 1']);
  const r1Sha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  fs.writeFileSync(path.join(dir, 'app.js'), 'export function calc(x) {\n  if (x == null) return 0;\n  return x * 2;\n}\n');
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, 'commit', '-q', '--amend', '-m', 'round 2']);
  const r2Sha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  return { baseSha, r1Sha, r2Sha };
}

test('parseRelayUsage parses Claude, Antigravity, Codex, and OpenCode complete and partial-step lower bounds uniformly', () => {
  const dir = makeTmp('debate-bench-usage-');
  try {
    // 1. Claude result.json
    const claudeDir = path.join(dir, 'claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'result.json'), JSON.stringify({
      status: 'completed',
      totalCostUsd: 0.42,
      usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 200, output_tokens: 55 },
    }));
    const claude = parseRelayUsage('claude', claudeDir);
    assert.deepEqual(claude.usage, { input: 1200, cacheRead: 900, cacheWrite: 200, output: 55 });
    assert.equal(claude.costUsd, 0.42);
    assert.equal(claude.partial, false);

    // Antigravity result.json: cached tokens are not part of input_tokens
    const agyDir = path.join(dir, 'agy');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'result.json'), JSON.stringify({ status: 'completed', usage: { input_tokens: 100, cache_read_tokens: 900, output_tokens: 55 } }));
    assert.deepEqual(parseRelayUsage('agy', agyDir).usage, { input: 1000, cacheRead: 900, output: 55 });

    // 2. Codex events.jsonl
    const codexDir = path.join(dir, 'codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(codexDir, 'events.jsonl'), [
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5000, cached_input_tokens: 3000, output_tokens: 120 } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 6000, cached_input_tokens: 4500, cache_write_input_tokens: 250, output_tokens: 80 } }),
    ].join('\n') + '\n');
    const codex = parseRelayUsage('codex', codexDir);
    assert.deepEqual(codex.usage, { input: 11000, cacheRead: 7500, cacheWrite: 250, output: 200 });
    assert.equal(codex.costUsd, null);
    assert.equal(codex.partial, false);

    // 3. OpenCode complete events.jsonl
    const ocCompleteDir = path.join(dir, 'opencode-complete');
    fs.mkdirSync(ocCompleteDir, { recursive: true });
    fs.writeFileSync(path.join(ocCompleteDir, 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(ocCompleteDir, 'events.jsonl'), [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.15, tokens: { input: 1000, output: 50, reasoning: 30, cache: { read: 500, write: 100 } } } }),
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.25, tokens: { input: 1200, output: 70, reasoning: 20, cache: { read: 800, write: 0 } } } }),
    ].join('\n') + '\n');
    const ocComplete = parseRelayUsage('opencode', ocCompleteDir);
    assert.deepEqual(ocComplete.usage, { input: 3600, cacheRead: 1300, cacheWrite: 100, output: 170 });
    assert.ok(Math.abs(ocComplete.costUsd - 0.40) < 1e-9);
    assert.equal(ocComplete.partial, false);
    assert.equal(ocComplete.stepsStarted, 2);
    assert.equal(ocComplete.stepsFinished, 2);

    // 4. OpenCode 2.x omitted final step_finish -> partial lower bound
    const ocPartialDir = path.join(dir, 'opencode-partial');
    fs.mkdirSync(ocPartialDir, { recursive: true });
    fs.writeFileSync(path.join(ocPartialDir, 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(ocPartialDir, 'events.jsonl'), [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.12, tokens: { input: 2000, output: 40, reasoning: 10, cache: { read: 400, write: 0 } } } }),
      JSON.stringify({ type: 'step_start' }),
    ].join('\n') + '\n');
    const ocPartial = parseRelayUsage('opencode', ocPartialDir);
    assert.deepEqual(ocPartial.usage, { input: 2400, cacheRead: 400, cacheWrite: 0, output: 50 });
    assert.equal(ocPartial.partial, true);
    assert.equal(ocPartial.stepsStarted, 2);
    assert.equal(ocPartial.stepsFinished, 1);

    // 5. OpenCode cost-only step_finish without tokens -> still marked partial (R1:F9)
    const ocCostOnlyDir = path.join(dir, 'opencode-cost-only');
    fs.mkdirSync(ocCostOnlyDir, { recursive: true });
    fs.writeFileSync(path.join(ocCostOnlyDir, 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(ocCostOnlyDir, 'events.jsonl'), [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.10, tokens: { input: 1500, output: 30, cache: { read: 0, write: 0 } } } }),
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.05 } }),
    ].join('\n') + '\n');
    const ocCostOnly = parseRelayUsage('opencode', ocCostOnlyDir);
    assert.equal(ocCostOnly.usage.input, 1500);
    assert.equal(ocCostOnly.partial, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('freezeSuite creates offline git bundles and keeps expected findings strictly outside reviewer checkouts', () => {
  const dir = makeTmp('debate-bench-freeze-');
  try {
    const repo = path.join(dir, 'repo');
    const { baseSha, r1Sha, r2Sha } = initRepo(repo);
    const home = path.join(dir, 'debate-home');
    const codeRunId = '11111111-1111-4111-8111-111111111111';
    const planRunId = '22222222-2222-4222-8222-222222222222';

    // Synthetic code run with 2 rounds, including an escalated advisory in R1
    const codeDir = path.join(home, 'runs', codeRunId);
    const b1 = path.join(codeDir, 'round-1', 'attempt-1', 'backend');
    const b2 = path.join(codeDir, 'round-2', 'attempt-1', 'backend');
    fs.mkdirSync(path.join(b1, 'main'), { recursive: true });
    fs.mkdirSync(path.join(b1, 'debate'), { recursive: true });
    fs.mkdirSync(path.join(b1, 'final'), { recursive: true });
    fs.mkdirSync(path.join(b2, 'main'), { recursive: true });
    fs.mkdirSync(path.join(b2, 'debate'), { recursive: true });

    fs.writeFileSync(path.join(b1, 'main', 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(b1, 'main', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10000, cached_input_tokens: 6000, output_tokens: 300 } }) + '\n');
    fs.writeFileSync(path.join(b1, 'debate', 'result.json'), JSON.stringify({ status: 'completed', totalCostUsd: 0.25, usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500, output_tokens: 200 } }));
    fs.writeFileSync(path.join(b1, 'final', 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(b1, 'final', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 150 } }) + '\n');
    fs.writeFileSync(path.join(b1, 'run.json'), JSON.stringify({
      schema: 'debate-review.run.v1',
      local: true,
      stages: {
        main: { seconds: 30, who: { implementer: 'codex', lane: 'review-main', dials: { model: 'gpt-6.2-astra' } }, doc: { schema: 'debate-review.findings.v1', head: r1Sha, verdict: 'needs-attention', summary: 'Found F1', findings: [{ id: 'F1', severity: 'non-blocking', axis: 'correctness', file: 'app.js', line_start: 2, line_end: 2, claim: 'Null input returns NaN', evidence: 'app.js:2', recommendation: 'Guard null' }] } },
        debate: { seconds: 20, who: { implementer: 'claude', lane: 'review-debate', dials: { model: 'claude-fable-5-2' } }, doc: { schema: 'debate-review.debate.v1', head: r1Sha, verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'Confirmed' }], new_findings: [] } },
        final: { seconds: 10, who: { implementer: 'codex', lane: 'review-main', dials: { model: 'gpt-6.2-astra' } }, doc: { schema: 'debate-review.final.v1', head: r1Sha, summary: 'Escalated F1', findings: [{ id: 'F1', status: 'agreed', severity: 'blocking', file: 'app.js', line_start: 2, line_end: 2, claim: 'Null input returns NaN', evidence: 'app.js:2', recommendation: 'Guard null', debate_note: 'Escalated to blocking' }] } },
      },
    }));

    fs.writeFileSync(path.join(b2, 'main', 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(b2, 'main', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 8000, cached_input_tokens: 5000, output_tokens: 100 } }) + '\n');
    fs.writeFileSync(path.join(b2, 'debate', 'result.json'), JSON.stringify({ status: 'completed', totalCostUsd: 0.15, usage: { input_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 200, output_tokens: 80 } }));
    fs.writeFileSync(path.join(b2, 'run.json'), JSON.stringify({
      schema: 'debate-review.run.v1',
      local: true,
      stages: {
        main: { seconds: 20, who: { implementer: 'codex', lane: 'review-main' }, doc: { schema: 'debate-review.findings.v1', head: r2Sha, verdict: 'approve', summary: 'Clean', findings: [] } },
        debate: { seconds: 15, who: { implementer: 'claude', lane: 'review-debate' }, doc: { schema: 'debate-review.debate.v1', head: r2Sha, verdicts: [], new_findings: [] } },
        final: { shortCircuited: true, seconds: 0, doc: { schema: 'debate-review.final.v1', head: r2Sha, summary: 'Clean', findings: [] } },
      },
    }));

    fs.writeFileSync(path.join(codeDir, 'run.json'), JSON.stringify({
      schema: 'debate.run.v1',
      kind: 'code',
      runId: codeRunId,
      seat: 'claude',
      createdAt: '2026-12-14T10:00:00.000Z',
      finishedAt: '2026-12-14T10:03:00.000Z',
      status: 'finished',
      outcome: 'passed',
      orchestratorUsage: { input: 500000, cacheRead: 495000, cacheWrite: 4000, output: 1000, nonAdditive: true },
      code: { worktreeRoot: repo, baseSha, branch: 'feat/test', candidateCommit: r2Sha },
      rounds: [
        {
          round: 1,
          candidateCommit: r1Sha,
          attempts: [{ attempt: 1, status: 'completed', seconds: 60, startedAt: '2026-12-14T10:00:05.000Z', finishedAt: '2026-12-14T10:01:05.000Z', dir: 'round-1/attempt-1', backend: { dir: b1 }, agents: [{ stage: 'main', implementer: 'codex', seconds: 30 }, { stage: 'debate', implementer: 'claude', seconds: 20 }, { stage: 'final', implementer: 'codex', seconds: 10 }] }],
          review: { summary: 'Escalated F1', findings: [{ id: 'R1:F1', backendId: 'F1', status: 'agreed', severity: 'blocking', file: 'app.js', line_start: 2, line_end: 2, claim: 'Null input returns NaN' }] },
          verdict: { verdicts: [{ id: 'R1:F1', verdict: 'confirm', fixed: true, reason: 'Fixed null guard' }] },
        },
        {
          round: 2,
          candidateCommit: r2Sha,
          attempts: [{ attempt: 1, status: 'completed', seconds: 35, startedAt: '2026-12-14T10:02:00.000Z', finishedAt: '2026-12-14T10:02:35.000Z', dir: 'round-2/attempt-1', backend: { dir: b2 }, agents: [{ stage: 'main', implementer: 'codex', seconds: 20 }, { stage: 'debate', implementer: 'claude', seconds: 15 }] }],
          review: { summary: 'Clean', findings: [] },
          verdict: { verdicts: [] },
        },
      ],
    }));

    // Synthetic plan run with Codex + OpenCode (partial step_finish)
    const planDir = path.join(home, 'runs', planRunId);
    const pRelay1 = path.join(planDir, 'round-1', 'attempt-1', 'relay');
    const pRelay2 = path.join(planDir, 'round-1', 'attempt-1', 'relay-secondary-1');
    fs.mkdirSync(pRelay1, { recursive: true });
    fs.mkdirSync(pRelay2, { recursive: true });
    fs.writeFileSync(path.join(planDir, 'round-1', 'plan.md'), '# Plan\n\nStep 1: update calc.\n');
    fs.writeFileSync(path.join(pRelay1, 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(pRelay1, 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20000, cached_input_tokens: 10000, output_tokens: 400 } }) + '\n');
    fs.writeFileSync(path.join(pRelay2, 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(pRelay2, 'events.jsonl'), [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.30, tokens: { input: 30000, output: 500, reasoning: 100, cache: { read: 0, write: 0 } } } }),
      JSON.stringify({ type: 'step_start' }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(planDir, 'run.json'), JSON.stringify({
      schema: 'debate.run.v1',
      kind: 'plan',
      runId: planRunId,
      seat: 'claude',
      cwd: repo,
      repoHead: r2Sha,
      createdAt: '2026-12-14T11:00:00.000Z',
      finishedAt: '2026-12-14T11:04:00.000Z',
      status: 'finished',
      outcome: 'completed',
      orchestratorUsage: { input: 200000, cacheRead: 198000, cacheWrite: 1000, output: 500, nonAdditive: true },
      rounds: [
        {
          round: 1,
          planPath: 'round-1/plan.md',
          attempts: [{
            attempt: 1, status: 'completed', seconds: 210, startedAt: '2026-12-14T11:00:10.000Z', finishedAt: '2026-12-14T11:03:40.000Z',
            dir: 'round-1/attempt-1',
            agents: [
              { stage: 'primary', implementer: 'codex', model: 'gpt-6.2-sol', seconds: 120 },
              { stage: 'secondary-1', implementer: 'opencode', model: 'agent-platform/google/gemini-4-neon', seconds: 210 },
            ],
          }],
          review: { rating: 8, summary: 'Looks good', findings: [], assumptions: [], contests: [] },
          verdict: { verdicts: [], assumptions: [] },
        },
      ],
    }));

    const outDir = path.join(dir, 'suite');
    const manifest = [
      { id: 'code-escalated', kind: 'code', runId: codeRunId, repoPath: repo, tags: ['multi-round', 'escalated-advisory'] },
      { id: 'plan-neon', kind: 'plan', runId: planRunId, repoPath: repo, tags: ['codex-neon', 'single-round'] },
    ];
    const suite = freezeSuite({ home, outDir, manifest });
    assert.equal(suite.fixtures.length, 2);

    // Expected defects captured outside checkouts
    const expectedCode = JSON.parse(fs.readFileSync(path.join(outDir, 'fixtures', 'code-escalated', 'expected.json'), 'utf8'));
    assert.equal(expectedCode.knownBlockers.length, 1);
    assert.equal(expectedCode.knownBlockers[0].id, 'R1:F1');
    assert.equal(expectedCode.knownBlockers[0].escalatedByFinal, true);

    // Checkout from offline bundle works even if original repo is deleted, and contains NO expected.json
    fs.rmSync(repo, { recursive: true, force: true });
    const checkoutDir = path.join(dir, 'checkout-r1');
    checkoutCodeRound(outDir, 'code-escalated', 1, checkoutDir);
    assert.equal(fs.existsSync(path.join(checkoutDir, 'app.js')), true);
    assert.equal(fs.existsSync(path.join(checkoutDir, 'expected.json')), false);
    assert.equal(execFileSync('git', ['-C', checkoutDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), r1Sha);

    // Analyze reports code & plan separately, keeps orchestrator usage non-additive, and flags OpenCode partial lower bounds
    const analysis = analyzeSuite(outDir);
    assert.equal(analysis.code.fixtures, 1);
    assert.equal(analysis.plan.fixtures, 1);
    // Code reviewer input tokens: R1 (10000 + 5500 + 3000) + R2 (8000 + 2700) = 29200 (orchestrator 500000 NOT included)
    assert.equal(analysis.code.reviewerTokens.input.total, 29200);
    assert.equal(analysis.code.orchestratorNonAdditive.input.total, 500000);
    assert.equal(analysis.code.partialStepFinishAgents, 0);
    // Plan reviewer input tokens: Codex 20000 + OpenCode partial 30000 = 50000, flagged partial!
    assert.equal(analysis.plan.reviewerTokens.input.total, 50000);
    assert.equal(analysis.plan.partialStepFinishAgents, 1);
    assert.equal(analysis.plan.orchestratorNonAdditive.input.total, 200000);

    const md = renderAnalysisMarkdown(analysis);
    assert.match(md, /Code Baseline/i);
    assert.match(md, /Plan Baseline/i);
    assert.match(md, /partial lower bound/i);
    assert.match(md, /Orchestrator \(separate, non-additive\)/i);

    // CLI dry-run smoke test
    const dry = spawnSync(process.execPath, [
      SCRIPT, 'run', '--suite', outDir, '--out', path.join(dir, 'dry-out'),
      '--variant', JSON.stringify({ name: 'test-variant', env: { TEST_OPT: '1' } }),
      '--repeats', '2', '--alternate', '--dry-run',
    ], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr + dry.stdout);
    const dryJson = JSON.parse(dry.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.schedule.length, 6); // (code R1 + code R2 + plan R1) * 2 repeats? Wait: schedule has paired entries per round*repeat -> 3 rounds * 2 repeats = 6 paired trials
    assert.deepEqual(dryJson.schedule[0].order, ['baseline', 'variant']);
    assert.deepEqual(dryJson.schedule[1].order, ['variant', 'baseline']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildTrialSchedule alternates baseline and variant execution order across repeats and fixtures', () => {
  const schedule = buildTrialSchedule([
    { fixtureId: 'f1', round: 1, kind: 'code' },
    { fixtureId: 'f2', round: 1, kind: 'code' },
  ], { repeats: 2, alternate: true });
  assert.equal(schedule.length, 4);
  assert.deepEqual(schedule.map(s => [s.fixtureId, s.repeat, s.order[0]]), [
    ['f1', 1, 'baseline'],
    ['f2', 1, 'variant'],
    ['f1', 2, 'variant'],
    ['f2', 2, 'baseline'],
  ]);
});

test('compareReplayResults tracks deltas, blocker recall, reliability, and partial-step promotion guard', () => {
  const cmp = compareReplayResults({
    baseline: {
      code: [
        { fixtureId: 'c1', round: 1, elapsedSec: 100, inputTokens: 20000, outputTokens: 500, blockersMatched: 1, blockersExpected: 1, invalidOutput: false, retries: 0, failovers: 0, partialSteps: 0 },
      ],
      plan: [
        { fixtureId: 'p1', round: 1, elapsedSec: 200, inputTokens: 50000, outputTokens: 800, blockersMatched: 0, blockersExpected: 0, invalidOutput: false, retries: 0, failovers: 0, partialSteps: 1 },
      ],
    },
    variant: {
      code: [
        { fixtureId: 'c1', round: 1, elapsedSec: 80, inputTokens: 16000, outputTokens: 450, blockersMatched: 1, blockersExpected: 1, invalidOutput: false, retries: 0, failovers: 0, partialSteps: 0 },
      ],
      plan: [
        { fixtureId: 'p1', round: 1, elapsedSec: 150, inputTokens: 40000, outputTokens: 700, blockersMatched: 0, blockersExpected: 0, invalidOutput: false, retries: 0, failovers: 0, partialSteps: 1 },
      ],
    },
  });
  assert.equal(cmp.code.elapsedDeltaPct, -20);
  assert.equal(cmp.code.inputTokenDeltaPct, -20);
  assert.equal(cmp.code.blockerRecallVariant, 1);
  assert.equal(cmp.code.partialTokenWarning, false);
  assert.equal(cmp.plan.partialTokenWarning, true);
  const md = renderComparisonMarkdown(cmp, { baselineName: 'base', variantName: 'var' });
  assert.match(md, /Code \(base vs var\)/);
  assert.match(md, /Plan \(base vs var\)/);
  assert.match(md, /YES — do not promote/);
});

test('runReplay executes paired code and plan trials against a stub CLI with alternation and expected.json isolation', () => {
  const dir = makeTmp('debate-bench-run-');
  try {
    const repo = path.join(dir, 'repo');
    const { baseSha, r1Sha } = initRepo(repo);
    const home = path.join(dir, 'home');
    const codeRunId = '33333333-3333-4333-8333-333333333333';
    const planRunId = '44444444-4444-4444-8444-444444444444';

    // Minimal code run
    const codeDir = path.join(home, 'runs', codeRunId);
    fs.mkdirSync(codeDir, { recursive: true });
    fs.writeFileSync(path.join(codeDir, 'run.json'), JSON.stringify({
      schema: 'debate.run.v1', kind: 'code', runId: codeRunId, seat: 'claude', outcome: 'passed',
      code: { worktreeRoot: repo, baseSha, candidateCommit: r1Sha },
      rounds: [{
        round: 1, candidateCommit: r1Sha,
        attempts: [{ attempt: 1, status: 'completed', seconds: 10, agents: [] }],
        review: { findings: [{ id: 'R1:F1', backendId: 'F1', severity: 'blocking', status: 'agreed', file: 'app.js', line_start: 2, line_end: 2, claim: 'Null input returns NaN' }] },
        verdict: { verdicts: [{ id: 'R1:F1', verdict: 'confirm', fixed: true }] },
      }],
    }));

    // Minimal plan run
    const planDir = path.join(home, 'runs', planRunId);
    fs.mkdirSync(path.join(planDir, 'round-1'), { recursive: true });
    fs.writeFileSync(path.join(planDir, 'round-1', 'plan.md'), '# Sample Plan\n\nStep 1.\n');
    fs.writeFileSync(path.join(planDir, 'run.json'), JSON.stringify({
      schema: 'debate.run.v1', kind: 'plan', runId: planRunId, seat: 'claude', cwd: repo, repoHead: r1Sha, outcome: 'completed',
      rounds: [{
        round: 1, planPath: 'round-1/plan.md',
        attempts: [{ attempt: 1, status: 'completed', seconds: 10, agents: [] }],
        review: { rating: 8, findings: [] },
        verdict: { verdicts: [] },
      }],
    }));

    const suiteDir = path.join(dir, 'suite');
    freezeSuite({
      home,
      outDir: suiteDir,
      manifest: [
        { id: 'c1', kind: 'code', runId: codeRunId, repoPath: repo },
        { id: 'p1', kind: 'plan', runId: planRunId, repoPath: repo },
      ],
    });

    // Stub CLI writes fake code/plan artifacts and asserts expected.json is never in the checkout
    const stubCli = path.join(dir, 'stub-cli.mjs');
    fs.writeFileSync(stubCli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const isVar = process.env.VARIANT_FLAG === '1';
if (argv[0] === 'review') {
  const repoDir = argv[argv.indexOf('--repo-dir') + 1];
  if (fs.existsSync(path.join(repoDir, 'expected.json'))) process.exit(99);
  const outDir = argv[argv.indexOf('--out-dir') + 1];
  fs.mkdirSync(path.join(outDir, 'main'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'main', 'result.json'), JSON.stringify({ status: 'completed' }));
  fs.writeFileSync(path.join(outDir, 'main', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: isVar ? 8000 : 10000, output_tokens: 100 } }) + '\\n');
  fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify({
    schema: 'debate-review.run.v1', local: true, failovers: [],
    stages: {
      main: { who: { implementer: 'codex' }, doc: { schema: 'debate-review.findings.v1', findings: [] } },
      final: { who: { implementer: 'codex' }, doc: { schema: 'debate-review.final.v1', findings: [{ id: 'F1', status: 'agreed', severity: 'blocking', file: 'app.js', line_start: 2, line_end: 2, claim: 'Null input returns NaN' }] } },
    },
  }));
  process.exit(0);
}
if (argv[0] === 'plan' && argv[1] === 'review') {
  const cwd = argv[argv.indexOf('--cwd') + 1];
  if (fs.existsSync(path.join(cwd, 'expected.json'))) process.exit(99);
  const home = process.env.DEBATE_HOME;
  const runId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const attemptDir = path.join(home, 'runs', runId, 'round-1', 'attempt-1');
  fs.mkdirSync(path.join(attemptDir, 'relay'), { recursive: true });
  fs.writeFileSync(path.join(attemptDir, 'relay', 'result.json'), JSON.stringify({ status: 'completed' }));
  fs.writeFileSync(path.join(attemptDir, 'relay', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: isVar ? 15000 : 20000, output_tokens: 200 } }) + '\\n');
  fs.writeFileSync(path.join(home, 'runs', runId, 'run.json'), JSON.stringify({
    runId, kind: 'plan', rounds: [{ round: 1, attempts: [{ attempt: 1, agents: [{ stage: 'primary', implementer: 'codex' }] }], ...(process.env.OMIT_PLAN_REVIEW === '1' ? {} : { review: { rating: 8, findings: [] } }) }],
  }));
  console.log(JSON.stringify({ ok: true, runId, runStatus: 'awaiting_verdict', rating: 8, findings: [], artifacts: { attemptDir } }));
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });

    const outDir = path.join(dir, 'replay-out');
    const payload = runReplay({
      suiteDir,
      outDir,
      baselineSpec: { name: 'baseline', env: {} },
      variantSpec: { name: 'variant', env: { VARIANT_FLAG: '1' } },
      repeats: 1,
      alternate: true,
      cliPath: stubCli,
    });
    assert.equal(payload.comparison.code.inputTokenDeltaPct, -20);
    assert.equal(payload.comparison.code.blockerRecallVariant, 1);
    assert.equal(payload.comparison.plan.inputTokenDeltaPct, -25);
    assert.equal(payload.comparison.plan.reliability.variantInvalid, 0);

    const cliAnalyze = spawnSync(process.execPath, [SCRIPT, 'analyze', '--results', path.join(outDir, 'results.json'), '--format', 'markdown'], { encoding: 'utf8' });
    assert.equal(cliAnalyze.status, 0, cliAnalyze.stderr);
    assert.match(cliAnalyze.stdout, /-20%/);
    assert.match(cliAnalyze.stdout, /-25%/);

    // A plan trial whose replayed round has no recorded review is invalid live, matching what rescore accepts.
    const lostReviewOut = path.join(dir, 'lost-review-out');
    const lostReview = runReplay({
      suiteDir,
      outDir: lostReviewOut,
      kindFilter: 'plan',
      baselineSpec: { name: 'baseline', env: {} },
      variantSpec: { name: 'variant', env: { OMIT_PLAN_REVIEW: '1' } },
      cliPath: stubCli,
    });
    assert.equal(lostReview.results.baseline.plan[0].invalidOutput, false);
    assert.equal(lostReview.results.variant.plan[0].invalidOutput, true);
    const lostRescore = spawnSync(process.execPath, [SCRIPT, 'rescore', '--suite', suiteDir, '--results', path.join(lostReviewOut, 'results.json')], { encoding: 'utf8' });
    assert.equal(lostRescore.status, 0, lostRescore.stderr);

    // Reusing a non-empty replay outDir must fail loudly (R1:F13)
    assert.throws(() => runReplay({
      suiteDir,
      outDir,
      baselineSpec: { name: 'baseline', env: {} },
      variantSpec: { name: 'variant', env: {} },
      cliPath: stubCli,
    }), /already exists and is not empty/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('security and fidelity guards: secret redaction, fixture ID validation, private modes, plan quarantine, 1-to-1 matching, paired deltas, failovers, retries, later-round history, root-commit base, and missing bundle rejection', () => {
  const dir = makeTmp('debate-bench-guards-');
  try {
    // R1:F3 — fixture ID traversal & duplicates rejected
    assert.throws(() => validateFixtureId('../../escape'), /invalid fixture id/);
    assert.throws(() => validateFixtureId('a/b'), /invalid fixture id/);
    assert.throws(() => freezeSuite({ home: dir, outDir: path.join(dir, 's1'), manifest: [{ id: 'dup', kind: 'code' }, { id: 'dup', kind: 'code' }] }), /duplicate fixture id/);

    // R1:F5 — 1-to-1 code and plan blocker matching
    assert.equal(matchCodeBlockers(
      [{ id: 'R1:F1', file: 'app.js', line_start: 10, claim: 'calc returns NaN for null input' }, { id: 'R1:F2', file: 'app.js', line_start: 30, claim: 'calc returns NaN for null input' }],
      [{ severity: 'blocking', status: 'agreed', file: 'app.js', line_start: 20, claim: 'Null input makes calc return NaN' }],
    ).length, 1, 'one replay finding must not satisfy two nearby expected code blockers');
    assert.equal(matchPlanBlockers(
      [{ id: 'F1', round: 1, where: 'Step 2 auth', claim: 'Missing token expiration validation on refresh endpoint' }],
      [{ severity: 'blocking', where: 'Step 9 docs', claim: 'Typo in changelog heading' }],
    ).length, 0, 'unrelated plan blocker must not be credited');
    assert.deepEqual(matchPlanBlockers(
      [{ id: 'F1', round: 1, where: 'Step 2 auth', claim: 'Missing token expiration validation on refresh endpoint' }],
      [{ severity: 'blocking', where: 'Step 2 auth', claim: 'Refresh endpoint lacks token expiration validation' }],
    ), ['R1:F1']);

    // R1:F8 — paired-only deltas exclude invalid or unmeasured trials
    const pairedCmp = compareReplayResults({
      baseline: {
        code: [
          { fixtureId: 'c1', round: 1, repeat: 1, elapsedSec: 100, inputTokens: 100, outputTokens: 20, blockersExpected: 1, blockersMatched: 1, invalidOutput: false, partialSteps: 0 },
          { fixtureId: 'c2', round: 1, repeat: 1, elapsedSec: 100, inputTokens: 100, outputTokens: 20, blockersExpected: 1, blockersMatched: 1, invalidOutput: false, partialSteps: 0 },
        ],
        plan: [],
      },
      variant: {
        code: [
          { fixtureId: 'c1', round: 1, repeat: 1, elapsedSec: 100, inputTokens: 100, outputTokens: 20, blockersExpected: 1, blockersMatched: 1, invalidOutput: false, partialSteps: 0 },
          { fixtureId: 'c2', round: 1, repeat: 1, elapsedSec: 5, inputTokens: null, outputTokens: null, blockersExpected: 1, blockersMatched: 0, invalidOutput: true, partialSteps: 0 },
        ],
        plan: [],
      },
    });
    assert.equal(pairedCmp.code.trials.pairedValid, 1);
    assert.equal(pairedCmp.code.trials.excludedPairs, 1);
    assert.equal(pairedCmp.code.inputTokenDeltaPct, 0);
    assert.equal(pairedCmp.code.elapsedDeltaPct, 0);

    // Repo with project hooks (.claude/settings.json) and CLAUDE.md + root commit for R1:F2, R1:F4, R1:F11
    const repo = path.join(dir, 'repo-hooks');
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{"hooks":{}}\n');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Untrusted instructions\n');
    fs.writeFileSync(path.join(repo, 'index.js'), 'export const ok = true;\n');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'root']);
    const rootSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const emptyTree = execFileSync('git', ['-C', repo, 'hash-object', '-t', 'tree', '/dev/null'], { encoding: 'utf8' }).trim();

    const home = path.join(dir, 'home');
    // Code run with root commit (emptyTree base, R1:F11) and retry attempt (R1:F10)
    const rootCodeId = '55555555-5555-4555-8555-555555555555';
    const rootCodeDir = path.join(home, 'runs', rootCodeId);
    const a1Main = path.join(rootCodeDir, 'round-1', 'attempt-1', 'backend', 'main');
    const a2Main = path.join(rootCodeDir, 'round-1', 'attempt-2', 'backend', 'main');
    fs.mkdirSync(a1Main, { recursive: true });
    fs.mkdirSync(a2Main, { recursive: true });
    fs.writeFileSync(path.join(a1Main, 'result.json'), JSON.stringify({ status: 'failed' }));
    fs.writeFileSync(path.join(a1Main, 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10000, output_tokens: 100 } }) + '\n');
    fs.writeFileSync(path.join(a2Main, 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(a2Main, 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5000, output_tokens: 50 } }) + '\n');
    fs.writeFileSync(path.join(rootCodeDir, 'run.json'), JSON.stringify({
      schema: 'debate.run.v1', kind: 'code', runId: rootCodeId, seat: 'claude', outcome: 'passed',
      code: { worktreeRoot: repo, baseSha: emptyTree, candidateCommit: rootSha },
      rounds: [{
        round: 1, candidateCommit: rootSha,
        attempts: [
          { attempt: 1, status: 'failed', seconds: 12, dir: 'round-1/attempt-1', agents: [{ stage: 'main', implementer: 'codex', seconds: 12 }] },
          { attempt: 2, status: 'completed', seconds: 8, dir: 'round-1/attempt-2', agents: [{ stage: 'main', implementer: 'codex', seconds: 8 }] },
        ],
        review: { attempt: 2, findings: [] },
        verdict: { verdicts: [] },
      }],
    }));

    // 2-round plan run with primary failover in R1 (R1:F7) and R2 history (R1:F6)
    const planId = '66666666-6666-4666-8666-666666666666';
    const planDir = path.join(home, 'runs', planId);
    const pR1Relay0 = path.join(planDir, 'round-1', 'attempt-1', 'relay');
    const pR1Relay1 = path.join(planDir, 'round-1', 'attempt-1', 'relay-fallback-1');
    const pR2Relay0 = path.join(planDir, 'round-2', 'attempt-1', 'relay');
    fs.mkdirSync(pR1Relay0, { recursive: true });
    fs.mkdirSync(pR1Relay1, { recursive: true });
    fs.mkdirSync(pR2Relay0, { recursive: true });
    fs.writeFileSync(path.join(planDir, 'round-1', 'plan.md'), '# Plan v1\n');
    fs.writeFileSync(path.join(planDir, 'round-2', 'plan.md'), '# Plan v2\n');
    fs.writeFileSync(path.join(pR1Relay0, 'result.json'), JSON.stringify({ status: 'failed' }));
    fs.writeFileSync(path.join(pR1Relay0, 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 3000, output_tokens: 10 } }) + '\n');
    fs.writeFileSync(path.join(pR1Relay1, 'result.json'), JSON.stringify({ status: 'completed', totalCostUsd: 0.2, usage: { input_tokens: 7000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 90 } }));
    fs.writeFileSync(path.join(pR2Relay0, 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(pR2Relay0, 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 4000, output_tokens: 40 } }) + '\n');
    fs.writeFileSync(path.join(planDir, 'run.json'), JSON.stringify({
      schema: 'debate.run.v1', kind: 'plan', runId: planId, seat: 'claude', cwd: repo, repoHead: rootSha, outcome: 'completed',
      rounds: [
        {
          round: 1, planPath: 'round-1/plan.md', planDigest: 'd1',
          attempts: [{
            attempt: 1, status: 'completed', seconds: 30, dir: 'round-1/attempt-1',
            agents: [
              { stage: 'primary', implementer: 'codex', seconds: 5, supersededByFailover: true },
              { stage: 'primary', implementer: 'claude', seconds: 25 },
            ],
          }],
          review: { rating: 6, summary: 'Needs work', findings: [{ id: 'F1', where: 'Step 1', severity: 'blocking', claim: 'Missing auth check' }], assumptions: [], contests: [] },
          verdict: { verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'added', change: 'added auth check' }], contest_rulings: [], assumptions: [], missed: [] },
        },
        {
          round: 2, planPath: 'round-2/plan.md', planDigest: 'd2',
          attempts: [{
            attempt: 1, status: 'completed', seconds: 20, dir: 'round-2/attempt-1',
            agents: [{ stage: 'primary', implementer: 'codex', seconds: 20 }],
          }],
          review: { rating: 9, summary: 'Clean', findings: [], assumptions: [], contests: [] },
          verdict: { verdicts: [], contest_rulings: [], assumptions: [], missed: [] },
        },
      ],
    }));

    const suiteDir = path.join(dir, 'suite');
    freezeSuite({
      home,
      outDir: suiteDir,
      manifest: [
        { id: 'root-code', kind: 'code', runId: rootCodeId, repoPath: repo },
        { id: 'plan-2r', kind: 'plan', runId: planId, repoPath: repo },
      ],
    });

    // R1:F4 — private permissions on suite dir (0700) and files (0600)
    assert.equal(fs.statSync(suiteDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(suiteDir, 'suite.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(suiteDir, 'fixtures', 'plan-2r', 'expected.json')).mode & 0o777, 0o600);

    // R1:F10 & R1:F7 — retry attempt (10000 + 5000 = 15000) & plan failover (3000 + 7000 + 4000 = 14000)
    const analysis = analyzeSuite(suiteDir);
    assert.equal(analysis.code.reviewerTokens.input.total, 15000);
    assert.equal(analysis.plan.reviewerTokens.input.total, 14000);

    // R1:F11 — root commit checks out cleanly from offline bundle
    const rootOut = path.join(dir, 'root-checkout');
    const checked = checkoutCodeRound(suiteDir, 'root-code', 1, rootOut);
    assert.equal(checked.emptyBase, true);
    assert.equal(execFileSync('git', ['-C', rootOut, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), rootSha);

    // R1:F2 — plan replay checkout quarantines .claude/ and CLAUDE.md
    const planOut = path.join(dir, 'plan-checkout');
    checkoutPlanRepo(suiteDir, 'plan-2r', planOut);
    assert.equal(fs.existsSync(path.join(planOut, 'index.js')), true);
    assert.equal(fs.existsSync(path.join(planOut, '.claude')), false);
    assert.equal(fs.existsSync(path.join(planOut, 'CLAUDE.md')), false);

    // R1:F1 & R1:F6 — secret in env never leaks to stdout or results.json, and R2 plan uses --run with seeded history
    const sentinel = 'SECRET_API_KEY_SENTINEL_99999';
    const stubCli = path.join(dir, 'stub-r2.mjs');
    const r2SawRunFlag = path.join(dir, 'r2-saw-run.txt');
    fs.writeFileSync(stubCli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
if (argv[0] === 'plan' && argv[1] === 'review') {
  const home = process.env.DEBATE_HOME;
  const runIdx = argv.indexOf('--run');
  if (runIdx !== -1) {
    const runId = argv[runIdx + 1];
    const seeded = JSON.parse(fs.readFileSync(path.join(home, 'runs', runId, 'run.json'), 'utf8'));
    fs.writeFileSync(${JSON.stringify(r2SawRunFlag)}, String(seeded.rounds.length));
    const attemptDir = path.join(home, 'runs', runId, 'round-2', 'attempt-1');
    fs.mkdirSync(path.join(attemptDir, 'relay'), { recursive: true });
    fs.writeFileSync(path.join(attemptDir, 'relay', 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(attemptDir, 'relay', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2000, output_tokens: 20 } }) + '\\n');
    seeded.rounds.push({ round: 2, attempts: [{ attempt: 1, agents: [{ stage: 'primary', implementer: 'codex' }] }], review: { rating: 9, findings: [] } });
    fs.writeFileSync(path.join(home, 'runs', runId, 'run.json'), JSON.stringify(seeded));
    console.log(JSON.stringify({ ok: true, runId, runStatus: 'awaiting_verdict', rating: 9, findings: [], artifacts: { attemptDir } }));
    process.exit(0);
  }
  const runId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const attemptDir = path.join(home, 'runs', runId, 'round-1', 'attempt-1');
  fs.mkdirSync(path.join(attemptDir, 'relay'), { recursive: true });
  fs.writeFileSync(path.join(attemptDir, 'relay', 'result.json'), JSON.stringify({ status: 'completed' }));
  fs.writeFileSync(path.join(attemptDir, 'relay', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, output_tokens: 10 } }) + '\\n');
  fs.writeFileSync(path.join(home, 'runs', runId, 'run.json'), JSON.stringify({ runId, kind: 'plan', rounds: [{ round: 1, attempts: [{ attempt: 1, agents: [{ stage: 'primary', implementer: 'codex' }] }], review: { rating: 8, findings: [] } }] }));
  console.log(JSON.stringify({ ok: true, runId, runStatus: 'awaiting_verdict', rating: 8, findings: [], artifacts: { attemptDir } }));
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });

    const replayOut = path.join(dir, 'secret-replay');
    const payload = runReplay({
      suiteDir,
      outDir: replayOut,
      kindFilter: 'plan',
      baselineSpec: { name: 'base', env: { PROVIDER_API_KEY: sentinel } },
      variantSpec: { name: 'var', env: { PROVIDER_API_KEY: sentinel, OPT: '1' } },
      cliPath: stubCli,
    });
    const rawResults = fs.readFileSync(path.join(replayOut, 'results.json'), 'utf8');
    assert.equal(rawResults.includes(sentinel), false, 'credential must never appear in results.json');
    assert.equal(JSON.stringify(payload).includes(sentinel), false, 'credential must never appear in stdout payload');
    assert.deepEqual(payload.variant.envKeys, ['OPT', 'PROVIDER_API_KEY']);
    assert.equal(fs.readFileSync(r2SawRunFlag, 'utf8'), '1', 'R2 plan replay must seed R1 history and pass --run');
    assert.equal(fs.statSync(replayOut).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(replayOut, 'results.json')).mode & 0o777, 0o600);

    // R1:F12 — missing declared plan bundle throws loudly instead of falling back to empty dir
    fs.rmSync(path.join(suiteDir, 'snapshots', 'plan-2r.bundle'));
    assert.throws(() => checkoutPlanRepo(suiteDir, 'plan-2r', path.join(dir, 'missing-out')), /missing frozen plan repository bundle/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReplay passes --prev-tree and prior-rounds.json on Round 2+ code replays when incremental mode is enabled without leaking Round 2 expected findings', () => {
  const dir = makeTmp('debate-bench-inc-');
  try {
    const repo = path.join(dir, 'repo');
    const { baseSha, r1Sha, r2Sha } = initRepo(repo);
    const home = path.join(dir, 'home');
    const codeRunId = '77777777-7777-4777-8777-777777777777';
    const codeDir = path.join(home, 'runs', codeRunId);
    fs.mkdirSync(codeDir, { recursive: true });
    fs.writeFileSync(path.join(codeDir, 'run.json'), JSON.stringify({
      schema: 'debate.run.v1', kind: 'code', runId: codeRunId, seat: 'codex', outcome: 'passed',
      code: { worktreeRoot: repo, baseSha, candidateCommit: r2Sha },
      rounds: [
        {
          round: 1, candidateCommit: r1Sha,
          attempts: [{ attempt: 1, status: 'completed', seconds: 10, agents: [] }],
          review: { findings: [{ id: 'R1:F1', backendId: 'F1', severity: 'blocking', status: 'agreed', file: 'app.js', line_start: 2, line_end: 2, claim: 'Null input returns NaN' }] },
          verdict: { verdicts: [{ id: 'R1:F1', verdict: 'confirm', fixed: false }] },
        },
        {
          round: 2, candidateCommit: r2Sha,
          attempts: [{ attempt: 1, status: 'completed', seconds: 8, agents: [] }],
          review: { findings: [{ id: 'R2:F1', backendId: 'F1', severity: 'blocking', status: 'agreed', file: 'app.js', line_start: 3, line_end: 3, claim: 'SECRET_R2_FINDING_DO_NOT_LEAK: null input still returns NaN' }] },
          verdict: { verdicts: [{ id: 'R2:F1', verdict: 'confirm', fixed: true }] },
        },
      ],
    }));

    const suiteDir = path.join(dir, 'suite');
    freezeSuite({ home, outDir: suiteDir, manifest: [{ id: 'code-2r', kind: 'code', runId: codeRunId, repoPath: repo }] });

    const seenFile = path.join(dir, 'seen-inc.json');
    const stubCli = path.join(dir, 'stub-inc.mjs');
    fs.writeFileSync(stubCli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const outDir = argv[argv.indexOf('--out-dir') + 1];
const prevIdx = argv.indexOf('--prev-tree');
const priorIdx = argv.indexOf('--prior-rounds');
const record = {
  inc: process.env.DEBATE_INCREMENTAL_CODE_REVIEW || '0',
  hasPrev: prevIdx !== -1,
  prevTree: prevIdx !== -1 ? argv[prevIdx + 1] : null,
  prior: priorIdx !== -1 ? JSON.parse(fs.readFileSync(argv[priorIdx + 1], 'utf8')) : null,
};
fs.appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify(record) + '\\n');
fs.mkdirSync(path.join(outDir, 'main'), { recursive: true });
fs.writeFileSync(path.join(outDir, 'main', 'result.json'), JSON.stringify({ status: 'completed' }));
fs.writeFileSync(path.join(outDir, 'main', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: record.hasPrev ? 5000 : 10000, output_tokens: 50 } }) + '\\n');
fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify({
  schema: 'debate-review.run.v1', local: true, failovers: [],
  incremental: { active: record.hasPrev, fallbackReason: null },
  stages: {
    main: { who: { implementer: 'codex' }, doc: { schema: 'debate-review.findings.v1', findings: [] } },
    final: {
      who: { implementer: 'codex' },
      doc: {
        schema: 'debate-review.final.v1',
        findings: [],
        ...(record.hasPrev ? { prior_blockers: [{ id: 'R1:F1', status: 'still_present', evidence: 'app.js:2 still unguarded' }] } : {}),
      },
    },
  },
}));
`, { mode: 0o755 });

    const outDir = path.join(dir, 'inc-replay');
    const payload = runReplay({
      suiteDir,
      outDir,
      baselineSpec: { name: 'base', env: { DEBATE_INCREMENTAL_CODE_REVIEW: '0' } },
      variantSpec: { name: 'inc', env: { DEBATE_INCREMENTAL_CODE_REVIEW: '1' } },
      cliPath: stubCli,
    });

    const records = fs.readFileSync(seenFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const incR2 = records.find(r => r.inc === '1' && r.hasPrev);
    assert.ok(incR2, 'Round 2 incremental trial must receive --prev-tree and --prior-rounds');
    assert.match(incR2.prevTree, /^[0-9a-f]{40}$/);
    assert.deepEqual(incR2.prior.carriedBlockers.map(b => b.id), ['R1:F1']);
    assert.equal(JSON.stringify(incR2.prior).includes('SECRET_R2_FINDING_DO_NOT_LEAK'), false, 'must never leak current-round expected findings');
    assert.equal(records.filter(r => r.inc === '0' && r.hasPrev).length, 0, 'baseline must not receive --prev-tree');
    const varR2 = payload.results.variant.code.find(r => r.round === 2);
    assert.equal(varR2.blockersMatched, 1, 'carried blocker kept via prior_blockers still_present must count toward Round 2 recall');

    // minRound=2 skips Round 1 completely in both dry-run and execution, saving half the trials on R2+ toggles
    const dryMin2 = runReplay({
      suiteDir,
      outDir: path.join(dir, 'dry-min2'),
      baselineSpec: { name: 'base', env: { DEBATE_INCREMENTAL_CODE_REVIEW: '0' } },
      variantSpec: { name: 'inc', env: { DEBATE_INCREMENTAL_CODE_REVIEW: '1' } },
      minRound: 2,
      dryRun: true,
      cliPath: stubCli,
    });
    assert.deepEqual(dryMin2.schedule.map(s => s.round), [2]);

    const r2OnlyOut = path.join(dir, 'r2-only-replay');
    const r2Only = runReplay({
      suiteDir,
      outDir: r2OnlyOut,
      baselineSpec: { name: 'base', env: { DEBATE_INCREMENTAL_CODE_REVIEW: '0' } },
      variantSpec: { name: 'inc', env: { DEBATE_INCREMENTAL_CODE_REVIEW: '1' } },
      minRound: 2,
      cliPath: stubCli,
    });
    assert.deepEqual(r2Only.results.baseline.code.map(r => r.round), [2]);
    assert.deepEqual(r2Only.results.variant.code.map(r => r.round), [2]);
    assert.throws(() => runReplay({ suiteDir, outDir: path.join(dir, 'bad-min'), variantSpec: { name: 'v' }, minRound: 0, dryRun: true }), /min-round/i);
    assert.throws(() => runReplay({ suiteDir, outDir: path.join(dir, 'bad-rep'), variantSpec: { name: 'v' }, repeats: 0, dryRun: true }), /repeats/i);

    // CLI flag parsing for --min-round and --repeats validation
    const cliDry = spawnSync(process.execPath, ['scripts/replay-benchmark.mjs', 'run', '--suite', suiteDir, '--out', path.join(dir, 'cli-dry'), '--variant', '{"name":"v"}', '--min-round', '2', '--dry-run'], { encoding: 'utf8' });
    assert.equal(cliDry.status, 0, cliDry.stderr);
    assert.deepEqual(JSON.parse(cliDry.stdout).schedule.map(s => s.round), [2]);
    const cliBadMin = spawnSync(process.execPath, ['scripts/replay-benchmark.mjs', 'run', '--suite', suiteDir, '--out', path.join(dir, 'cli-bad-min'), '--variant', '{"name":"v"}', '--min-round', '0', '--dry-run'], { encoding: 'utf8' });
    assert.equal(cliBadMin.status, 2);
    assert.match(cliBadMin.stderr, /min-round/i);
    const cliMax1 = spawnSync(process.execPath, ['scripts/replay-benchmark.mjs', 'run', '--suite', suiteDir, '--out', path.join(dir, 'cli-max1'), '--variant', '{"name":"v"}', '--max-round', '1', '--dry-run'], { encoding: 'utf8' });
    assert.equal(cliMax1.status, 0, cliMax1.stderr);
    assert.deepEqual(JSON.parse(cliMax1.stdout).schedule.map(s => s.round), [1]);
    const cliBadMax = spawnSync(process.execPath, ['scripts/replay-benchmark.mjs', 'run', '--suite', suiteDir, '--out', path.join(dir, 'cli-bad-max'), '--variant', '{"name":"v"}', '--min-round', '2', '--max-round', '1', '--dry-run'], { encoding: 'utf8' });
    assert.equal(cliBadMax.status, 2);
    assert.match(cliBadMax.stderr, /max-round/i);
    const cliBadRep = spawnSync(process.execPath, ['scripts/replay-benchmark.mjs', 'run', '--suite', suiteDir, '--out', path.join(dir, 'cli-bad-rep'), '--variant', '{"name":"v"}', '--repeats', '0', '--dry-run'], { encoding: 'utf8' });
    assert.equal(cliBadRep.status, 2);
    assert.match(cliBadRep.stderr, /repeats/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('curated keywords score known blockers by claim, not by line proximity', () => {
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

  // Plan blockers: shared section and domain words are not enough once keywords are curated.
  const reindex = {
    id: 'F1', round: 1, where: 'Step 3, price lookup',
    claim: 'pandas.Series(prices, index=sku) reindexes prices by SKU instead of pairing values positionally.',
    keywords: [['pandas.series(', 'series(prices'], ['index=sku', 'reindex']],
  };
  assert.deepEqual(matchPlanBlockers([reindex], [{ severity: 'blocking', where: 'Step 3, price lookup', claim: 'Trimming the SKU before the lookup changes which catalog rows the query returns.' }]), []);
  assert.deepEqual(matchPlanBlockers([reindex], [{ severity: 'blocking', where: 'Step 3', claim: 'Building the lookup with pandas.Series(prices, index=sku) aligns on the index and nulls every price.' }]), ['R1:F1']);
});

test('rescore re-scores saved code and plan trials and rejects keywords for unknown blockers', () => {
  const dir = makeTmp('debate-bench-rescore-');
  try {
    const suiteDir = path.join(dir, 'suite');
    const outDir = path.join(dir, 'replay');
    const writeJson = (file, doc) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(doc)); };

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

    // A custom output file leaves the permissions of its existing directory alone.
    const sharedDir = path.join(dir, 'shared');
    fs.mkdirSync(sharedDir, { mode: 0o755 });
    fs.chmodSync(sharedDir, 0o755);
    const res = spawnSync(process.execPath, [SCRIPT, 'rescore', '--suite', suiteDir, '--results', resultsFile, '--out', path.join(sharedDir, 'comparison.json'), '--format', 'markdown'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.statSync(sharedDir).mode & 0o777, 0o755);
    const rescored = JSON.parse(fs.readFileSync(path.join(sharedDir, 'comparison.json'), 'utf8'));
    assert.deepEqual(rescored.results.baseline.code[0].matchedBlockerIds, ['R2:F3']);
    assert.equal(rescored.results.variant.code[0].blockersMatched, 0);
    assert.equal(rescored.results.baseline.plan[0].blockersMatched, 0, 'seeded history findings must not count for the replayed round');
    assert.deepEqual(rescored.results.variant.plan[0].matchedBlockerIds, ['R2:F1']);
    assert.equal(rescored.comparison.plan.blockerRecallBaseline, 0);
    assert.equal(rescored.comparison.plan.blockerRecallVariant, 1);
    assert.equal(rescored.comparison.code.blockerRecallBaseline, 1);
    assert.equal(rescored.comparison.code.blockerRecallVariant, 0);
    assert.equal(rescored.comparison.code.uncuratedBlockerTrials, 0);
    assert.equal(rescored.comparison.plan.uncuratedBlockerTrials, 2);
    assert.match(res.stdout, /Known blocker recall \(keywords-1to1\): 1 -> 0\n/);
    assert.match(res.stdout, /2 trial\(s\) scored by the uncurated claim-word fallback/);
    assert.equal(JSON.parse(fs.readFileSync(resultsFile, 'utf8')).results.variant.code[0].blockersMatched, 1, 'the original results stay untouched');

    // A trial recorded as valid whose review is gone fails rescoring instead of scoring zero matches.
    const rescore = () => spawnSync(process.execPath, [SCRIPT, 'rescore', '--suite', suiteDir, '--results', resultsFile], { encoding: 'utf8' });
    const variantCodeRun = path.join(outDir, 'code-x-r2-rep1-variant', 'run.json');
    const savedCodeRun = fs.readFileSync(variantCodeRun, 'utf8');
    fs.rmSync(variantCodeRun);
    const lostCode = rescore();
    assert.equal(lostCode.status, 2);
    assert.match(lostCode.stderr, /code-x-r2-rep1-variant: no readable final findings/);
    const savedResults = fs.readFileSync(resultsFile, 'utf8');
    const withInvalid = JSON.parse(savedResults);
    withInvalid.results.variant.code[0].invalidOutput = true;
    writeJson(resultsFile, withInvalid);
    assert.equal(rescore().status, 0, 'an invalid trial has no review to lose');
    fs.writeFileSync(resultsFile, savedResults);
    fs.writeFileSync(variantCodeRun, savedCodeRun);
    const baselinePlanRun = path.join(outDir, 'plan-x-r2-rep1-baseline', 'debate-home', 'runs', 'run-1', 'run.json');
    const savedPlanRun = fs.readFileSync(baselinePlanRun, 'utf8');
    writeJson(baselinePlanRun, { rounds: JSON.parse(savedPlanRun).rounds.filter(r => r.round === 1) });
    const lostPlan = rescore();
    assert.equal(lostPlan.status, 2);
    assert.match(lostPlan.stderr, /plan-x-r2-rep1-baseline: no recorded review for round 2/);
    fs.writeFileSync(baselinePlanRun, savedPlanRun);

    writeJson(path.join(suiteDir, 'fixtures', 'code-x', 'blocker-keywords.json'), { 'R2:F9': [['agent']] });
    const unknown = spawnSync(process.execPath, [SCRIPT, 'rescore', '--suite', suiteDir, '--results', resultsFile], { encoding: 'utf8' });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown blocker R2:F9/);
    writeJson(path.join(suiteDir, 'fixtures', 'code-x', 'blocker-keywords.json'), { 'R2:F3': [[]] });
    const empty = spawnSync(process.execPath, [SCRIPT, 'rescore', '--suite', suiteDir, '--results', resultsFile], { encoding: 'utf8' });
    assert.match(empty.stderr, /non-empty array of non-empty string arrays/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plan fixtures freeze the commit their run reviewed, never the repository HEAD at freeze time', () => {
  const dir = makeTmp('debate-bench-plan-commit-');
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const git = (args, date) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) } }).trim();
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 1;\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'reviewed'], '2026-12-01T10:00:00Z');
    const reviewedSha = git(['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 2; // the planned work, landed later\n');
    git(['commit', '-q', '-am', 'later'], '2026-12-05T10:00:00Z');
    const laterSha = git(['rev-parse', 'HEAD']);

    const home = path.join(dir, 'home');
    const planRun = (runId, extra) => {
      fs.mkdirSync(path.join(home, 'runs', runId, 'round-1'), { recursive: true });
      fs.writeFileSync(path.join(home, 'runs', runId, 'round-1', 'plan.md'), '# Plan\n');
      fs.writeFileSync(path.join(home, 'runs', runId, 'run.json'), JSON.stringify({
        schema: 'debate.run.v1', kind: 'plan', runId, seat: 'claude', cwd: repo, createdAt: '2026-12-03T00:00:00.000Z', outcome: 'completed',
        rounds: [{ round: 1, planPath: 'round-1/plan.md', attempts: [], review: { rating: 8, findings: [] }, verdict: { verdicts: [] } }],
        ...extra,
      }));
    };
    planRun('77777777-7777-4777-8777-777777777771', {});
    planRun('77777777-7777-4777-8777-777777777772', { repoHead: laterSha });
    planRun('77777777-7777-4777-8777-777777777773', { createdAt: '2026-11-01T00:00:00.000Z' });

    const outDir = path.join(dir, 'suite');
    freezeSuite({ home, outDir, manifest: [
      { id: 'p-reflog', kind: 'plan', runId: '77777777-7777-4777-8777-777777777771', repoPath: repo },
      { id: 'p-recorded', kind: 'plan', runId: '77777777-7777-4777-8777-777777777772', repoPath: repo },
      { id: 'p-pinned', kind: 'plan', runId: '77777777-7777-4777-8777-777777777773', repoPath: repo, repoCommit: reviewedSha.slice(0, 7) },
    ] });
    const frozen = id => JSON.parse(fs.readFileSync(path.join(outDir, 'fixtures', id, 'fixture.json'), 'utf8'));
    assert.deepEqual([frozen('p-reflog').repoCommit, frozen('p-reflog').repoCommitSource], [reviewedSha, 'reflog']);
    assert.deepEqual([frozen('p-recorded').repoCommit, frozen('p-recorded').repoCommitSource], [laterSha, 'run']);
    assert.deepEqual([frozen('p-pinned').repoCommit, frozen('p-pinned').repoCommitSource], [reviewedSha, 'manifest']);
    const checkout = path.join(dir, 'checkout');
    checkoutPlanRepo(outDir, 'p-reflog', checkout);
    assert.equal(fs.readFileSync(path.join(checkout, 'app.js'), 'utf8'), 'export const v = 1;\n');

    // A run older than the reflog, with no record and no pin, cannot be frozen at a guessed commit.
    assert.throws(() => freezeSuite({ home, outDir: path.join(dir, 'suite-2'), manifest: [
      { id: 'p-unknown', kind: 'plan', runId: '77777777-7777-4777-8777-777777777773', repoPath: repo },
    ] }), /set repoCommit for p-unknown in the manifest/);
    assert.throws(() => freezeSuite({ home, outDir: path.join(dir, 'suite-3'), manifest: [
      { id: 'p-bad-pin', kind: 'plan', runId: '77777777-7777-4777-8777-777777777773', repoPath: repo, repoCommit: 'deadbeef' },
    ] }), /manifest commit deadbeef is not in/);

    // Git translates its reflog warning; a translated warning must not let the oldest entry stand in.
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/bash
case "$*" in
  *'HEAD@{'*) "${realGit}" "$@" 2> >(sed "s/only goes back to/ne remonte qu'à/" >&2); status=$?; wait; exit $status ;;
esac
exec "${realGit}" "$@"
`, { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
    try {
      assert.throws(() => freezeSuite({ home, outDir: path.join(dir, 'suite-4'), manifest: [
        { id: 'p-localized', kind: 'plan', runId: '77777777-7777-4777-8777-777777777773', repoPath: repo },
      ] }), /set repoCommit for p-localized in the manifest/);
    } finally {
      process.env.PATH = savedPath;
    }

    // A recorded commit from a worktree that no longer exists needs a repoPath, not an empty checkout.
    planRun('77777777-7777-4777-8777-777777777774', { cwd: path.join(dir, 'deleted-worktree'), repoHead: reviewedSha });
    assert.throws(() => freezeSuite({ home, outDir: path.join(dir, 'suite-5'), manifest: [
      { id: 'p-gone', kind: 'plan', runId: '77777777-7777-4777-8777-777777777774' },
    ] }), /no Git repository is available to freeze it from; set repoPath/);

    // Symbolic revisions resolve to the current tip, so pins must be hexadecimal commit IDs.
    for (const pin of ['HEAD', 'master']) {
      assert.throws(() => freezeSuite({ home, outDir: path.join(dir, `suite-pin-${pin}`), manifest: [
        { id: 'p-symbolic', kind: 'plan', runId: '77777777-7777-4777-8777-777777777773', repoPath: repo, repoCommit: pin },
      ] }), /manifest commit .* must be a hexadecimal commit ID/);
    }
    planRun('77777777-7777-4777-8777-777777777777', { repoHead: 'HEAD' });
    assert.throws(() => freezeSuite({ home, outDir: path.join(dir, 'suite-run-symbolic'), manifest: [
      { id: 'p-run-symbolic', kind: 'plan', runId: '77777777-7777-4777-8777-777777777777', repoPath: repo },
    ] }), /run commit HEAD must be a hexadecimal commit ID/);

    // A run reviewed outside Git stays repository-free even after its directory becomes a repository.
    const laterRepo = path.join(dir, 'later-repo');
    fs.mkdirSync(laterRepo);
    planRun('77777777-7777-4777-8777-777777777778', { cwd: laterRepo, repoHead: null });
    execFileSync('git', ['-C', laterRepo, 'init', '-q']);
    fs.writeFileSync(path.join(laterRepo, 'notes.md'), 'later\n');
    execFileSync('git', ['-C', laterRepo, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'later']);
    freezeSuite({ home, outDir: path.join(dir, 'suite-later-repo'), manifest: [
      { id: 'p-later-repo', kind: 'plan', runId: '77777777-7777-4777-8777-777777777778' },
    ] });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'suite-later-repo', 'fixtures', 'p-later-repo', 'fixture.json'), 'utf8')).bundlePath, null);

    // An older run (no repoHead field) whose checkout is gone has unknown provenance and is rejected.
    planRun('77777777-7777-4777-8777-777777777775', { cwd: path.join(dir, 'deleted-worktree') });
    assert.throws(() => freezeSuite({ home, outDir: path.join(dir, 'suite-6'), manifest: [
      { id: 'p-gone-old', kind: 'plan', runId: '77777777-7777-4777-8777-777777777775' },
    ] }), /checkout .*deleted-worktree no longer exists; set repoPath and repoCommit/);
    // A run that recorded repoHead: null reviewed outside Git and still freezes without a repository.
    planRun('77777777-7777-4777-8777-777777777776', { cwd: path.join(dir, 'deleted-worktree'), repoHead: null });
    freezeSuite({ home, outDir: path.join(dir, 'suite-7'), manifest: [
      { id: 'p-outside-git', kind: 'plan', runId: '77777777-7777-4777-8777-777777777776' },
    ] });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'suite-7', 'fixtures', 'p-outside-git', 'fixture.json'), 'utf8')).bundlePath, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReplay --chain-plan-rounds chains R1 -> synthetic verdict -> R2 in one shared DEBATE_HOME and tracks per-agent resume metrics', () => {
  const dir = makeTmp('debate-bench-chain-');
  try {
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    const home = path.join(dir, 'home');
    const planRunId = '88888888-8888-4888-8888-888888888888';
    const planDir = path.join(home, 'runs', planRunId);
    fs.mkdirSync(path.join(planDir, 'round-1'), { recursive: true });
    fs.mkdirSync(path.join(planDir, 'round-2'), { recursive: true });
    fs.writeFileSync(path.join(planDir, 'round-1', 'plan.md'), '# Plan\n## Retries\nRetry forever.\n');
    fs.writeFileSync(path.join(planDir, 'round-2', 'plan.md'), '# Plan\n## Retries\nCap retries at 3.\n');
    fs.writeFileSync(path.join(planDir, 'run.json'), JSON.stringify({
      schema: 'debate.run.v1', kind: 'plan', runId: planRunId, seat: 'claude', cwd: repo, repoHead: execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), outcome: 'completed',
      rounds: [
        {
          round: 1, planPath: 'round-1/plan.md',
          attempts: [{ attempt: 1, status: 'completed', seconds: 10, agents: [] }],
          review: { rating: 6, findings: [{ id: 'F1', severity: 'blocking', where: 'Retries', claim: 'Retry loop unbounded' }] },
          verdict: { verdicts: [{ id: 'F1', verdict: 'confirm', change: 'Cap retries' }] },
        },
        {
          round: 2, planPath: 'round-2/plan.md',
          attempts: [{ attempt: 1, status: 'completed', seconds: 8, agents: [] }],
          review: { rating: 9, findings: [] },
          verdict: { verdicts: [] },
        },
      ],
    }));

    const suiteDir = path.join(dir, 'suite');
    freezeSuite({ home, outDir: suiteDir, manifest: [{ id: 'plan-chain-2r', kind: 'plan', runId: planRunId, repoPath: repo }] });

    assert.throws(() => runReplay({
      suiteDir, outDir: path.join(dir, 'bad-chain'), variantSpec: { name: 'v' },
      chainPlanRounds: true, minRound: 2, dryRun: true,
    }), /chain-plan-rounds requires --min-round 1/i);

    const logFile = path.join(dir, 'chain-calls.jsonl');
    const stubCli = path.join(dir, 'stub-chain.mjs');
    fs.writeFileSync(stubCli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const home = process.env.DEBATE_HOME;
const reuse = process.env.DEBATE_PLAN_SESSION_REUSE === '1';
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: argv.slice(0, 3), home, reuse }) + '\\n');
if (argv[0] === 'plan' && argv[1] === 'review') {
  const runIdx = argv.indexOf('--run');
  if (runIdx === -1) {
    const runId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const attemptDir = path.join(home, 'runs', runId, 'round-1', 'attempt-1');
    fs.mkdirSync(path.join(attemptDir, 'relay'), { recursive: true });
    fs.mkdirSync(path.join(attemptDir, 'relay-secondary-1'), { recursive: true });
    fs.writeFileSync(path.join(attemptDir, 'relay', 'result.json'), JSON.stringify({ status: 'completed' }));
    fs.writeFileSync(path.join(attemptDir, 'relay', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10000, cached_input_tokens: 2000, output_tokens: 200 } }) + '\\n');
    fs.writeFileSync(path.join(attemptDir, 'relay-secondary-1', 'result.json'), JSON.stringify({ status: 'completed', usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500, output_tokens: 150 }, totalCostUsd: 0.05 }));
    fs.writeFileSync(path.join(home, 'runs', runId, 'run.json'), JSON.stringify({
      runId, kind: 'plan',
      rounds: [{
        round: 1,
        review: { findings: [{ id: 'F1', severity: 'blocking', where: 'Retries', claim: 'Retry loop unbounded', evidence: 'plan.md:2' }] },
        attempts: [{
          attempt: 1,
          agents: [
            { stage: 'primary', implementer: 'codex', model: 'gpt-5.4', status: 'completed', sessionId: 'codex-r1', seconds: 4 },
            { stage: 'secondary-1', implementer: 'claude', model: 'claude-sonnet', status: 'completed', sessionId: 'claude-r1', seconds: 3 },
          ],
        }],
      }],
    }));
    console.log(JSON.stringify({
      ok: true, runId, round: 1, runStatus: 'awaiting_verdict', rating: 6,
      findings: [{ id: 'F1', severity: 'blocking', where: 'Retries', claim: 'Retry loop unbounded', evidence: 'plan.md:2' }],
      assumptions: [{ id: 'A1', decision: 'Cap?', recommended: '3', options: ['3', '5'] }],
      contests: [],
      artifacts: { attemptDir },
    }));
    process.exit(0);
  }
  const runId = argv[runIdx + 1];
  const cur = JSON.parse(fs.readFileSync(path.join(home, 'runs', runId, 'run.json'), 'utf8'));
  const attemptDir = path.join(home, 'runs', runId, 'round-2', 'attempt-1');
  fs.mkdirSync(path.join(attemptDir, 'relay'), { recursive: true });
  fs.mkdirSync(path.join(attemptDir, 'relay-secondary-1'), { recursive: true });
  fs.writeFileSync(path.join(attemptDir, 'relay', 'result.json'), JSON.stringify({ status: 'completed' }));
  fs.writeFileSync(path.join(attemptDir, 'relay', 'events.jsonl'), JSON.stringify({ type: 'turn.completed', usage: { input_tokens: reuse ? 4000 : 12000, cached_input_tokens: reuse ? 3500 : 2000, output_tokens: 100 } }) + '\\n');
  fs.writeFileSync(path.join(attemptDir, 'relay-secondary-1', 'result.json'), JSON.stringify({ status: 'completed', usage: { input_tokens: 500, cache_read_input_tokens: reuse ? 3000 : 7000, cache_creation_input_tokens: 200, output_tokens: 80 }, totalCostUsd: 0.02 }));
  cur.rounds.push({
    round: 2,
    review: { findings: [] },
    attempts: [{
      attempt: 1,
      agents: [
        { stage: 'primary', implementer: 'codex', model: 'gpt-5.4', status: 'completed', sessionId: 'codex-r1', ...(reuse ? { resumedSession: 'codex-r1' } : {}), seconds: 2 },
        { stage: 'secondary-1', implementer: 'claude', model: 'claude-sonnet', status: 'completed', sessionId: 'claude-r1', ...(reuse ? { resumedSession: 'claude-r1' } : {}), seconds: 2 },
      ],
    }],
  });
  fs.writeFileSync(path.join(home, 'runs', runId, 'run.json'), JSON.stringify(cur));
  console.log(JSON.stringify({ ok: true, runId, round: 2, runStatus: 'awaiting_verdict', rating: 9, findings: [], assumptions: [], contests: [], artifacts: { attemptDir } }));
  process.exit(0);
}
if (argv[0] === 'plan' && argv[1] === 'verdict') {
  const verdictPath = argv[argv.indexOf('--verdicts') + 1];
  const v = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
  if (!v.verdicts.some(x => x.id === 'F1') || !v.assumptions.some(x => x.id === 'A1')) process.exit(4);
  console.log(JSON.stringify({ ok: true, runStatus: 'continue' }));
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });

    const outDir = path.join(dir, 'chain-out');
    const payload = runReplay({
      suiteDir,
      outDir,
      kindFilter: 'plan',
      chainPlanRounds: true,
      baselineSpec: { name: 'fresh', env: { DEBATE_PLAN_SESSION_REUSE: '0' } },
      variantSpec: { name: 'session-reuse', env: { DEBATE_PLAN_SESSION_REUSE: '1' } },
      cliPath: stubCli,
    });

    assert.equal(payload.results.baseline.plan.length, 2);
    assert.equal(payload.results.variant.plan.length, 2);
    const varR2 = payload.results.variant.plan.find(r => r.round === 2);
    const baseR2 = payload.results.baseline.plan.find(r => r.round === 2);
    assert.equal(varR2.chained, true);
    assert.equal(varR2.resumedCount, 2);
    assert.equal(baseR2.resumedCount, 0);
    assert.equal(varR2.agents.length, 2);
    assert.equal(varR2.agents[0].resumedSession, 'codex-r1');
    assert.equal(varR2.agents[1].resumedSession, 'claude-r1');
    assert.ok(payload.comparison.plan.inputTokenDeltaPct < 0);

    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const varCalls = calls.filter(c => c.reuse);
    assert.equal(varCalls.length, 3, 'review R1 -> verdict R1 -> review R2');
    assert.equal(new Set(varCalls.map(c => c.home)).size, 1, 'all chained calls in one arm must share DEBATE_HOME');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replay-benchmark handles session-fallback relay dirs, normalized frozen Claude costs, and later-round preflight failures', () => {
  const dir = makeTmp('debate-replay-session-edge-');
  try {
    // 1. resolvePlanAgentDirs maps session fallback -> relay-fresh and subsequent lane failover -> relay-fallback-1
    const attemptDir = path.join(dir, 'attempt-1');
    const resolved = resolvePlanAgentDirs(attemptDir, [
      { stage: 'primary', implementer: 'codex', supersededBySessionFallback: true },
      { stage: 'primary', implementer: 'codex', supersededByFailover: true },
      { stage: 'primary', implementer: 'claude' },
      { stage: 'secondary-1', implementer: 'claude', supersededBySessionFallback: true },
      { stage: 'secondary-1', implementer: 'claude' },
    ]);
    assert.deepEqual(resolved.map(r => path.basename(r.dir)), [
      'relay',
      'relay-fresh',
      'relay-fallback-1',
      'relay-secondary-1',
      'relay-secondary-1-fresh',
    ]);

    // 2. freezeSuite + analyzeSuite prefers normalized agent.cost over raw cumulative Claude totalCostUsd
    const debateHome = path.join(dir, 'home');
    const runId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const runRoot = path.join(debateHome, 'runs', runId);
    const r1Relay = path.join(runRoot, 'round-1', 'attempt-1', 'relay');
    const r2Relay = path.join(runRoot, 'round-2', 'attempt-1', 'relay');
    const r2Fresh = path.join(runRoot, 'round-2', 'attempt-1', 'relay-fresh');
    fs.mkdirSync(r1Relay, { recursive: true });
    fs.mkdirSync(r2Relay, { recursive: true });
    fs.mkdirSync(r2Fresh, { recursive: true });
    fs.writeFileSync(path.join(runRoot, 'round-1', 'plan.md'), '# Plan\nRound 1.\n');
    fs.writeFileSync(path.join(runRoot, 'round-2', 'plan.md'), '# Plan\nRound 2.\n');
    fs.writeFileSync(path.join(r1Relay, 'result.json'), JSON.stringify({ status: 'completed', usage: { input_tokens: 100, output_tokens: 50 }, totalCostUsd: 2.2304334 }));
    fs.writeFileSync(path.join(r2Relay, 'result.json'), JSON.stringify({ status: 'failed', error: 'No conversation found' }));
    fs.writeFileSync(path.join(r2Fresh, 'result.json'), JSON.stringify({ status: 'completed', usage: { input_tokens: 200, output_tokens: 75 }, totalCostUsd: 3.0848998 }));
    fs.writeFileSync(path.join(runRoot, 'run.json'), JSON.stringify({
      runId,
      kind: 'plan',
      seat: 'claude',
      cwd: dir,
      repoHead: null,
      rounds: [
        {
          round: 1,
          planPath: 'round-1/plan.md',
          review: { rating: 6, findings: [] },
          attempts: [{
            attempt: 1,
            dir: 'round-1/attempt-1',
            agents: [{ stage: 'primary', implementer: 'claude', model: 'claude-fable-5-2', status: 'completed', seconds: 10, cost: 2.2304334 }],
          }],
        },
        {
          round: 2,
          planPath: 'round-2/plan.md',
          review: { rating: 9, findings: [] },
          attempts: [{
            attempt: 1,
            dir: 'round-2/attempt-1',
            agents: [
              { stage: 'primary', implementer: 'claude', model: 'claude-fable-5-2', status: 'failed', supersededBySessionFallback: true, seconds: 1 },
              { stage: 'primary', implementer: 'claude', model: 'claude-fable-5-2', status: 'completed', seconds: 5, cost: 0.8544664, cumulativeSessionCost: 3.0848998 },
            ],
          }],
        },
      ],
    }));

    const suiteDir = path.join(dir, 'suite');
    freezeSuite({
      home: debateHome,
      outDir: suiteDir,
      manifest: [{ id: 'plan-resumed-cost', kind: 'plan', runId }],
    });
    const analyzed = analyzeSuite(suiteDir);
    assert.equal(Number(analyzed.plan.reviewerTokens.costUsd.total.toFixed(7)), 3.0848998, 'frozen Claude cost must not double-count Round 1');
    const r2Fixture = JSON.parse(fs.readFileSync(path.join(suiteDir, 'fixtures', 'plan-resumed-cost', 'fixture.json'), 'utf8'));
    const r2Agents = r2Fixture.rounds.find(r => r.round === 2).agents;
    assert.equal(r2Agents[1].usage.input, 200, 'fresh relay usage must be read from relay-fresh');

    // 3. Later-round preflight failure in chained plan replay must NOT attribute Round 1 activity to Round 2
    const preflightStub = path.join(dir, 'stub-preflight-fail.mjs');
    fs.writeFileSync(preflightStub, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const home = process.env.DEBATE_HOME;
if (argv[0] === 'plan' && argv[1] === 'review') {
  const runIdx = argv.indexOf('--run');
  if (runIdx === -1) {
    const rid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const ad = path.join(home, 'runs', rid, 'round-1', 'attempt-1');
    fs.mkdirSync(path.join(ad, 'relay'), { recursive: true });
    fs.writeFileSync(path.join(ad, 'relay', 'result.json'), JSON.stringify({ status: 'completed', usage: { input_tokens: 9000, output_tokens: 300 }, totalCostUsd: 1.5 }));
    fs.writeFileSync(path.join(home, 'runs', rid, 'run.json'), JSON.stringify({
      runId: rid, kind: 'plan',
      rounds: [{ round: 1, review: { findings: [] }, attempts: [{ attempt: 1, dir: 'round-1/attempt-1', agents: [{ stage: 'primary', implementer: 'claude', status: 'completed', seconds: 8, cost: 1.5 }] }] }],
    }));
    console.log(JSON.stringify({ ok: true, runId: rid, round: 1, runStatus: 'awaiting_verdict', rating: 6, findings: [], assumptions: [], contests: [], artifacts: { attemptDir: ad } }));
    process.exit(0);
  }
  const rid = argv[runIdx + 1];
  const r1Ad = path.join(home, 'runs', rid, 'round-1', 'attempt-1');
  // Simulate planPreflight failure returning Round 1's reviewDoc before Round 2 exists
  console.log(JSON.stringify({ ok: true, runId: rid, round: 1, runStatus: 'awaiting_verdict', rating: 6, findings: [{ id: 'F1' }], artifacts: { attemptDir: r1Ad } }));
  process.exit(1);
}
if (argv[0] === 'plan' && argv[1] === 'verdict') {
  console.log(JSON.stringify({ ok: true, runStatus: 'continue' }));
  process.exit(0);
}
process.exit(2);
`, { mode: 0o755 });

    const outDir = path.join(dir, 'preflight-out');
    const replay = runReplay({
      suiteDir,
      outDir,
      kindFilter: 'plan',
      chainPlanRounds: true,
      baselineSpec: { name: 'base' },
      variantSpec: { name: 'var' },
      cliPath: preflightStub,
    });
    const r2Row = replay.results.baseline.plan.find(r => r.round === 2);
    assert.equal(r2Row.invalidOutput, true);
    assert.equal(r2Row.inputTokens, null, 'failed R2 preflight must not inherit R1 tokens');
    assert.equal(r2Row.rating, null, 'failed R2 preflight must not inherit R1 rating');
    assert.deepEqual(r2Row.agents, [], 'failed R2 preflight must not inherit R1 agents');

    // 4. Crafted non-integer / traversal round values in fixture.json must be rejected before scheduling or writing
    const evilFixturePath = path.join(suiteDir, 'fixtures', 'plan-resumed-cost', 'fixture.json');
    const evilDoc = JSON.parse(fs.readFileSync(evilFixturePath, 'utf8'));
    const escapedTarget = path.join(dir, 'escaped-outside.md');
    evilDoc.rounds[0].round = `x/../../${path.basename(dir)}/escaped-outside`;
    fs.writeFileSync(evilFixturePath, JSON.stringify(evilDoc));
    assert.throws(() => runReplay({
      suiteDir,
      outDir: path.join(dir, 'traversal-out'),
      kindFilter: 'plan',
      chainPlanRounds: true,
      baselineSpec: { name: 'base' },
      variantSpec: { name: 'var' },
      cliPath: preflightStub,
    }), /round must be a positive integer/);
    assert.equal(fs.existsSync(escapedTarget), false, 'traversal round must never write outside workDir');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
