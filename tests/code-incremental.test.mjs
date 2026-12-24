import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import * as common from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { validateFindings, validateDebate, validateFinal } from '../skills/cross-agent-review/scripts/lib/validate.mjs';
import {
  canSkipFinal,
  synthesizeFinal,
  shouldFallbackToFullReview,
} from '../skills/cross-agent-review/scripts/review.mjs';
import * as code from '../skills/cross-agent-review/scripts/code.mjs';
import { applyReviewerPairs } from '../skills/cross-agent-review/scripts/setup.mjs';
import { readHistory, aggregateHistory } from '../scripts/history-report.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');

function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'app.py'), 'def avg(items):\n    return sum(items) / len(items)\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'initial\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'chore: base');
  return git(dir, 'rev-parse', 'HEAD');
}

function makeFakeSkills(dir) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const tool of ['git', 'sh', 'env']) {
    const r = spawnSync('which', [tool], { encoding: 'utf8' });
    if (r.status === 0) fs.symlinkSync(r.stdout.trim(), path.join(binDir, tool));
  }
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));

  fs.writeFileSync(path.join(binDir, 'codex'), `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
const outFile = args[args.indexOf('-o') + 1];
const outDir = path.dirname(outFile);
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
fs.writeFileSync(path.join(outDir, 'captured-brief.md'), brief);
const inputDir = path.join(process.cwd(), '.debate-review');
fs.writeFileSync(path.join(outDir, 'input-meta.json'), JSON.stringify({
  hasDiff: fs.existsSync(path.join(inputDir, 'diff.patch')),
  hasDelta: fs.existsSync(path.join(inputDir, 'round-delta.patch')),
  hasPrior: fs.existsSync(path.join(inputDir, 'prior-rounds.json')),
  prior: fs.existsSync(path.join(inputDir, 'prior-rounds.json')) ? JSON.parse(fs.readFileSync(path.join(inputDir, 'prior-rounds.json'), 'utf8')) : null,
  delta: fs.existsSync(path.join(inputDir, 'round-delta.patch')) ? fs.readFileSync(path.join(inputDir, 'round-delta.patch'), 'utf8') : null,
}));
const queue = JSON.parse(fs.readFileSync(process.env.PAYLOADS_FILE, 'utf8'));
fs.writeFileSync(outFile, '\`\`\`json\\n' + JSON.stringify(queue[stage]) + '\\n\`\`\`\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-' + stage }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }));
`, { mode: 0o755 });

  fs.writeFileSync(path.join(binDir, 'opencode'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.17.13'); process.exit(0); }
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
const queue = JSON.parse(fs.readFileSync(process.env.PAYLOADS_FILE, 'utf8'));
console.log(JSON.stringify({ type: 'text', sessionID: 'ses-' + stage, part: { id: 'p1', type: 'text', text: '\`\`\`json\\n' + JSON.stringify(queue[stage]) + '\\n\`\`\`' } }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses-' + stage, part: { tokens: { input: 50, output: 10 }, cost: 0.01 } }));
`, { mode: 0o755 });

  const xdg = path.join(dir, 'xdg');
  fs.mkdirSync(path.join(xdg, 'cross-agent-review'), { recursive: true });
  fs.writeFileSync(path.join(xdg, 'cross-agent-review', 'config.json'), JSON.stringify({
    version: 'cross-agent-review.config.v1',
    lead: { cli: 'codex', model: 'm-main' },
    challenger: { cli: 'opencode', model: 'p/m-debate' },
    options: { codeReviewJudge: true },
  }));
  return { binDir, xdg };
}

test('readSettings validates incrementalCodeReview boolean, applyReviewerPairs preserves it, and incrementalCodeReviewEnabled honors env override', async () => {
  const home = makeTmp('debate-inc-settings-');
  const xdg = path.join(home, 'xdg');
  const cfgFile = path.join(xdg, 'cross-agent-review', 'config.json');
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const writeCfg = (doc) => { fs.mkdirSync(path.dirname(cfgFile), { recursive: true }); fs.writeFileSync(cfgFile, JSON.stringify(doc)); };
  try {
    process.env.XDG_CONFIG_HOME = xdg;
    assert.equal(common.incrementalCodeReviewEnabled(home, {}), false);

    writeCfg({ version: 'cross-agent-review.config.v1', options: { incrementalCodeReview: true } });
    assert.equal(common.readSettings().incrementalCodeReview, true);
    assert.equal(common.incrementalCodeReviewEnabled(home, {}), true);
    assert.equal(common.incrementalCodeReviewEnabled(home, { DEBATE_INCREMENTAL_CODE_REVIEW: '0' }), false);
    assert.equal(common.incrementalCodeReviewEnabled(home, { DEBATE_INCREMENTAL_CODE_REVIEW: 'false' }), false);

    writeCfg({ version: 'cross-agent-review.config.v1', options: { incrementalCodeReview: false } });
    assert.equal(common.incrementalCodeReviewEnabled(home, {}), false);
    assert.equal(common.incrementalCodeReviewEnabled(home, { DEBATE_INCREMENTAL_CODE_REVIEW: '1' }), true);
    assert.equal(common.incrementalCodeReviewEnabled(home, { DEBATE_INCREMENTAL_CODE_REVIEW: 'true' }), true);
    assert.throws(() => common.incrementalCodeReviewEnabled(home, { DEBATE_INCREMENTAL_CODE_REVIEW: 'maybe' }), /DEBATE_INCREMENTAL_CODE_REVIEW/);

    writeCfg({ version: 'cross-agent-review.config.v1', options: { incrementalCodeReview: 'yes' } });
    assert.throws(() => common.readSettings(), /options\.incrementalCodeReview must be a boolean/);

    const updated = applyReviewerPairs(
      { version: 'cross-agent-review.config.v1', options: { incrementalCodeReview: true } },
      { planPair: [{ cli: 'claude' }, { cli: 'codex' }], codePair: [{ cli: 'claude' }, { cli: 'codex' }], custom: true },
    );
    assert.equal(updated.options.incrementalCodeReview, true);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('validateFindings, validateDebate, and validateFinal enforce exact prior_blockers dispositions when carried blockers exist', () => {
  const head = 'a'.repeat(40);
  const mainDoc = (pb) => ({ schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Checked.', findings: [], ...(pb !== undefined ? { prior_blockers: pb } : {}) });
  const debateDoc = (pb) => ({ schema: 'debate-review.debate.v1', head, verdicts: [], new_findings: [], ...(pb !== undefined ? { prior_blockers: pb } : {}) });
  const finalDoc = (pb) => ({ schema: 'debate-review.final.v1', head, summary: 'Checked.', findings: [], ...(pb !== undefined ? { prior_blockers: pb } : {}) });

  // No carried blockers: prior_blockers optional, unknown ID rejected.
  assert.doesNotThrow(() => validateFindings(mainDoc(undefined)));
  assert.throws(() => validateFindings(mainDoc([{ id: 'R1:F1', status: 'fixed', evidence: 'app.py:2' }])), /unknown prior blocker R1:F1/);

  // With carried blockers: every ID required once with valid status and non-empty evidence.
  const carried = ['R1:F1', 'R1:D1'];
  const validPb = [
    { id: 'R1:F1', status: 'fixed', evidence: 'app.py:2 checks empty list' },
    { id: 'R1:D1', status: 'not_applicable', evidence: 'caller removed in handler.py:10' },
  ];
  const m = validateFindings(mainDoc(validPb), 'main', { priorBlockerIds: carried });
  const d = validateDebate(debateDoc(validPb), m, 'debate', { priorBlockerIds: carried });
  assert.doesNotThrow(() => validateFinal(finalDoc(validPb), m, d, 'final', { priorBlockerIds: carried }));

  // Missing prior_blockers or missing ID fails closed.
  assert.throws(() => validateFindings(mainDoc(undefined), 'main', { priorBlockerIds: carried }), /prior_blockers/);
  assert.throws(() => validateFindings(mainDoc([validPb[0]]), 'main', { priorBlockerIds: carried }), /missing.*R1:D1|R1:D1.*disposition/i);

  // Duplicate ID, unknown ID, bad status, or empty evidence fails closed.
  assert.throws(() => validateDebate(debateDoc([validPb[0], validPb[0]]), m, 'debate', { priorBlockerIds: carried }), /duplicate/i);
  assert.throws(() => validateDebate(debateDoc([...validPb, { id: 'R1:F9', status: 'fixed', evidence: 'x' }]), m, 'debate', { priorBlockerIds: carried }), /unknown prior blocker R1:F9/i);
  assert.throws(() => validateFinal(finalDoc([{ id: 'R1:F1', status: 'resolved', evidence: 'x' }, validPb[1]]), m, d, 'final', { priorBlockerIds: carried }), /still_present\|fixed\|not_applicable/);
  assert.throws(() => validateFinal(finalDoc([{ id: 'R1:F1', status: 'fixed', evidence: '  ' }, validPb[1]]), m, d, 'final', { priorBlockerIds: carried }), /evidence/);
});

test('canSkipFinal refuses shortcut when any carried blocker is still_present or disputed, and synthesizeFinal preserves agreed dispositions', () => {
  const head = 'b'.repeat(40);
  const baseMain = (pb) => ({ schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Checked.', findings: [], prior_blockers: pb });
  const baseDebate = (pb) => ({ schema: 'debate-review.debate.v1', head, verdicts: [], new_findings: [], prior_blockers: pb });

  // Unanimous fixed -> can skip, and synthesized final carries prior_blockers cleanly.
  const mFixed = baseMain([{ id: 'R1:F1', status: 'fixed', evidence: 'app.py:2 guards empty list' }]);
  const dFixed = baseDebate([{ id: 'R1:F1', status: 'fixed', evidence: 'confirmed at app.py:2' }]);
  assert.equal(canSkipFinal(mFixed, dFixed, { local: true }), true);
  const synth = synthesizeFinal(head, mFixed, dFixed, { priorBlockerIds: ['R1:F1'] });
  assert.equal(synth.doc.prior_blockers.length, 1);
  assert.equal(synth.doc.prior_blockers[0].id, 'R1:F1');
  assert.equal(synth.doc.prior_blockers[0].status, 'fixed');

  // Disagreement (Lead fixed vs Challenger still_present) -> must NOT skip final!
  const dStill = baseDebate([{ id: 'R1:F1', status: 'still_present', evidence: 'app.py:2 still divides by zero' }]);
  assert.equal(canSkipFinal(mFixed, dStill, { local: true }), false);

  // Disagreement (Lead fixed vs Challenger not_applicable) -> must NOT skip final!
  const dNa = baseDebate([{ id: 'R1:F1', status: 'not_applicable', evidence: 'code deleted' }]);
  assert.equal(canSkipFinal(mFixed, dNa, { local: true }), false);

  // Both report still_present -> must NOT skip final!
  const mStill = baseMain([{ id: 'R1:F1', status: 'still_present', evidence: 'app.py:2 still broken' }]);
  assert.equal(canSkipFinal(mStill, dStill, { local: true }), false);

  // A candidate review asks the judge only about a real disagreement, and without one the blocker stays open.
  const candidate = { judge: true, singleReviewer: null };
  assert.equal(canSkipFinal(mStill, dStill, { local: true, candidate }), true);
  for (const [main, debate] of [[mFixed, dStill], [mStill, dFixed]]) {
    assert.equal(canSkipFinal(main, debate, { local: true, candidate }), false);
    assert.equal(canSkipFinal(main, debate, { local: true, candidate: { ...candidate, judge: false } }), true);
    const [prior] = synthesizeFinal(head, main, debate, { priorBlockerIds: ['R1:F1'] }).doc.prior_blockers;
    assert.equal(prior.status, 'still_present');
    assert.match(prior.evidence, /still/);
  }
});

test('shouldFallbackToFullReview applies conservative byte, multi-file ratio, contract-path, and signature heuristics', () => {
  const bigCumulative = 'x'.repeat(10_000);
  const smallDelta = 'diff --git a/src/util.js b/src/util.js\n@@ -10,1 +10,1 @@\n-  const n = 1;\n+  const n = 2;\n';

  // Small single-file non-contract edit -> incremental allowed (file ratio skipped for < 3 cumulative files).
  assert.deepEqual(
    shouldFallbackToFullReview({ cumulativeDiff: bigCumulative, cumulativeFiles: ['src/util.js'], deltaDiff: smallDelta, deltaFiles: ['src/util.js'] }),
    { fallback: false, reason: null },
  );

  // Empty delta -> fallback.
  assert.equal(
    shouldFallbackToFullReview({ cumulativeDiff: bigCumulative, cumulativeFiles: ['src/util.js'], deltaDiff: '  ', deltaFiles: [] }).fallback,
    true,
  );

  // > 40% cumulative bytes -> fallback.
  assert.equal(
    shouldFallbackToFullReview({ cumulativeDiff: bigCumulative, cumulativeFiles: ['a.js', 'b.js', 'c.js'], deltaDiff: 'y'.repeat(4500), deltaFiles: ['a.js'] }).reason,
    'delta_bytes_exceeds_threshold',
  );

  // > 50% files on multi-file cumulative diff (>= 3 files) -> fallback.
  assert.equal(
    shouldFallbackToFullReview({ cumulativeDiff: bigCumulative, cumulativeFiles: ['a.js', 'b.js', 'c.js'], deltaDiff: smallDelta, deltaFiles: ['a.js', 'b.js'] }).reason,
    'delta_files_exceeds_threshold',
  );

  // Shared contract/schema/migration path -> fallback.
  for (const contractPath of ['db/migrations/001.sql', 'src/schemas/user.json', 'api/types.d.ts', 'proto/order.proto']) {
    assert.equal(
      shouldFallbackToFullReview({ cumulativeDiff: bigCumulative, cumulativeFiles: ['a.js', 'b.js', contractPath], deltaDiff: smallDelta, deltaFiles: [contractPath] }).reason,
      'shared_contract_path',
      contractPath,
    );
  }

  // Exported signature change -> fallback.
  const sigDelta = 'diff --git a/src/util.js b/src/util.js\n@@ -1,1 +1,1 @@\n-export function compute(a) {\n+export function compute(a, b) {\n';
  assert.equal(
    shouldFallbackToFullReview({ cumulativeDiff: bigCumulative, cumulativeFiles: ['src/util.js'], deltaDiff: sigDelta, deltaFiles: ['src/util.js'] }).reason,
    'exported_signature_change',
  );
});

test('cross-round blocker carry-forward blocks finish after unrelated amendment with empty Round 2 report, refuses early stop, and passes only after verified resolution', () => {
  const dir = makeTmp('debate-carry-forward-');
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  const { binDir, xdg } = makeFakeSkills(dir);
  const payFile = path.join(dir, 'payloads.json');
  const env = (extra = {}) => ({
    ...process.env,
    PATH: `${binDir}:/usr/bin:/bin`,
    DEBATE_HOME: home,
    XDG_CONFIG_HOME: xdg,
    DEBATE_CODEX_ISOLATE: '0',
    PAYLOADS_FILE: payFile,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    ...extra,
  });
  const cli = (args, extraEnv = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: env(extraEnv) });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : null };
  };

  try {
    initRepo(repo);
    const { runId } = cli(['code', 'begin', '--seat', 'codex', '--session', 'sess-cf', '--cwd', repo]).json;
    fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items)  # changed\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: avg candidate');
    let head = git(repo, 'rev-parse', 'HEAD');

    const blocker = {
      id: 'F1', axis: 'correctness', severity: 'blocking', confidence: 0.95,
      file: 'app.py', line_start: 2, line_end: 2,
      claim: 'Empty list divides by zero.', evidence: 'len(items) can be 0', recommendation: 'Return 0 when empty.',
    };
    fs.writeFileSync(payFile, JSON.stringify({
      main: { schema: 'debate-review.findings.v1', head, verdict: 'needs-attention', summary: 'Division by zero.', findings: [blocker] },
      debate: { schema: 'debate-review.debate.v1', head, verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'Confirmed.' }], new_findings: [] },
      final: { schema: 'debate-review.final.v1', head, summary: 'Fix division by zero.', findings: [{ ...blocker, status: 'agreed', debate_note: 'Confirmed.' }] },
    }));

    const r1 = cli(['code', 'review', '--run', runId]);
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r1.json.findings.length, 1);

    // Orchestrator confirms R1:F1 with fixed: false, makes unrelated amendment so round 1 continues to round 2.
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'unrelated edit\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--amend', '--no-edit');
    const v1File = path.join(dir, 'v1.json');
    fs.writeFileSync(v1File, JSON.stringify({
      review_rating: 8, no_further_review: false,
      verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'Real bug, not fixed yet.', evidence: 'app.py:2', fixed: false }],
      contest_rulings: [], assumptions: [], missed: [], checks: [],
    }));
    const v1 = cli(['code', 'verdict', '--run', runId, '--round', '1', '--verdicts', v1File]);
    assert.equal(v1.status, 0, v1.stderr);
    assert.equal(v1.json.next, 'continue');

    // Simulate Round 2 where backend returns zero findings and NO prior_blockers resolution (direct ingest to test code.mjs defense-in-depth).
    head = git(repo, 'rev-parse', 'HEAD');
    const pre2 = code.codePreflight(home, common.loadRun(home, runId), { skipLanes: true });
    assert.equal(pre2.ok, true);
    code.startCodeRound(home, runId, pre2);
    const started2 = code.startCodeAttempt(home, runId, {});
    const bDir2 = path.join(common.runDir(home, runId), started2.rounds[1].attempts[0].dir, 'backend');
    fs.writeFileSync(path.join(bDir2, 'run.json'), JSON.stringify({
      schema: 'debate-review.run.v1', local: true,
      base: { name: 'main', sha: started2.code.baseSha }, snapshotCommit: head,
      who: { main: { implementer: 'codex', lane: 'review-main' }, debate: { implementer: 'opencode', lane: 'review-debate' } },
      stages: {
        main: { seconds: 5, doc: { schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Clean.', findings: [] } },
        debate: { seconds: 5, doc: { schema: 'debate-review.debate.v1', head, verdicts: [], new_findings: [] } },
      },
      startedAt: '2026-12-15T00:00:00Z', finishedAt: '2026-12-15T00:00:10Z',
    }));
    const ingested2 = code.ingestCodeReview(home, runId, 2, 1, bDir2, { exitCode: 0, seconds: 10 });
    // Early-stop hint MUST NOT appear while R1:F1 is still unresolved!
    const doc2 = code.codeDoc(ingested2);
    assert.equal('earlyStopHint' in doc2, false);
    assert.deepEqual(doc2.carriedBlockers, ['R1:F1']);

    // Even if orchestrator tries an amendment + no_further_review, agreementReason must refuse early stop while R1:F1 is unresolved.
    const v2File = path.join(dir, 'v2.json');
    fs.writeFileSync(v2File, JSON.stringify({
      review_rating: 8, no_further_review: false,
      verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [],
    }));
    const v2 = cli(['code', 'verdict', '--run', runId, '--round', '2', '--verdicts', v2File]);
    assert.equal(v2.status, 0, v2.stderr);
    assert.equal(v2.json.stopReason, 'no_changes');
    const fin2 = cli(['code', 'finish', '--run', runId]);
    assert.equal(fin2.status, 0, fin2.stderr);
    assert.equal(fin2.json.outcome, 'blocked', 'finish must block while prior blocker R1:F1 has no verified resolution');
    assert.deepEqual(fin2.json.unresolvedFindings, ['R1:F1']);

    // Now Round 3 actually fixes app.py, runs incremental review, and reviewers unanimously agree R1:F1 is fixed -> finish PASSES!
    fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items) if items else 0\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--amend', '--no-edit');
    head = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(payFile, JSON.stringify({
      main: {
        schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Fixed.', findings: [],
        prior_blockers: [{ id: 'R1:F1', status: 'fixed', evidence: 'app.py:2 guards empty list' }],
      },
      debate: {
        schema: 'debate-review.debate.v1', head, verdicts: [], new_findings: [],
        prior_blockers: [{ id: 'R1:F1', status: 'fixed', evidence: 'confirmed guard at app.py:2' }],
      },
    }));
    const r3 = cli(['code', 'review', '--run', runId], { DEBATE_INCREMENTAL_CODE_REVIEW: '1' });
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(r3.json.priorBlockers.length, 1);
    assert.equal(r3.json.priorBlockers[0].status, 'fixed');

    // Verify incremental artifacts were written alongside diff.patch and prior-rounds.json carried R1:F1.
    const r3Meta = JSON.parse(fs.readFileSync(path.join(r3.json.artifacts.attemptDir, 'backend', 'main', 'input-meta.json'), 'utf8'));
    assert.equal(r3Meta.hasDiff, true);
    assert.equal(r3Meta.hasPrior, true);
    assert.deepEqual(r3Meta.prior.carriedBlockers.map(b => b.id), ['R1:F1']);

    const v3File = path.join(dir, 'v3.json');
    fs.writeFileSync(v3File, JSON.stringify({
      review_rating: 9, no_further_review: false,
      verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [],
    }));
    const v3 = cli(['code', 'verdict', '--run', runId, '--round', '3', '--verdicts', v3File]);
    assert.equal(v3.status, 0, v3.stderr);
    const fin3 = cli(['code', 'finish', '--run', runId]);
    assert.equal(fin3.status, 0, fin3.stderr);
    assert.equal(fin3.json.outcome, 'passed');
    assert.deepEqual(fin3.json.unresolvedFindings, []);

    // history-report.mjs stays backward compatible with incremental + prior_blockers runs.
    const hist = aggregateHistory(readHistory({ home, reviewCache: path.join(dir, 'no-cache'), archives: [] }));
    assert.equal(hist.workflows.code.runs, 1);
    assert.equal(hist.workflows.code.outcomes.passed, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('incremental Round 2 writes round-delta.patch on small non-contract edit, falls back on contract file while keeping prior-rounds.json, and adjudicates carried-blocker disagreement in final', () => {
  const dir = makeTmp('debate-inc-e2e-');
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  const { binDir, xdg } = makeFakeSkills(dir);
  const payFile = path.join(dir, 'payloads.json');
  const env = (extra = {}) => ({
    ...process.env,
    PATH: `${binDir}:/usr/bin:/bin`,
    DEBATE_HOME: home,
    XDG_CONFIG_HOME: xdg,
    DEBATE_CODEX_ISOLATE: '0',
    PAYLOADS_FILE: payFile,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    ...extra,
  });
  const cli = (args, extraEnv = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: env(extraEnv) });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : null };
  };

  try {
    initRepo(repo);
    // Create a large multi-file candidate so a small Round 2 edit stays well below the 40% byte cap.
    const { runId } = cli(['code', 'begin', '--seat', 'codex', '--session', 'sess-inc', '--cwd', repo]).json;
    fs.mkdirSync(path.join(repo, 'src', 'schemas'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), '// a\n'.repeat(200) + 'const a = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.js'), '// b\n'.repeat(200) + 'const b = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'c.js'), '// c\n'.repeat(200) + 'const c = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'schemas', 'order.json'), '{"type":"object"}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: big candidate');
    let head = git(repo, 'rev-parse', 'HEAD');

    const blocker = {
      id: 'F1', axis: 'correctness', severity: 'blocking', confidence: 0.9,
      file: 'src/schemas/order.json', line_start: 1, line_end: 1,
      claim: 'Schema missing required field.', evidence: 'order.json:1', recommendation: 'Add required.',
    };
    fs.writeFileSync(payFile, JSON.stringify({
      main: { schema: 'debate-review.findings.v1', head, verdict: 'needs-attention', summary: 'Schema bug.', findings: [blocker] },
      debate: { schema: 'debate-review.debate.v1', head, verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'Confirmed.' }], new_findings: [] },
      final: { schema: 'debate-review.final.v1', head, summary: 'Schema bug.', findings: [{ ...blocker, status: 'agreed', debate_note: 'Confirmed.' }] },
    }));
    assert.equal(cli(['code', 'review', '--run', runId], { DEBATE_INCREMENTAL_CODE_REVIEW: '1' }).status, 0);

    // Confirm R1:F1 with fixed: false, amend small non-contract src/a.js -> Round 2 enters incremental mode!
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), '// a\n'.repeat(200) + 'const a = 2;\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--amend', '--no-edit');
    const v1File = path.join(dir, 'v1.json');
    fs.writeFileSync(v1File, JSON.stringify({
      review_rating: 8, no_further_review: false,
      verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'Will fix schema next.', evidence: 'order.json:1', fixed: false }],
      contest_rulings: [], assumptions: [], missed: [], checks: [],
    }));
    assert.equal(cli(['code', 'verdict', '--run', runId, '--round', '1', '--verdicts', v1File]).status, 0);

    // Round 2: Lead says fixed, Challenger says still_present -> final MUST run and keep it still_present!
    head = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(payFile, JSON.stringify({
      main: {
        schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Looks fixed.', findings: [],
        prior_blockers: [{ id: 'R1:F1', status: 'fixed', evidence: 'mistakenly thought fixed' }],
      },
      debate: {
        schema: 'debate-review.debate.v1', head, verdicts: [], new_findings: [],
        prior_blockers: [{ id: 'R1:F1', status: 'still_present', evidence: 'order.json still lacks required' }],
      },
      final: {
        schema: 'debate-review.final.v1', head, summary: 'Schema bug still present.', findings: [],
        prior_blockers: [{ id: 'R1:F1', status: 'still_present', evidence: 'order.json:1 still lacks required' }],
      },
    }));
    const r2 = cli(['code', 'review', '--run', runId], { DEBATE_INCREMENTAL_CODE_REVIEW: '1' });
    assert.equal(r2.status, 0, r2.stderr);
    const bRun2 = JSON.parse(fs.readFileSync(path.join(r2.json.artifacts.attemptDir, 'backend', 'run.json'), 'utf8'));
    assert.equal(bRun2.incremental.active, true, 'small non-contract edit should activate incremental mode');
    assert.equal(bRun2.stages.final.shortCircuited, undefined, 'disagreement on carried blocker must run final stage');
    const r2Meta = JSON.parse(fs.readFileSync(path.join(r2.json.artifacts.attemptDir, 'backend', 'main', 'input-meta.json'), 'utf8'));
    assert.equal(r2Meta.hasDelta, true);
    assert.ok(r2Meta.delta.includes('+const a = 2;'));
    assert.equal('earlyStopHint' in r2.json, false);

    // Record Round 2 verdict (unchanged tree), finish -> blocked!
    const v2File = path.join(dir, 'v2.json');
    fs.writeFileSync(v2File, JSON.stringify({
      review_rating: 8, no_further_review: false,
      verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [],
    }));
    assert.equal(cli(['code', 'verdict', '--run', runId, '--round', '2', '--verdicts', v2File]).status, 0);
    const fin2 = cli(['code', 'finish', '--run', runId]);
    assert.equal(fin2.json.outcome, 'blocked');
    assert.deepEqual(fin2.json.unresolvedFindings, ['R1:F1']);

    // Round 3: Fix contract file src/schemas/order.json -> trips fallback to full review, STILL receives prior-rounds.json, resolves R1:F1 -> passed!
    fs.writeFileSync(path.join(repo, 'src', 'schemas', 'order.json'), '{"type":"object","required":["id"]}\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--amend', '--no-edit');
    head = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(payFile, JSON.stringify({
      main: {
        schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Schema fixed.', findings: [],
        prior_blockers: [{ id: 'R1:F1', status: 'fixed', evidence: 'order.json:1 adds required' }],
      },
      debate: {
        schema: 'debate-review.debate.v1', head, verdicts: [], new_findings: [],
        prior_blockers: [{ id: 'R1:F1', status: 'fixed', evidence: 'confirmed required in order.json:1' }],
      },
    }));
    const r3 = cli(['code', 'review', '--run', runId], { DEBATE_INCREMENTAL_CODE_REVIEW: '1' });
    assert.equal(r3.status, 0, r3.stderr);
    const bRun3 = JSON.parse(fs.readFileSync(path.join(r3.json.artifacts.attemptDir, 'backend', 'run.json'), 'utf8'));
    assert.equal(bRun3.incremental.active, false);
    assert.equal(bRun3.incremental.fallbackReason, 'shared_contract_path');
    assert.equal(bRun3.stages.final.shortCircuited, true, 'unanimous fixed disposition with 0 findings can skip final');
    const r3Meta = JSON.parse(fs.readFileSync(path.join(r3.json.artifacts.attemptDir, 'backend', 'main', 'input-meta.json'), 'utf8'));
    assert.equal(r3Meta.hasDelta, false, 'fallback round uses full diff.patch as primary');
    assert.equal(r3Meta.hasPrior, true, 'fallback round still supplies prior-rounds.json');

    const v3File = path.join(dir, 'v3.json');
    fs.writeFileSync(v3File, JSON.stringify({
      review_rating: 9, no_further_review: false,
      verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [],
    }));
    assert.equal(cli(['code', 'verdict', '--run', runId, '--round', '3', '--verdicts', v3File]).status, 0);
    const fin3 = cli(['code', 'finish', '--run', runId]);
    assert.equal(fin3.json.outcome, 'passed');
    assert.deepEqual(fin3.json.unresolvedFindings, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review --local falls back cleanly on missing prev-tree and fails closed if round-delta.patch contains a secret', () => {
  const dir = makeTmp('debate-inc-edge-');
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  const { binDir, xdg } = makeFakeSkills(dir);
  const payFile = path.join(dir, 'payloads.json');
  const env = { ...process.env, PATH: `${binDir}:/usr/bin:/bin`, DEBATE_HOME: home, XDG_CONFIG_HOME: xdg, PAYLOADS_FILE: payFile, DEBATE_CODEX_ISOLATE: '0' };
  try {
    const baseSha = initRepo(repo);
    // Commit 1 adds a secret, then commit 2 removes it — cumulative diff has no secret,
    // while prevTree (commit 1) -> currTree (commit 2) delta contains the removed secret line!
    const secret = 'AKIA' + 'Z'.repeat(16);
    fs.writeFileSync(path.join(repo, 'notes.txt'), `token=${secret}\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: temp');
    const prevTreeWithSecret = git(repo, 'rev-parse', 'HEAD^{tree}');

    fs.writeFileSync(path.join(repo, 'notes.txt'), 'clean line\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--amend', '--no-edit');
    const head = git(repo, 'rev-parse', 'HEAD');

    fs.writeFileSync(payFile, JSON.stringify({
      main: { schema: 'debate-review.findings.v1', head, verdict: 'approve', summary: 'Clean.', findings: [] },
      debate: { schema: 'debate-review.debate.v1', head, verdicts: [], new_findings: [] },
    }));

    // 1. Unknown prevTree falls back cleanly to full review without failing.
    const outMissing = path.join(dir, 'out-missing');
    const resMissing = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--prev-tree', '9'.repeat(40), '--out-dir', outMissing], { encoding: 'utf8', env });
    assert.equal(resMissing.status, 0, resMissing.stderr);
    const runMissing = JSON.parse(fs.readFileSync(path.join(outMissing, 'run.json'), 'utf8'));
    assert.equal(runMissing.incremental.active, false);
    assert.equal(runMissing.incremental.fallbackReason, 'prev_tree_unavailable');

    // 2. Removed secret present in prevTree..currTree delta fails closed before launching any reviewer.
    const outSecret = path.join(dir, 'out-secret');
    const resSecret = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--prev-tree', prevTreeWithSecret, '--out-dir', outSecret], { encoding: 'utf8', env });
    assert.equal(resSecret.status, 1);
    assert.match(resSecret.stderr, /potential secret.*round delta/i);
    assert.equal(fs.existsSync(path.join(outSecret, 'main')), false, 'no reviewer may run when delta has a secret');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agreementReason refuses an early stop after a docs-only fix while a carried prior blocker remains unresolved', () => {
  const dir = makeTmp('debate-cf-agreed-');
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  const env = { ...process.env, DEBATE_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const cli = (args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: r.stdout.trim() ? JSON.parse(r.stdout) : null };
  };
  try {
    initRepo(repo);
    const { runId } = cli(['code', 'begin', '--seat', 'codex', '--session', 'sess-ag', '--cwd', repo]).json;
    fs.writeFileSync(path.join(repo, 'app.py'), 'def avg(items):\n    return sum(items) / len(items)  # bug\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'feat: bug');
    const pre1 = code.codePreflight(home, common.loadRun(home, runId), { skipLanes: true });
    code.startCodeRound(home, runId, pre1);
    const s1 = code.startCodeAttempt(home, runId, {});
    const b1 = path.join(common.runDir(home, runId), s1.rounds[0].attempts[0].dir, 'backend');
    const head1 = git(repo, 'rev-parse', 'HEAD');
    const blocker = { id: 'F1', axis: 'correctness', severity: 'blocking', file: 'app.py', line_start: 2, line_end: 2, claim: 'div0', evidence: 'app.py:2', recommendation: 'guard' };
    fs.writeFileSync(path.join(b1, 'run.json'), JSON.stringify({
      schema: 'debate-review.run.v1', local: true, base: { name: 'main', sha: s1.code.baseSha }, snapshotCommit: head1,
      who: { main: { implementer: 'codex', lane: 'review-main' }, debate: { implementer: 'opencode', lane: 'review-debate' } },
      stages: {
        main: { seconds: 1, doc: { schema: 'debate-review.findings.v1', head: head1, verdict: 'needs-attention', summary: 'bug', findings: [blocker] } },
        debate: { seconds: 1, doc: { schema: 'debate-review.debate.v1', head: head1, verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'ok' }], new_findings: [] } },
        final: { seconds: 1, doc: { schema: 'debate-review.final.v1', head: head1, summary: 'bug', findings: [{ ...blocker, status: 'agreed', debate_note: 'ok' }] } },
      },
      startedAt: '2026-12-15T00:00:00Z', finishedAt: '2026-12-15T00:00:03Z',
    }));
    code.ingestCodeReview(home, runId, 1, 1, b1, { exitCode: 0, seconds: 3 });

    fs.writeFileSync(path.join(repo, 'notes.txt'), 'side edit\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--amend', '--no-edit');
    code.applyCodeVerdict(home, runId, 1, {
      review_rating: 8, no_further_review: false,
      verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'unfixed', evidence: 'app.py:2', fixed: false }],
      contest_rulings: [], assumptions: [], missed: [], checks: [],
    });

    // Round 2 has 0 findings (no prior_blockers resolution), then orchestrator adds a CHANGELOG entry and sets no_further_review: true.
    const pre2 = code.codePreflight(home, common.loadRun(home, runId), { skipLanes: true });
    code.startCodeRound(home, runId, pre2);
    const s2 = code.startCodeAttempt(home, runId, {});
    const b2 = path.join(common.runDir(home, runId), s2.rounds[1].attempts[0].dir, 'backend');
    const head2 = git(repo, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(b2, 'run.json'), JSON.stringify({
      schema: 'debate-review.run.v1', local: true, base: { name: 'main', sha: s2.code.baseSha }, snapshotCommit: head2,
      who: { main: { implementer: 'codex', lane: 'review-main' }, debate: { implementer: 'opencode', lane: 'review-debate' } },
      stages: {
        main: { seconds: 1, doc: { schema: 'debate-review.findings.v1', head: head2, verdict: 'approve', summary: 'clean', findings: [] } },
        debate: { seconds: 1, doc: { schema: 'debate-review.debate.v1', head: head2, verdicts: [], new_findings: [] } },
      },
      startedAt: '2026-12-15T00:00:00Z', finishedAt: '2026-12-15T00:00:02Z',
    }));
    code.ingestCodeReview(home, runId, 2, 1, b2, { exitCode: 0, seconds: 2 });

    fs.writeFileSync(path.join(repo, 'CHANGELOG.md'), '- Documented average helper.\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '--amend', '--no-edit');
    const after2 = code.applyCodeVerdict(home, runId, 2, {
      review_rating: 8, no_further_review: true,
      verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [],
    });
    assert.equal(after2.rounds[1].agreed, false);
    assert.equal(after2.rounds[1].next, 'continue');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
