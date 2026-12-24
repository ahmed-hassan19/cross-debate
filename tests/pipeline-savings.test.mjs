import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { canSkipFinal, needsJudge, synthesizeFinal } from '../skills/cross-agent-review/scripts/review.mjs';
import { renderInline, renderBody } from '../skills/cross-agent-review/scripts/lib/render.mjs';
import { validateDebate } from '../skills/cross-agent-review/scripts/lib/validate.mjs';
import { joinBackendFindings, codeDoc } from '../skills/cross-agent-review/scripts/code.mjs';
import { renderHistory, reviewDoc } from '../skills/cross-agent-review/scripts/plan.mjs';
import { readHistory, aggregateHistory } from '../scripts/history-report.mjs';
import { createRun } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { makeTmp } from './helpers/repo.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|OPENCODE_)/.test(name)) delete process.env[name];

/** A folder with a `home` for run records, and the CLI working on it. */
function setup(t) {
  const dir = makeTmp('debate-savings-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const cli = (args, input) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', input, env: { ...process.env, DEBATE_HOME: home, XDG_CONFIG_HOME: path.join(dir, 'xdg') } });
  return { dir, home, cli };
}

const HEAD = 'a'.repeat(40);
const MINOR = [
  { id: 'F1', axis: 'correctness', severity: 'non-blocking', confidence: 0.9, file: 'app.js', line_start: 1, line_end: 1, claim: 'Edge case lacks comment', evidence: 'app.js:1', recommendation: 'Document edge case' },
  { id: 'F2', axis: 'efficiency', severity: 'non-blocking', confidence: 0.85, file: 'app.js', line_start: 2, line_end: 2, claim: 'Repeated regex compilation', evidence: 'app.js:2', recommendation: 'Hoist RegExp' },
];
const CONFIRMED = [
  { id: 'F1', verdict: 'confirm', reason: 'Confirmed on app.js:1' },
  { id: 'F2', verdict: 'confirm', reason: 'Confirmed loop allocation on app.js:2' },
];
const mainDoc = (findings, extra) => ({ schema: 'debate-review.findings.v1', head: HEAD, verdict: 'needs-attention', summary: 'Checked.', findings, ...extra });
const debateDoc = (verdicts, extra) => ({ schema: 'debate-review.debate.v1', head: HEAD, verdicts, new_findings: [], ...extra });
const priorBlocker = status => ({ prior_blockers: [{ id: 'R1:F1', status, evidence: `app.js:2 is ${status}` }] });

test('the final stage is skipped only when nothing is left to decide', () => {
  const patched = [{ ...MINOR[0], suggestion: 'export const x = 2;' }, MINOR[1]];
  const blocking = ([first, ...rest]) => [{ ...first, severity: 'blocking' }, ...rest];
  const disputed = verdict => [{ id: 'F1', verdict, reason: 'minor' }, CONFIRMED[1]];
  const added = { new_findings: [{ id: 'D1' }] };
  const [local, pullRequest] = [{ local: true }, { local: false }];
  for (const [label, expected, options, findings, verdicts, debateExtra, mainExtra] of [
    ['no findings, local', true, local, [], []],
    ['no findings, pull request', true, pullRequest, [], []],
    ['agreed minor findings, local', true, local, MINOR, CONFIRMED],
    ['agreed minor findings, pull request', false, pullRequest, MINOR, CONFIRMED],
    ['a blocking finding', false, local, blocking(MINOR), CONFIRMED],
    ['a downgrade', false, local, MINOR, disputed('downgrade')],
    ['a refutation', false, local, MINOR, disputed('refute')],
    ['a new finding of the second reviewer', false, local, MINOR, CONFIRMED, added],
    ['a patch that would be shown', false, local, patched, CONFIRMED],
    ['an earlier blocker both call fixed', true, local, [], [], priorBlocker('fixed'), priorBlocker('fixed')],
    ['an earlier blocker one calls still present', false, local, [], [], priorBlocker('still_present'), priorBlocker('fixed')],
    ['an earlier blocker fixed for one, not applicable for the other', false, local, [], [], priorBlocker('not_applicable'), priorBlocker('fixed')],
    ['an earlier blocker both call still present', false, local, [], [], priorBlocker('still_present'), priorBlocker('still_present')],
  ]) assert.equal(canSkipFinal(mainDoc(findings, mainExtra), debateDoc(verdicts, debateExtra), options), expected, label);
});

