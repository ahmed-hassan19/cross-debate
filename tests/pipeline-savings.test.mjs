import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { canSkipFinal, synthesizeUnanimousFinal } from '../skills/cross-debate/scripts/review.mjs';
import { renderInline, renderBody } from '../skills/cross-debate/scripts/lib/render.mjs';
import { joinBackendFindings } from '../skills/cross-debate/scripts/code.mjs';
import { renderHistory } from '../skills/cross-debate/scripts/plan.mjs';
import { readHistory, aggregateHistory } from '../scripts/history-report.mjs';

const CLI = path.resolve('skills/cross-debate/scripts/debate.mjs');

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

  // Any suggested patch -> never skips.
  const withSuggestion = { ...advisory, findings: [{ ...advisory.findings[0], suggestion: 'export const x = 2;' }, advisory.findings[1]] };
  assert.equal(canSkipFinal(withSuggestion, confirmAll, { local: true }), false);

  // Any dispute or D* finding -> never skips.
  assert.equal(canSkipFinal(advisory, { ...confirmAll, verdicts: [{ id: 'F1', verdict: 'downgrade', reason: 'minor' }, confirmAll.verdicts[1]] }, { local: true }), false);
  assert.equal(canSkipFinal(advisory, { ...confirmAll, verdicts: [{ id: 'F1', verdict: 'refute', reason: 'guarded' }, confirmAll.verdicts[1]] }, { local: true }), false);
  assert.equal(canSkipFinal(advisory, { ...confirmAll, new_findings: [{ id: 'D1' }] }, { local: true }), false);

  // Synthesis produces valid final.v1, joins cleanly in code.mjs, and aggregates in history-report.
  const { doc } = synthesizeUnanimousFinal(head, advisory, confirmAll);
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

    const relaySrc = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
if (process.argv.includes('--help')) { console.log('--read-only'); process.exit(0); }
const outDir = process.argv[process.argv.indexOf('--out-dir') + 1];
const stage = path.basename(outDir);
fs.appendFileSync(process.env.CALL_LOG, stage + '\\n');
const payloads = JSON.parse(fs.readFileSync(process.env.PAYLOADS_FILE, 'utf8'));
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({
  status: 'completed', readOnlyViolation: false, finalMessage: '\`\`\`json\\n' + JSON.stringify(payloads[stage]) + '\\n\`\`\`',
}));
`;
    for (const impl of ['codex', 'claude']) {
      const p = path.join(fakeSkills, `${impl}-delegate`, 'scripts', 'relay.mjs');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, relaySrc, { mode: 0o755 });
    }
    const cfgScript = path.join(fakeSkills, 'delegate-setup', 'scripts', 'config.mjs');
    fs.mkdirSync(path.dirname(cfgScript), { recursive: true });
    fs.writeFileSync(cfgScript, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ lanes: {} }));\n', { mode: 0o755 });

    const runCase = (name, payloads) => {
      const callLog = path.join(dir, `calls-${name}.txt`);
      const payFile = path.join(dir, `pay-${name}.json`);
      const outDir = path.join(dir, `out-${name}`);
      fs.writeFileSync(payFile, JSON.stringify(payloads));
      const res = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--main', 'codex', '--debate', 'claude', '--out-dir', outDir], {
        encoding: 'utf8',
        env: { ...process.env, DEBATE_HOME: home, DELEGATE_SKILLS_DIR: fakeSkills, CALL_LOG: callLog, PAYLOADS_FILE: payFile },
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
