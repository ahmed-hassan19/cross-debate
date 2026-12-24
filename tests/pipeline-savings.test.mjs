import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { canSkipFinal, needsJudge, synthesizeFinal } from '../skills/cross-agent-review/scripts/review.mjs';
import { renderInline, renderBody } from '../skills/cross-agent-review/scripts/lib/render.mjs';
import { validateDebate } from '../skills/cross-agent-review/scripts/lib/validate.mjs';
import { joinBackendFindings, codeDoc } from '../skills/cross-agent-review/scripts/code.mjs';
import { renderHistory, reviewDoc } from '../skills/cross-agent-review/scripts/plan.mjs';
import { readHistory, aggregateHistory } from '../scripts/history-report.mjs';
import { createRun } from '../skills/cross-agent-review/scripts/lib/common.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');

function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('canSkipFinal restricts non-empty unanimous shortcut to local non-blocking no-suggestion reviews', () => {
  const head = 'a'.repeat(40);
  const advisory = {
    schema: 'debate-review.findings.v1',
    head,
    verdict: 'needs-attention',
    summary: 'Two non-blocking notes.',
    findings: [
      {
        id: 'F1', axis: 'correctness', severity: 'non-blocking', confidence: 0.9,
        file: 'app.js', line_start: 1, line_end: 1,
        claim: 'Edge case lacks comment', evidence: 'app.js:1', recommendation: 'Document edge case',
      },
      {
        id: 'F2', axis: 'efficiency', severity: 'non-blocking', confidence: 0.85,
        file: 'app.js', line_start: 2, line_end: 2,
        claim: 'Repeated regex compilation', evidence: 'app.js:2', recommendation: 'Hoist RegExp',
      },
    ],
  };
  const confirmAll = {
    schema: 'debate-review.debate.v1',
    head,
    verdicts: [
      { id: 'F1', verdict: 'confirm', reason: 'Confirmed on app.js:1' },
      { id: 'F2', verdict: 'confirm', reason: 'Confirmed loop allocation on app.js:2' },
    ],
    new_findings: [],
  };
  const emptyFindings = { schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Clean.', findings: [] };
  const emptyDebate = { schema: 'debate-review.debate.v1', head, verdicts: [], new_findings: [] };

  // Clean 0/0 skips on both local and PR reviews.
  assert.equal(canSkipFinal(emptyFindings, emptyDebate, { local: false }), true);
  assert.equal(canSkipFinal(emptyFindings, emptyDebate, { local: true }), true);

  // Local + unanimous confirm + all non-blocking + no suggestions -> skip.
  assert.equal(canSkipFinal(advisory, confirmAll, { local: true }), true);

  // PR review (non-local) -> never skips when findings exist.
  assert.equal(canSkipFinal(advisory, confirmAll, { local: false }), false);

  // Any blocking finding -> never skips.
  const withBlocker = { ...advisory, findings: [{ ...advisory.findings[0], severity: 'blocking' }, advisory.findings[1]] };
  assert.equal(canSkipFinal(withBlocker, confirmAll, { local: true }), false);

  // A suggested patch that the review would show -> never skips.
  const withSuggestion = { ...advisory, findings: [{ ...advisory.findings[0], suggestion: 'export const x = 2;' }, advisory.findings[1]] };
  assert.equal(canSkipFinal(withSuggestion, confirmAll, { local: true }), false);

  // The agent rules on a candidate review, so stage 3 runs only as a judge the user turned on, for a real disagreement.
  const downgraded = { ...confirmAll, verdicts: [{ id: 'F1', verdict: 'downgrade', severity: 'non-blocking', reason: 'rare' }, confirmAll.verdicts[1]] };
  const rejected = { ...confirmAll, verdicts: [{ id: 'F1', verdict: 'refute', reason: 'guarded' }, confirmAll.verdicts[1]] };
  const added = { ...confirmAll, new_findings: [{ id: 'D1' }] };
  for (const [debate, disagrees] of [[confirmAll, false], [downgraded, false], [rejected, true], [added, true]]) {
    assert.equal(needsJudge(withBlocker, debate), disagrees);
    assert.equal(canSkipFinal(withBlocker, debate, { local: true, candidate: { judge: true } }), !disagrees);
    assert.equal(canSkipFinal(withBlocker, debate, { local: true, candidate: { judge: false } }), true);
  }

  // Any dispute or D* finding -> never skips.
  assert.equal(canSkipFinal(advisory, { ...confirmAll, verdicts: [{ id: 'F1', verdict: 'downgrade', reason: 'minor' }, confirmAll.verdicts[1]] }, { local: true }), false);
  assert.equal(canSkipFinal(advisory, { ...confirmAll, verdicts: [{ id: 'F1', verdict: 'refute', reason: 'guarded' }, confirmAll.verdicts[1]] }, { local: true }), false);
  assert.equal(canSkipFinal(advisory, { ...confirmAll, new_findings: [{ id: 'D1' }] }, { local: true }), false);

  // Synthesis produces valid final.v1, joins cleanly in code.mjs, and aggregates in history-report.
  const { doc } = synthesizeFinal(head, advisory, confirmAll);
  assert.equal(doc.schema, 'debate-review.final.v1');
  assert.equal(doc.findings.length, 2);
  assert.equal(doc.findings[0].status, 'agreed');
  assert.equal(doc.findings[0].debate_note, 'Confirmed on app.js:1');

  const inline = renderInline(doc.findings[0]);
  assert.match(inline, /Confirmed on app\.js:1/);
  const body = renderBody({ who: { main: { implementer: 'codex' }, debate: { implementer: 'claude' } }, finalDoc: doc, posted: doc.findings, unanchored: [] });
  assert.match(body, /agreed=2 contested=0 p0=0 p1=0 p2=2/);

  const backendRun = {
    schema: 'debate-review.run.v1',
    local: true,
    startedAt: '2026-12-14T00:00:00Z',
    finishedAt: '2026-12-14T00:01:00Z',
    stages: {
      main: { seconds: 10, who: { lane: 'review-main', implementer: 'codex' }, doc: advisory },
      debate: { seconds: 12, who: { lane: 'review-debate', implementer: 'claude' }, doc: confirmAll },
      final: { shortCircuited: true, seconds: 0, doc },
    },
    posted: { body, comments: [], withdrawn: [] },
  };
  const joined = joinBackendFindings(backendRun, 1);
  assert.equal(joined.error, undefined);
  assert.equal(joined.findings.length, 2);
  assert.equal(joined.findings[0].status, 'agreed');

  const tmp = makeTmp('debate-sc-hist-');
  try {
    const runFile = path.join(tmp, 'cache', 'local', 'repo', 'main', 'aaaaaaaaaaaa', 'run.json');
    fs.mkdirSync(path.dirname(runFile), { recursive: true });
    fs.writeFileSync(runFile, JSON.stringify(backendRun));
    const report = aggregateHistory(readHistory({ home: path.join(tmp, 'home'), reviewCache: path.join(tmp, 'cache'), archives: [] }));
    assert.equal(report.standalone.records, 1);
    assert.equal(report.standalone.finalDispositions.agreed, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('without a judge, a lowered severity applies and every disagreement stays visible to the agent', () => {
  const head = 'c'.repeat(40);
  const finding = id => ({ id, axis: 'correctness', severity: 'blocking', confidence: 0.9, file: 'app.js', line_start: 1, line_end: 1, claim: `claim ${id}`, evidence: 'app.js:1', recommendation: 'fix' });
  const main = { schema: 'debate-review.findings.v1', head, verdict: 'needs-attention', summary: 'Six.', findings: [...['F1', 'F2', 'F3', 'F4', 'F5'].map(finding), { ...finding('F6'), severity: 'non-blocking' }] };
  const debate = {
    schema: 'debate-review.debate.v1', head, new_findings: [finding('D1')],
    verdicts: [
      { id: 'F1', verdict: 'confirm', reason: 'traced' },
      { id: 'F2', verdict: 'refute', reason: 'guarded at app.js:9' },
      { id: 'F3', verdict: 'downgrade', severity: 'non-blocking', reason: 'rare' },
      { id: 'F4', verdict: 'downgrade', reason: 'confidence only' },
      { id: 'F5', verdict: 'downgrade', severity: 'non-blocking' },
      { id: 'F6', verdict: 'downgrade', severity: 'non-blocking', reason: 'never blocking' },
    ],
  };
  validateDebate(debate, main);
  const { doc } = synthesizeFinal(head, main, debate);
  assert.deepEqual(doc.findings.map(f => [f.id, f.status, f.severity]), [
    ['F1', 'agreed', 'blocking'], ['F2', 'contested', 'blocking'], ['F3', 'agreed', 'non-blocking'], ['F4', 'agreed', 'blocking'],
    ['F5', 'agreed', 'non-blocking'], ['F6', 'agreed', 'non-blocking'], ['D1', 'agreed', 'blocking'],
  ]);
  assert.deepEqual(doc.findings.map(f => f.debate_note), [
    'traced', 'guarded at app.js:9', 'Lowered from blocking by the second reviewer: rare', 'confidence only', 'Lowered from blocking by the second reviewer',
    'never blocking', 'Raised by the second reviewer; the first reviewer did not check it.',
  ]);
  assert.throws(() => validateDebate({ ...debate, verdicts: debate.verdicts.map(v => (v.id === 'F3' ? { ...v, severity: 'minor' } : v)) }, main), /severity must be blocking\|non-blocking/);
});

test('review --local skips stage 3 for local advisory unanimous confirm, but runs stage 3 for blocking or suggestion findings', () => {
  const dir = makeTmp('debate-sc-e2e-');
  const repo = path.join(dir, 'repo');
  const fakeSkills = path.join(dir, 'skills');
  const home = path.join(dir, 'home');
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q']);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 1;\n');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
    const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 2;\n');
    execFileSync('git', ['-C', repo, 'add', '-A']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'change']);
    const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const binDir = path.join(dir, 'bin');
    const xdgDir = path.join(dir, 'xdg');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(xdgDir, { recursive: true });
    for (const tool of ['git', 'sh', 'env']) {
      const r = spawnSync('which', [tool], { encoding: 'utf8' });
      if (r.status === 0) fs.symlinkSync(r.stdout.trim(), path.join(binDir, tool));
    }
    fs.symlinkSync(process.execPath, path.join(binDir, 'node'));

    fs.writeFileSync(path.join(binDir, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
const outFile = args[args.indexOf('-o') + 1];
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
fs.appendFileSync(process.env.CALL_LOG, stage + '\\n');
const payloads = JSON.parse(fs.readFileSync(process.env.PAYLOADS_FILE, 'utf8'));
fs.writeFileSync(outFile, '\`\`\`json\\n' + JSON.stringify(payloads[stage]) + '\\n\`\`\`\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-' + stage }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }));
`, { mode: 0o755 });

    fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
fs.appendFileSync(process.env.CALL_LOG, stage + '\\n');
const payloads = JSON.parse(fs.readFileSync(process.env.PAYLOADS_FILE, 'utf8'));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-' + stage, result: '\`\`\`json\\n' + JSON.stringify(payloads[stage]) + '\\n\`\`\`' }));
`, { mode: 0o755 });

    const runCase = (name, payloads) => {
      const callLog = path.join(dir, `calls-${name}.txt`);
      const payFile = path.join(dir, `pay-${name}.json`);
      const outDir = path.join(dir, `out-${name}`);
      fs.writeFileSync(payFile, JSON.stringify(payloads));
      const res = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--main', 'codex', '--debate', 'claude', '--out-dir', outDir], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin`, DEBATE_HOME: home, XDG_CONFIG_HOME: xdgDir, CALL_LOG: callLog, PAYLOADS_FILE: payFile, DEBATE_CODEX_ISOLATE: '0' },
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      return {
        calls: fs.readFileSync(callLog, 'utf8').trim().split('\n'),
        outDir,
        runLog: JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8')),
      };
    };

    const fAdvisory = { id: 'F1', axis: 'correctness', severity: 'non-blocking', confidence: 0.9, file: 'app.js', line_start: 1, line_end: 1, claim: 'Changed constant', evidence: 'app.js:1', recommendation: 'Check callers' };

    // 1. Local non-blocking unanimous confirm without suggestion -> skips stage 3
    const c1 = runCase('advisory', {
      main: { schema: 'debate-review.findings.v1', head, verdict: 'needs-attention', summary: 'One note', findings: [fAdvisory] },
      debate: { schema: 'debate-review.debate.v1', head, verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'Agreed' }], new_findings: [] },
    });
    assert.deepEqual(c1.calls, ['main', 'debate']);
    assert.equal(fs.existsSync(path.join(c1.outDir, 'final')), false);
    assert.equal(c1.runLog.stages.final.shortCircuited, true);
    assert.equal(c1.runLog.stages.final.seconds, 0);

    // 2. Blocking finding -> stage 3 still runs
    const fBlocking = { ...fAdvisory, severity: 'blocking' };
    const c2 = runCase('blocking', {
      main: { schema: 'debate-review.findings.v1', head, verdict: 'needs-attention', summary: 'Blocker', findings: [fBlocking] },
      debate: { schema: 'debate-review.debate.v1', head, verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'Agreed' }], new_findings: [] },
      final: { schema: 'debate-review.final.v1', head, summary: 'Blocker', findings: [{ ...fBlocking, status: 'agreed', debate_note: 'Confirmed' }] },
    });
    assert.deepEqual(c2.calls, ['main', 'debate', 'final']);
    assert.equal(c2.runLog.stages.final.shortCircuited, undefined);

    // 3. Non-blocking finding carrying a suggestion patch -> stage 3 still runs
    const fSugg = { ...fAdvisory, suggestion: 'export const value = 1;' };
    const c3 = runCase('suggestion', {
      main: { schema: 'debate-review.findings.v1', head, verdict: 'needs-attention', summary: 'Suggestion', findings: [fSugg] },
      debate: { schema: 'debate-review.debate.v1', head, verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'Agreed' }], new_findings: [] },
      final: { schema: 'debate-review.final.v1', head, summary: 'Suggestion', findings: [{ ...fAdvisory, status: 'agreed', debate_note: 'Confirmed' }] },
    });
    assert.deepEqual(c3.calls, ['main', 'debate', 'final']);
    assert.equal(c3.runLog.stages.final.shortCircuited, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('code wait --compact emits single-line JSON, compacts agents, and deduplicates identical finalClaim/finalAdvice while keeping distinct details', () => {
  const dir = makeTmp('debate-code-compact-');
  const home = path.join(dir, 'home');
  const runId = '55555555-5555-4555-8555-555555555555';
  try {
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

    const fullRes = spawnSync(process.execPath, [CLI, 'code', 'wait', '--run', runId, '--max-wait', '180s'], {
      encoding: 'utf8', env: { ...process.env, DEBATE_HOME: home },
    });
    assert.equal(fullRes.status, 0, fullRes.stderr);
    const fullDoc = JSON.parse(fullRes.stdout);
    assert.ok(fullRes.stdout.includes('\n  '), 'full wait output stays pretty-printed');
    assert.equal(fullDoc.findings[0].finalClaim, 'Identical claim text');
    assert.deepEqual(fullDoc.findings[0].finalAdvice, { file: 'app.js', line_start: 10, line_end: 12, recommendation: 'Identical rec text' });
    assert.equal(fullDoc.agents[0].sessionId, 'thr_123');

    const compactRes = spawnSync(process.execPath, [CLI, 'code', 'wait', '--run', runId, '--max-wait', '180s', '--compact'], {
      encoding: 'utf8', env: { ...process.env, DEBATE_HOME: home },
    });
    assert.equal(compactRes.status, 0, compactRes.stderr);
    const compactDoc = JSON.parse(compactRes.stdout);
    assert.equal(compactRes.stdout.trim(), JSON.stringify(compactDoc), 'compact output is single-line JSON');
    assert.ok(compactRes.stdout.length < fullRes.stdout.length);

    // Identical finalClaim & finalAdvice omitted; distinct ones kept
    assert.equal('finalClaim' in compactDoc.findings[0], false);
    assert.equal('finalAdvice' in compactDoc.findings[0], false);
    assert.equal(compactDoc.findings[0].claim, 'Identical claim text');
    assert.equal(compactDoc.findings[0].debateVerdict, 'confirm');
    assert.equal(compactDoc.findings[0].debateReason, 'Confirmed on app.js:10');
    assert.equal(compactDoc.findings[0].debateNote, 'Both agree.');

    assert.equal(compactDoc.findings[1].finalClaim, 'Updated final claim');
    assert.deepEqual(compactDoc.findings[1].finalAdvice, { file: 'README.md', line_start: 6, line_end: 7, recommendation: 'Updated final rec' });

    // Compact agents omit verbose session/dials/usage/null failureDetails, keep identity & diagnostics
    assert.deepEqual(compactDoc.agents[0], {
      stage: 'main', lane: 'review-main', implementer: 'codex', model: 'gpt-6.2-astra',
      status: 'completed', seconds: 25, coverage: 'sandbox',
    });
    assert.deepEqual(compactDoc.agents[1], {
      stage: 'debate', lane: 'review-debate', implementer: 'claude', model: 'claude-fable-5-2',
      servedModel: 'claude-fable-5-2-20261101', status: 'completed', seconds: 17, coverage: 'complete',
      sameModelAsOrchestrator: true,
    });
    // Top-level totals remain intact
    assert.deepEqual(compactDoc.usage, fullDoc.usage);
    assert.equal(compactDoc.cost, fullDoc.cost);

    // --compact rejected on non-wait code subcommands
    const bad = spawnSync(process.execPath, [CLI, 'code', 'finish', '--run', runId, '--compact'], {
      encoding: 'utf8', env: { ...process.env, DEBATE_HOME: home },
    });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr + bad.stdout, /--compact requires code wait/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plan finish --compact omits finishedBody when writtenTo wrote to disk, but keeps it for stdin-only finish', () => {
  const dir = makeTmp('debate-plan-finish-compact-');
  const home = path.join(dir, 'home');
  const planFile = path.join(dir, 'plan.md');
  const longPlan = `# Implementation Plan\n\n${'Detailed section body.\n'.repeat(300)}`;
  const runFileId = '66666666-6666-4666-8666-666666666666';
  const runStdinId = '77777777-7777-4777-8777-777777777777';
  const makeRun = (runId, origin, sourcePath) => ({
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
  try {
    fs.writeFileSync(planFile, longPlan);
    createRun(home, makeRun(runFileId, 'file', planFile));
    createRun(home, makeRun(runStdinId, 'stdin', null));

    // File-backed finish with --compact omits finishedBody from stdout while writing full body to disk
    const fileRes = spawnSync(process.execPath, [CLI, 'plan', 'finish', '--run', runFileId, '--plan', planFile, '--compact'], {
      encoding: 'utf8', env: { ...process.env, DEBATE_HOME: home },
    });
    assert.equal(fileRes.status, 0, fileRes.stderr);
    const fileDoc = JSON.parse(fileRes.stdout);
    assert.equal(fileRes.stdout.trim(), JSON.stringify(fileDoc));
    assert.equal(fileDoc.writtenTo, planFile);
    assert.equal('finishedBody' in fileDoc, false);
    assert.ok(typeof fileDoc.reviewSection === 'string' && fileDoc.reviewSection.includes('debate-plan:begin'));
    assert.ok(fs.readFileSync(planFile, 'utf8').includes('Detailed section body.'));
    assert.ok(fs.readFileSync(planFile, 'utf8').includes('debate-plan:begin'));

    // Stdin-only finish with --compact keeps finishedBody because writtenTo is null
    const stdinRes = spawnSync(process.execPath, [CLI, 'plan', 'finish', '--run', runStdinId, '--plan', '-', '--compact'], {
      encoding: 'utf8', input: longPlan, env: { ...process.env, DEBATE_HOME: home },
    });
    assert.equal(stdinRes.status, 0, stdinRes.stderr);
    const stdinDoc = JSON.parse(stdinRes.stdout);
    assert.equal(stdinDoc.writtenTo, null);
    assert.ok(typeof stdinDoc.finishedBody === 'string' && stdinDoc.finishedBody.includes('Detailed section body.'));

    // --compact still rejected on plan verdict
    const bad = spawnSync(process.execPath, [CLI, 'plan', 'verdict', '--run', runFileId, '--compact'], {
      encoding: 'utf8', env: { ...process.env, DEBATE_HOME: home },
    });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr + bad.stdout, /--compact requires plan wait or plan finish/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codeDoc and reviewDoc attach earlyStopHint only when awaiting_verdict, under round limit, with zero blockers (and rating >= 8 for plans)', () => {
  const baseCodeRun = (overrides = {}) => ({
    runId: '88888888-8888-4888-8888-888888888888', kind: 'code', seat: 'claude',
    status: 'awaiting_verdict', stopReason: null, outcome: null, retryUsed: false, warnings: [], preflight: null,
    code: { baseSha: 'a'.repeat(40), branch: 'main', candidateCommit: 'b'.repeat(40), candidateTree: 'c'.repeat(40), adopted: false, commitsInRange: 1, phase: 'candidate', secretScan: null, nothingToReview: false },
    rounds: [{
      round: 1, warnings: [], verdict: null,
      attempts: [{ attempt: 1, status: 'completed', dir: 'round-1/attempt-1', agents: [], seconds: 10, warnings: [] }],
      review: { summary: 'Notes', findings: [{ id: 'R1:F1', severity: 'non-blocking', status: 'agreed', claim: 'minor' }] },
    }],
    ...overrides,
  });

  // Qualifying code doc (R1, awaiting_verdict, zero blockers) -> earlyStopHint present with exact agreement conditions
  const cOk = codeDoc(baseCodeRun());
  assert.ok(typeof cOk.earlyStopHint === 'string');
  assert.match(cOk.earlyStopHint, /no_further_review/);
  assert.match(cOk.earlyStopHint, /agent instruction/i);
  assert.match(cOk.earlyStopHint, /only touches docs stops by itself/i);
  assert.match(cOk.earlyStopHint, /missed findings declaring a change/i);

  // Code doc with a blocking finding -> no hint
  const cBlocked = codeDoc(baseCodeRun({
    rounds: [{
      round: 1, warnings: [], verdict: null,
      attempts: [{ attempt: 1, status: 'completed', dir: 'round-1/attempt-1', agents: [], seconds: 10, warnings: [] }],
      review: { summary: 'Bug', findings: [{ id: 'R1:F1', severity: 'blocking', status: 'agreed', claim: 'crash' }] },
    }],
  }));
  assert.equal('earlyStopHint' in cBlocked, false);

  // Code doc at round 3 (MAX_ROUNDS) -> no hint
  const cR3 = codeDoc(baseCodeRun({
    rounds: [
      { round: 1, warnings: [], attempts: [], review: null, verdict: {} },
      { round: 2, warnings: [], attempts: [], review: null, verdict: {} },
      { round: 3, warnings: [], verdict: null, attempts: [{ attempt: 1, status: 'completed', dir: 'round-3/attempt-1', agents: [], seconds: 10, warnings: [] }], review: { summary: 'Clean', findings: [] } },
    ],
  }));
  assert.equal('earlyStopHint' in cR3, false);

  // Code doc when not awaiting_verdict (e.g. running or stopped) -> no hint
  assert.equal('earlyStopHint' in codeDoc(baseCodeRun({ status: 'stopped' })), false);
  assert.equal('earlyStopHint' in codeDoc(baseCodeRun({ status: 'running' })), false);

  const basePlanRun = (overrides = {}) => ({
    runId: '99999999-9999-4999-8999-999999999999', kind: 'plan', seat: 'claude',
    status: 'awaiting_verdict', stopReason: null, retryUsed: false, warnings: [], preflight: null,
    rounds: [{
      round: 1, verdict: null,
      attempts: [{ attempt: 1, status: 'completed', dir: 'round-1/attempt-1', reviewer: { implementer: 'codex' }, reviewers: [{ implementer: 'codex' }], agents: [], seconds: 20, warnings: [] }],
      review: { rating: 8, summary: 'Solid', findings: [{ id: 'F1', severity: 'non-blocking', claim: 'clarify' }], assumptions: [], contests: [], reviews: [] },
    }],
    ...overrides,
  });

  // Qualifying plan doc (R1, awaiting_verdict, rating >= 8, zero blockers) -> earlyStopHint present
  const pOk = reviewDoc(basePlanRun());
  assert.ok(typeof pOk.earlyStopHint === 'string');
  assert.match(pOk.earlyStopHint, /no_further_review/);
  assert.match(pOk.earlyStopHint, /non-blocking findings or resolved assumptions/i);

  // Rating < 8 -> no hint
  const pLow = reviewDoc(basePlanRun({
    rounds: [{ ...basePlanRun().rounds[0], review: { ...basePlanRun().rounds[0].review, rating: 7 } }],
  }));
  assert.equal('earlyStopHint' in pLow, false);

  // Blocking finding -> no hint
  const pBlocked = reviewDoc(basePlanRun({
    rounds: [{ ...basePlanRun().rounds[0], review: { ...basePlanRun().rounds[0].review, findings: [{ id: 'F1', severity: 'blocking', claim: 'gap' }] } }],
  }));
  assert.equal('earlyStopHint' in pBlocked, false);

  // Pending judge without report -> no hint; completed judge with report -> hint present
  const pJudgePending = reviewDoc(basePlanRun({
    rounds: [{ ...basePlanRun().rounds[0], judge: { payload: { disputes: [] }, report: null, attempts: [{ attempt: 1, status: 'running', dir: 'round-1/judge-1' }] } }],
  }));
  assert.equal('earlyStopHint' in pJudgePending, false);
  const pJudgeDone = reviewDoc(basePlanRun({
    rounds: [{ ...basePlanRun().rounds[0], judge: { payload: { disputes: [] }, report: { recommendations: [] }, attempts: [{ attempt: 1, status: 'completed', dir: 'round-1/judge-1' }] } }],
  }));
  assert.ok(typeof pJudgeDone.earlyStopHint === 'string');

  // Round 3 -> no hint
  const pR3 = reviewDoc(basePlanRun({
    rounds: [
      { round: 1, attempts: [], review: null, verdict: {} },
      { round: 2, attempts: [], review: null, verdict: {} },
      { ...basePlanRun().rounds[0], round: 3 },
    ],
  }));
  assert.equal('earlyStopHint' in pR3, false);

  // Not awaiting_verdict -> no hint
  assert.equal('earlyStopHint' in reviewDoc(basePlanRun({ status: 'stopped' })), false);
});

test('polling wait docs and hints use 180s with --compact while keeping Claude 1s background flow unchanged', () => {
  const skillMd = fs.readFileSync(path.resolve('skills/cross-agent-review/SKILL.md'), 'utf8');
  const codeMd = fs.readFileSync(path.resolve('skills/cross-agent-review/references/code.md'), 'utf8');
  const planMd = fs.readFileSync(path.resolve('skills/cross-agent-review/references/plan.md'), 'utf8');
  assert.match(skillMd, /wait --run "<run>" --max-wait 1s/);
  assert.match(skillMd, /wait --run "<run>" --max-wait 180s/);
  assert.match(codeMd, /code wait --run "<run>" --max-wait 1s --compact/);
  assert.match(codeMd, /code wait --run "<run>" --max-wait 180s --compact/);
  assert.match(planMd, /wait --run "<run>" --max-wait 1s --compact/);
  assert.match(planMd, /wait --run "<run>" --max-wait 180s --compact/);
  assert.match(planMd, /plan finish --run "<run>" --plan "<plan-file>" --compact/);
});