test('a candidate review asks the judge only when it is on and the reviewers really disagree', () => {
  const blocking = [{ ...MINOR[0], severity: 'blocking', suggestion: 'export const x = 2;' }, MINOR[1]];
  const ruled = verdict => [{ id: 'F1', reason: 'rare', ...verdict }, CONFIRMED[1]];
  for (const [label, disagrees, verdicts, debateExtra, mainExtra] of [
    ['a confirmed blocker with a patch', false, CONFIRMED],
    ['a lowered severity', false, ruled({ verdict: 'downgrade', severity: 'non-blocking' })],
    ['a rejected finding', true, ruled({ verdict: 'refute' })],
    ['a new finding of the second reviewer', true, CONFIRMED, { new_findings: [{ id: 'D1' }] }],
    ['an earlier blocker both call still present', false, CONFIRMED, priorBlocker('still_present'), priorBlocker('still_present')],
    ['an earlier blocker only the first calls fixed', true, CONFIRMED, priorBlocker('still_present'), priorBlocker('fixed')],
    ['an earlier blocker only the second calls fixed', true, CONFIRMED, priorBlocker('fixed'), priorBlocker('still_present')],
  ]) {
    const [main, debate] = [mainDoc(blocking, mainExtra), debateDoc(verdicts, debateExtra)];
    assert.equal(needsJudge(main, debate), disagrees, label);
    assert.equal(canSkipFinal(main, debate, { local: true, candidate: { judge: true } }), !disagrees, label);
    assert.equal(canSkipFinal(main, debate, { local: true, candidate: { judge: false } }), true, label);
  }
});

test('without a judge, a lowered severity applies and every disagreement stays visible to the agent', () => {
  const finding = id => ({ ...MINOR[0], id, severity: 'blocking', claim: `claim ${id}` });
  const main = mainDoc([...['F1', 'F2', 'F3', 'F4', 'F5'].map(finding), { ...finding('F6'), severity: 'non-blocking' }]);
  const debate = debateDoc([
    { id: 'F1', verdict: 'confirm', reason: 'traced' },
    { id: 'F2', verdict: 'refute', reason: 'guarded at app.js:9' },
    { id: 'F3', verdict: 'downgrade', severity: 'non-blocking', reason: 'rare' },
    { id: 'F4', verdict: 'downgrade', reason: 'confidence only' },
    { id: 'F5', verdict: 'downgrade', severity: 'non-blocking' },
    { id: 'F6', verdict: 'downgrade', severity: 'non-blocking', reason: 'never blocking' },
  ], { new_findings: [finding('D1')] });
  validateDebate(debate, main);
  assert.deepEqual(synthesizeFinal(HEAD, main, debate).doc.findings.map(f => [f.id, f.status, f.severity, f.debate_note]), [
    ['F1', 'agreed', 'blocking', 'traced'],
    ['F2', 'contested', 'blocking', 'guarded at app.js:9'],
    ['F3', 'agreed', 'non-blocking', 'Lowered from blocking by the second reviewer: rare'],
    ['F4', 'agreed', 'blocking', 'confidence only'],
    ['F5', 'agreed', 'non-blocking', 'Lowered from blocking by the second reviewer'],
    ['F6', 'agreed', 'non-blocking', 'never blocking'],
    ['D1', 'agreed', 'blocking', 'Raised by the second reviewer; the first reviewer did not check it.'],
  ]);
  assert.throws(() => validateDebate({ ...debate, verdicts: debate.verdicts.map(v => (v.id === 'F3' ? { ...v, severity: 'minor' } : v)) }, main), /severity must be blocking\|non-blocking/);

  for (const [first, second] of [['fixed', 'still_present'], ['still_present', 'fixed']]) {
    const { doc } = synthesizeFinal(HEAD, mainDoc([], priorBlocker(first)), debateDoc([], priorBlocker(second)), { priorBlockerIds: ['R1:F1'] });
    assert.deepEqual(doc.prior_blockers.map(b => [b.id, b.status, b.evidence]), [['R1:F1', 'still_present', 'app.js:2 is still_present']], 'an earlier blocker stays open while either reviewer still sees it');
  }
});

test('the report that stands in for a skipped final stage renders, joins and counts like a real one', (t) => {
  const [main, debate] = [mainDoc(MINOR, priorBlocker('fixed')), debateDoc(CONFIRMED, priorBlocker('fixed'))];
  const { doc } = synthesizeFinal(HEAD, main, debate, { priorBlockerIds: ['R1:F1'] });
  assert.equal('prior_blockers' in synthesizeFinal(HEAD, mainDoc(MINOR), debateDoc(CONFIRMED)).doc, false);
  assert.equal(doc.schema, 'debate-review.final.v1');
  assert.deepEqual(doc.findings.map(f => [f.id, f.status, f.debate_note]), CONFIRMED.map(v => [v.id, 'agreed', v.reason]));
  assert.deepEqual(doc.prior_blockers.map(b => [b.id, b.status]), [['R1:F1', 'fixed']]);

  assert.match(renderInline(doc.findings[0]), /Confirmed on app\.js:1/);
  const body = renderBody({ who: { main: { implementer: 'codex' }, debate: { implementer: 'claude' } }, finalDoc: doc, posted: doc.findings, unanchored: [] });
  assert.match(body, /agreed=2 contested=0 p0=0 p1=0 p2=2/);

  const backendRun = {
    schema: 'debate-review.run.v1',
    local: true,
    startedAt: '2026-12-14T00:00:00Z',
    finishedAt: '2026-12-14T00:01:00Z',
    stages: {
      main: { seconds: 10, who: { lane: 'review-main', implementer: 'codex' }, doc: main },
      debate: { seconds: 12, who: { lane: 'review-debate', implementer: 'claude' }, doc: debate },
      final: { shortCircuited: true, seconds: 0, doc },
    },
    posted: { body, comments: [], withdrawn: [] },
  };
  const joined = joinBackendFindings(backendRun, 1);
  assert.equal(joined.error, undefined);
  assert.deepEqual(joined.findings.map(f => f.status), ['agreed', 'agreed']);

  const { dir, home } = setup(t);
  const runFile = path.join(dir, 'cache', 'local', 'repo', 'main', 'aaaaaaaaaaaa', 'run.json');
  fs.mkdirSync(path.dirname(runFile), { recursive: true });
  fs.writeFileSync(runFile, JSON.stringify(backendRun));
  const { standalone } = aggregateHistory(readHistory({ home, reviewCache: path.join(dir, 'cache'), archives: [] }));
  assert.deepEqual([standalone.records, standalone.finalDispositions.agreed], [1, 2]);
});

test('renderHistory compacts confirmed and older-round findings while preserving all assumptions and R(N-1) disputes', () => {
  const run = {
    rounds: [
      {
        round: 1,
        review: {
          findings: [
            { id: 'F1', where: 'step 1', claim: 'Confirmed in R1', evidence: 'long R1 evidence 1', severity: 'blocking', recommendation: 'long rec 1' },
            { id: 'F2', where: 'step 2', claim: 'Modified in R1', evidence: 'long R1 evidence 2', severity: 'blocking', recommendation: 'long rec 2' },
          ],
          assumptions: [
            { id: 'A1', decision: 'Cache TTL', recommended: '5m default', options: ['5m default', '1h'] },
            { id: 'A2', decision: 'Retry policy', recommended: 'exponential', options: ['exponential', 'fixed'] },
          ],
          contests: [],
        },
        verdict: {
          verdicts: [
            { id: 'F1', verdict: 'confirm', reason: 'agreed verbose', evidence: 'ev1', change: 'fixed step 1' },
            { id: 'F2', verdict: 'modify', reason: 'partial fix reason', evidence: 'ev2', change: 'adjusted step 2' },
          ],
          assumptions: [
            { id: 'A1', resolution: 'kept_default', changed_plan: false },
            { id: 'A2', resolution: 'open', changed_plan: false },
          ],
          missed: [{ claim: 'Missed note', evidence: 'src:1', change: 'added note', fixed: true }],
        },
      },
      {
        round: 2,
        review: {
          findings: [
            { id: 'F3', where: 'step 3', claim: 'Confirmed in R2', evidence: 'long R2 evidence 3', severity: 'non-blocking', recommendation: 'long rec 3' },
            { id: 'F4', where: 'step 4', claim: 'Discarded in R2', evidence: 'long R2 evidence 4', severity: 'blocking', recommendation: 'long rec 4' },
          ],
          assumptions: [],
          contests: [{ id: 'F2', stance: 'maintain', reason: 'still risky', evidence: 'src:20' }],
        },
        verdict: {
          verdicts: [
            { id: 'F3', verdict: 'confirm', reason: 'ok verbose', evidence: 'ev3', change: 'updated step 3' },
            { id: 'F4', verdict: 'discard', reason: 'not applicable', evidence: 'ev4' },
          ],
          contest_rulings: [{ id: 'F2', ruling: 'stand', reason: 'acceptable risk', evidence: 'src:22' }],
          assumptions: [{ id: 'A2', resolution: 'answered_by_user', answer: 'fixed', changed_plan: true }],
          missed: [],
        },
      },
    ],
  };

  // Round 2 view: R1 F2 (modify) full; R1 F1 (confirm) compact; ALL assumptions preserved (including kept_default's recommended).
  const h2 = JSON.parse(renderHistory(run, 2));
  assert.deepEqual(h2[0].findings[0], { id: 'F1', claim: 'Confirmed in R1' });
  assert.equal(h2[0].findings[1].evidence, 'long R1 evidence 2');
  assert.deepEqual(h2[0].verdicts[0], { id: 'F1', verdict: 'confirm', change: 'fixed step 1' });
  assert.equal(h2[0].verdicts[1].reason, 'partial fix reason');
  assert.equal(h2[0].assumptions[0].recommended, '5m default');
  assert.deepEqual(h2[0].assumptions[0].options, ['5m default', '1h']);
  assert.deepEqual(h2[0].resolutions[0], { id: 'A1', resolution: 'kept_default', changed_plan: false });
  assert.equal(h2[0].missed.length, 1);

  // Round 3 view: R1 findings/verdicts compact; R1 assumptions STILL preserved intact; R2 F3 compact, R2 F4 (discard) full.
  const h3 = JSON.parse(renderHistory(run, 3));
  assert.deepEqual(h3[0].findings[1], { id: 'F2', claim: 'Modified in R1' });
  assert.deepEqual(h3[0].verdicts[1], { id: 'F2', verdict: 'modify', change: 'adjusted step 2' });
  assert.equal(h3[0].assumptions[0].recommended, '5m default');
  assert.deepEqual(h3[0].assumptions[1].options, ['exponential', 'fixed']);
  assert.deepEqual(h3[1].findings[0], { id: 'F3', claim: 'Confirmed in R2' });
  assert.equal(h3[1].findings[1].evidence, 'long R2 evidence 4');
  assert.equal(h3[1].verdicts[1].reason, 'not applicable');
  assert.equal(h3[1].contest_rulings[0].reason, 'acceptable risk');
});

test('code wait --compact emits single-line JSON, compacts agents, and deduplicates identical finalClaim/finalAdvice while keeping distinct details', (t) => {
  const { dir, home, cli } = setup(t);
  const runId = '55555555-5555-4555-8555-555555555555';
  createRun(home, {
    schema: 'debate.run.v1',
    kind: 'code',
    runId,
    seat: 'opencode',
    sessionId: 'sess-compact',
    sessionKey: 'opencode:sess-compact',
    cwd: dir,
    createdAt: '2026-12-14T00:00:00Z',
    updatedAt: '2026-12-14T00:01:00Z',
    finishedAt: null,
    status: 'awaiting_verdict',
    stopReason: null,
    outcome: null,
    retryUsed: false,
    timeout: '30m',
    warnings: [],
    preflight: null,
    code: {
      repoKey: 'repo-1', worktreeRoot: dir, gitDir: path.join(dir, '.git'),
      baseSha: 'a'.repeat(40), branch: 'feat/test', phase: 'candidate',
      candidateCommit: 'b'.repeat(40), candidateTree: 'c'.repeat(40),
      adopted: false, adoptionEvidence: null, commitsInRange: 1,
      reviewedTree: 'c'.repeat(40), reviewedCommit: 'b'.repeat(40),
      checks: [], secretScan: null, nothingToReview: false,
    },
    rounds: [{
      round: 1,
      candidateCommit: 'b'.repeat(40),
      candidateTree: 'c'.repeat(40),
      attempts: [{
        attempt: 1, status: 'completed', dir: 'round-1/attempt-1', seconds: 42,
        agents: [
          {
            stage: 'main', lane: 'review-main', implementer: 'codex', model: 'gpt-6.2-astra',
            requestedModel: 'gpt-6.2-astra', servedModel: 'gpt-6.2-astra', servedModelSource: 'events',
            failureDetails: null, dials: { effort: 'xhigh', variant: null },
            sessionId: 'thr_123', seconds: 25,
            usage: { input: 50000, cacheRead: 30000, cacheWrite: 0, output: 400 },
            cost: null, coverage: 'sandbox', status: 'completed', sameModelAsOrchestrator: false,
          },
          {
            stage: 'debate', lane: 'review-debate', implementer: 'claude', model: 'claude-fable-5-2',
            requestedModel: 'claude-fable-5-2', servedModel: 'claude-fable-5-2-20261101', servedModelSource: 'result',
            failureDetails: null, dials: { effort: 'high', variant: null },
            sessionId: 'ses_456', seconds: 17,
            usage: { input: 20000, cacheRead: 15000, cacheWrite: 500, output: 300 },
            cost: 0.18, coverage: 'complete', status: 'completed', sameModelAsOrchestrator: true,
          },
        ],
        warnings: [],
      }],
      review: {
        summary: 'Two non-blocking notes.',
        findings: [
          {
            id: 'R1:F1', backendId: 'F1', lane: 'review-main', status: 'agreed', severity: 'non-blocking', axis: 'correctness',
            file: 'app.js', line_start: 10, line_end: 12,
            claim: 'Identical claim text', evidence: 'app.js:10', recommendation: 'Identical rec text',
            confidence: 0.9, debateVerdict: 'confirm', debateReason: 'Confirmed on app.js:10', debateNote: 'Both agree.',
            finalClaim: 'Identical claim text',
            finalAdvice: { file: 'app.js', line_start: 10, line_end: 12, recommendation: 'Identical rec text' },
          },
          {
            id: 'R1:F2', backendId: 'F2', lane: 'review-main', status: 'agreed', severity: 'non-blocking', axis: 'docs',
            file: 'README.md', line_start: 5, line_end: 5,
            claim: 'Original claim', evidence: 'README.md:5', recommendation: 'Original rec',
            confidence: 0.8, debateVerdict: 'downgrade', debateReason: 'Narrow scope', debateNote: 'Narrowed to line 6.',
            finalClaim: 'Updated final claim',
            finalAdvice: { file: 'README.md', line_start: 6, line_end: 7, recommendation: 'Updated final rec' },
          },
        ],
      },
      verdict: null,
      warnings: [],
    }],
  });

  const [full, compact] = [[], ['--compact']].map(flags => {
    const r = cli(['code', 'wait', '--run', runId, '--max-wait', '180s', ...flags]);
    assert.equal(r.status, 0, r.stderr);
    return { text: r.stdout, doc: JSON.parse(r.stdout) };
  });
  assert.ok(full.text.includes('\n  '), 'full wait output stays pretty-printed');
  assert.equal(full.doc.findings[0].finalClaim, 'Identical claim text');
  assert.deepEqual(full.doc.findings[0].finalAdvice, { file: 'app.js', line_start: 10, line_end: 12, recommendation: 'Identical rec text' });
  assert.equal(full.doc.agents[0].sessionId, 'thr_123');

  assert.equal(compact.text.trim(), JSON.stringify(compact.doc), 'compact output is single-line JSON');
  const [same, changed] = compact.doc.findings;
  assert.deepEqual(['finalClaim', 'finalAdvice'].map(key => key in same), [false, false]);
  assert.deepEqual([same.claim, same.debateVerdict, same.debateReason, same.debateNote], ['Identical claim text', 'confirm', 'Confirmed on app.js:10', 'Both agree.']);
  assert.equal(changed.finalClaim, 'Updated final claim');
  assert.deepEqual(changed.finalAdvice, { file: 'README.md', line_start: 6, line_end: 7, recommendation: 'Updated final rec' });

  // Compact agents omit verbose session/dials/usage/null failureDetails, keep identity & diagnostics
  assert.deepEqual(compact.doc.agents, [{
    stage: 'main', lane: 'review-main', implementer: 'codex', model: 'gpt-6.2-astra',
    status: 'completed', seconds: 25, coverage: 'sandbox',
  }, {
    stage: 'debate', lane: 'review-debate', implementer: 'claude', model: 'claude-fable-5-2',
    servedModel: 'claude-fable-5-2-20261101', status: 'completed', seconds: 17, coverage: 'complete',
    sameModelAsOrchestrator: true,
  }]);
  assert.deepEqual([compact.doc.usage, compact.doc.cost], [full.doc.usage, full.doc.cost], 'totals stay');

  const bad = cli(['code', 'finish', '--run', runId, '--compact']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr + bad.stdout, /--compact requires code wait/);
});

test('plan finish --compact omits finishedBody when writtenTo wrote to disk, but keeps it for stdin-only finish', (t) => {
  const { dir, home, cli } = setup(t);
  const planFile = path.join(dir, 'plan.md');
  const longPlan = `# Implementation Plan\n\n${'Detailed section body.\n'.repeat(300)}`;
  const [fileRun, stdinRun] = ['66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777'];
  fs.writeFileSync(planFile, longPlan);
  for (const [runId, origin, sourcePath] of [[fileRun, 'file', planFile], [stdinRun, 'stdin', null]]) {
    createRun(home, {
      schema: 'debate.run.v1', kind: 'plan', runId, seat: 'claude', sessionId: 'sess-p', sessionKey: 'claude:sess-p',
      cwd: dir, createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:01:00Z', finishedAt: null,
      status: 'stopped', stopReason: 'rating', outcome: null, retryUsed: false, timeout: '20m',
      warnings: [], preflight: null, judgeRetryUsed: false,
      plan: { sourcePath, origin, firstFinishedAt: null, receipt: null, finalBody: null },
      rounds: [{
        round: 1, planDigest: 'deadbeef', planPath: 'round-1/plan.md',
        attempts: [{ attempt: 1, status: 'completed', dir: 'round-1/attempt-1', agents: [] }],
        review: { rating: 9, summary: 'Good', findings: [], assumptions: [], contests: [], reviews: [] },
        verdict: { review_rating: 9, verdicts: [], contest_rulings: [], assumptions: [], missed: [], no_further_review: false },
      }],
    });
  }
  const finish = (runId, plan, input) => {
    const r = cli(['plan', 'finish', '--run', runId, '--plan', plan, '--compact'], input);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), JSON.stringify(JSON.parse(r.stdout)));
    return JSON.parse(r.stdout);
  };

  const written = finish(fileRun, planFile);
  assert.equal(written.writtenTo, planFile);
  assert.equal('finishedBody' in written, false);
  assert.ok(written.reviewSection.includes('debate-plan:begin'));
  const onDisk = fs.readFileSync(planFile, 'utf8');
  assert.ok(onDisk.includes('Detailed section body.') && onDisk.includes('debate-plan:begin'));

  const printed = finish(stdinRun, '-', longPlan);
  assert.equal(printed.writtenTo, null);
  assert.ok(printed.finishedBody.includes('Detailed section body.'));

  const bad = cli(['plan', 'verdict', '--run', fileRun, '--compact']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr + bad.stdout, /--compact requires plan wait or plan finish/);
});

test('codeDoc and reviewDoc attach earlyStopHint only when awaiting_verdict, under round limit, with zero blockers (and rating >= 8 for plans)', () => {
  const agreed = { id: 'F1', severity: 'non-blocking', status: 'agreed', claim: 'minor' };
  const blocker = { ...agreed, severity: 'blocking' };
  const attempts = [{ attempt: 1, status: 'completed', dir: 'round-1/attempt-1', reviewer: { implementer: 'codex' }, reviewers: [{ implementer: 'codex' }], agents: [], seconds: 10, warnings: [] }];
  const hint = (kind, { status = 'awaiting_verdict', roundNo = 1, review, ...round } = {}) => {
    const earlier = [1, 2].slice(0, roundNo - 1).map(n => ({ round: n, warnings: [], attempts: [], review: null, verdict: {} }));
    const run = {
      runId: '88888888-8888-4888-8888-888888888888', kind, seat: 'claude', status, stopReason: null, outcome: null, retryUsed: false, warnings: [], preflight: null,
      code: { baseSha: 'a'.repeat(40), branch: 'main', candidateCommit: 'b'.repeat(40), candidateTree: 'c'.repeat(40), adopted: false, commitsInRange: 1, phase: 'candidate', secretScan: null, nothingToReview: false },
      rounds: [...earlier, { round: roundNo, warnings: [], verdict: null, attempts, review: { rating: 8, summary: 'Notes', findings: [agreed], assumptions: [], contests: [], reviews: [], ...review }, ...round }],
    };
    return (kind === 'code' ? codeDoc : reviewDoc)(run).earlyStopHint;
  };

  for (const text of [/no_further_review/, /agent instruction/i, /only touches docs stops by itself/i, /missed findings declaring a change/i]) assert.match(hint('code'), text);
  for (const text of [/no_further_review/, /non-blocking findings or resolved assumptions/i]) assert.match(hint('plan'), text);
  for (const kind of ['code', 'plan']) {
    for (const [label, changed] of [
      ['a blocking finding', { review: { findings: [blocker] } }],
      ['round 3', { roundNo: 3 }],
      ['a stopped run', { status: 'stopped' }],
      ['a running review', { status: 'running' }],
    ]) assert.equal(hint(kind, changed), undefined, `${kind}: ${label}`);
  }
  assert.equal(hint('plan', { review: { rating: 7 } }), undefined, 'plan: low rating');
  const judge = (report, status) => ({ judge: { payload: { disputes: [] }, report, attempts: [{ attempt: 1, status, dir: 'round-1/judge-1' }] } });
  assert.equal(hint('plan', judge(null, 'running')), undefined, 'plan: the judge has not reported');
  assert.match(hint('plan', judge({ recommendations: [] }, 'completed')), /no_further_review/);
});

test('polling wait docs and hints use 180s with --compact while keeping Claude 1s background flow unchanged', () => {
  for (const [file, commands] of Object.entries({
    'SKILL.md': ['wait --run "<run>" --max-wait 1s', 'wait --run "<run>" --max-wait 180s'],
    'references/code.md': ['code wait --run "<run>" --max-wait 1s --compact', 'code wait --run "<run>" --max-wait 180s --compact'],
    'references/plan.md': ['wait --run "<run>" --max-wait 1s --compact', 'wait --run "<run>" --max-wait 180s --compact', 'plan finish --run "<run>" --plan "<plan-file>" --compact'],
  })) {
    const text = fs.readFileSync(path.resolve('skills/cross-agent-review', file), 'utf8');
    for (const command of commands) assert.ok(text.includes(command), `${file}: ${command}`);
  }
});
