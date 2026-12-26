import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as common from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { validateFindings, validateDebate, validateFinal } from '../skills/cross-agent-review/scripts/lib/validate.mjs';
import { shouldFallbackToFullReview } from '../skills/cross-agent-review/scripts/review.mjs';
import * as code from '../skills/cross-agent-review/scripts/code.mjs';
import { readHistory, aggregateHistory } from '../scripts/history-report.mjs';
import { makeFakeBin, writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import { git, makeRepo, makeTmp } from './helpers/repo.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|OPENCODE_)/.test(name)) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });

const HEAD = '0'.repeat(40);
const mainDoc = (findings, prior) => ({ schema: 'debate-review.findings.v1', head: HEAD, verdict: findings.length ? 'needs-attention' : 'approve', summary: 'Checked.', findings, ...(prior && { prior_blockers: prior }) });
const debateDoc = (findings, prior) => ({ schema: 'debate-review.debate.v1', head: HEAD, verdicts: findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Confirmed.' })), new_findings: [], ...(prior && { prior_blockers: prior }) });
const finalDoc = (findings, prior) => ({ schema: 'debate-review.final.v1', head: HEAD, summary: 'Checked.', findings: findings.map(f => ({ ...f, status: 'agreed', debate_note: 'Confirmed.' })), ...(prior && { prior_blockers: prior }) });
const BLOCKER = {
  id: 'F1', axis: 'correctness', severity: 'blocking', confidence: 0.9, file: 'app.py', line_start: 2, line_end: 2,
  claim: 'Empty list divides by zero.', evidence: 'len(items) can be 0', recommendation: 'Return 0 when empty.',
};
const NOT_FIXED = [{ id: 'R1:F1', verdict: 'confirm', reason: 'Real, not fixed yet.', evidence: 'app.py:2', fixed: false }];
const disposed = status => [{ id: 'R1:F1', status, evidence: `line 2 is ${status}` }];
const verdictDoc = (extra) => ({ review_rating: 8, no_further_review: false, verdicts: [], contest_rulings: [], assumptions: [], missed: [], checks: [], ...extra });

/** Both stubs answer from payloads.json; codex also records which review inputs it found. */
const STUB = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), isCodex = path.basename(process.argv[1]) === 'codex';
if (args[0] === '--version') { console.log(isCodex ? 'codex-cli 0.99.0' : '1.17.13'); process.exit(0); }
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
const answer = '\`\`\`json\\n' + JSON.stringify(JSON.parse(fs.readFileSync(process.env.PAYLOADS_FILE, 'utf8'))[stage]) + '\\n\`\`\`';
const print = event => console.log(JSON.stringify(event));
if (isCodex) {
  const outFile = args[args.indexOf('-o') + 1];
  const input = name => { try { return fs.readFileSync(path.join('.debate-review', name), 'utf8'); } catch { return null; } };
  fs.writeFileSync(path.join(path.dirname(outFile), 'inputs.json'), JSON.stringify({ diff: input('diff.patch'), delta: input('round-delta.patch'), prior: JSON.parse(input('prior-rounds.json')) }));
  fs.writeFileSync(outFile, answer);
  print({ type: 'thread.started', thread_id: 'thr-' + stage });
  print({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } });
} else {
  print({ type: 'text', sessionID: 'ses-' + stage, part: { id: 'p1', type: 'text', text: answer } });
  print({ type: 'step_finish', sessionID: 'ses-' + stage, part: { tokens: { input: 50, output: 10 }, cost: 0.01 } });
}
`;

function setup(t) {
  const dir = makeTmp('debate-incremental-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...parts) => path.join(dir, ...parts);
  const repo = makeRepo(at('repo'), { 'app.py': 'def avg(items):\n    return sum(items) / len(items)\n', 'notes.txt': 'initial\n' });
  makeFakeBin(dir, { codex: STUB, opencode: STUB });
  writeCrossDebateConfig(at('xdg'), { lead: { cli: 'codex', model: 'm-main' }, challenger: { cli: 'opencode', model: 'p/m-debate' }, judge: { cli: 'codex', model: 'm-judge' } });
  const env = { ...process.env, PATH: `${at('bin')}:/usr/bin:/bin`, HOME: dir, DEBATE_HOME: at('home'), XDG_CONFIG_HOME: at('xdg'), DEBATE_CODEX_ISOLATE: '0', DEBATE_INCREMENTAL_CODE_REVIEW: '1', PAYLOADS_FILE: at('payloads.json') };
  const debate = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
  const cli = (...args) => { const r = debate('code', ...args); assert.equal(r.status, 0, r.stdout + r.stderr); return JSON.parse(r.stdout); };
  return {
    at, repo, home: at('home'), debate, cli,
    begin: () => cli('begin', '--seat', 'codex', '--session', 'sess', '--cwd', repo).runId,
    commit: (files, ...args) => {
      for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); fs.writeFileSync(path.join(repo, name), text); }
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', ...args);
    },
    /** Review the round and return the reply, the backend's record, and the inputs its first reviewer saw. */
    review: (runId) => {
      const doc = cli('review', '--run', runId);
      const backend = path.join(doc.artifacts.attemptDir, 'backend');
      return { doc, record: readJson(backend, 'run.json'), inputs: readJson(backend, 'main', 'inputs.json') };
    },
    answer: (main, debateAnswer, final) => fs.writeFileSync(at('payloads.json'), JSON.stringify({ main, debate: debateAnswer, final })),
    verdict: (runId, round, doc) => { fs.writeFileSync(at('verdict.json'), JSON.stringify(verdictDoc(doc))); return cli('verdict', '--run', runId, '--round', String(round), '--verdicts', at('verdict.json')); },
  };
}
const AMEND = ['--amend', '--no-edit'];
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));

test('validateFindings, validateDebate, and validateFinal enforce exact prior_blockers dispositions when carried blockers exist', () => {
  // No carried blockers: prior_blockers optional, unknown ID rejected.
  assert.doesNotThrow(() => validateFindings(mainDoc([])));
  assert.throws(() => validateFindings(mainDoc([], [{ id: 'R1:F1', status: 'fixed', evidence: 'app.py:2' }])), /unknown prior blocker R1:F1/);

  // With carried blockers: every ID required once with valid status and non-empty evidence.
  const carried = ['R1:F1', 'R1:D1'];
  const validPb = [
    { id: 'R1:F1', status: 'fixed', evidence: 'app.py:2 checks empty list' },
    { id: 'R1:D1', status: 'not_applicable', evidence: 'caller removed in handler.py:10' },
  ];
  const m = validateFindings(mainDoc([], validPb), 'main', { priorBlockerIds: carried });
  const d = validateDebate(debateDoc([], validPb), m, 'debate', { priorBlockerIds: carried });
  assert.doesNotThrow(() => validateFinal(finalDoc([], validPb), m, d, 'final', { priorBlockerIds: carried }));

  // Missing prior_blockers or missing ID fails closed.
  assert.throws(() => validateFindings(mainDoc([]), 'main', { priorBlockerIds: carried }), /prior_blockers/);
  assert.throws(() => validateFindings(mainDoc([], [validPb[0]]), 'main', { priorBlockerIds: carried }), /missing.*R1:D1|R1:D1.*disposition/i);

  // Duplicate ID, unknown ID, bad status, or empty evidence fails closed.
  assert.throws(() => validateDebate(debateDoc([], [validPb[0], validPb[0]]), m, 'debate', { priorBlockerIds: carried }), /duplicate/i);
  assert.throws(() => validateDebate(debateDoc([], [...validPb, { id: 'R1:F9', status: 'fixed', evidence: 'x' }]), m, 'debate', { priorBlockerIds: carried }), /unknown prior blocker R1:F9/i);
  assert.throws(() => validateFinal(finalDoc([], [{ id: 'R1:F1', status: 'resolved', evidence: 'x' }, validPb[1]]), m, d, 'final', { priorBlockerIds: carried }), /still_present\|fixed\|not_applicable/);
  assert.throws(() => validateFinal(finalDoc([], [{ id: 'R1:F1', status: 'fixed', evidence: '  ' }, validPb[1]]), m, d, 'final', { priorBlockerIds: carried }), /evidence/);
});

test('shouldFallbackToFullReview applies conservative byte, multi-file ratio, contract-path, and signature heuristics', () => {
  const smallDelta = 'diff --git a/src/util.js b/src/util.js\n@@ -10,1 +10,1 @@\n-  const n = 1;\n+  const n = 2;\n';
  const signatureDelta = 'diff --git a/src/util.js b/src/util.js\n@@ -1,1 +1,1 @@\n-export function compute(a) {\n+export function compute(a, b) {\n';
  const [one, three] = [['src/util.js'], ['a.js', 'b.js', 'c.js']];
  for (const [label, reason, cumulativeFiles, deltaDiff, deltaFiles] of [
    ['a small edit of the only file', null, one, smallDelta, one],
    ['over 40% of the bytes', 'delta_bytes_exceeds_threshold', three, 'y'.repeat(4500), ['a.js']],
    ['over half of three files', 'delta_files_exceeds_threshold', three, smallDelta, ['a.js', 'b.js']],
    ['an exported signature', 'exported_signature_change', one, signatureDelta, one],
    ...['db/migrations/001.sql', 'src/schemas/user.json', 'api/types.d.ts', 'proto/order.proto'].map(file => [file, 'shared_contract_path', ['a.js', 'b.js', file], smallDelta, [file]]),
  ]) assert.deepEqual(shouldFallbackToFullReview({ cumulativeDiff: 'x'.repeat(10_000), cumulativeFiles, deltaDiff, deltaFiles }), { fallback: reason !== null, reason }, label);
  assert.equal(shouldFallbackToFullReview({ cumulativeDiff: 'x'.repeat(10_000), cumulativeFiles: one, deltaDiff: '  ', deltaFiles: [] }).fallback, true, 'an empty delta');
});

/** A confirmed blocker that was not fixed, and a second round whose reviewers never mention it. The review backend itself would refuse such a round. */
function silentSecondRound(t) {
  const s = setup(t);
  const runId = s.begin();
  const ingest = (findings) => {
    code.startCodeRound(s.home, runId, code.codePreflight(s.home, common.loadRun(s.home, runId), { skipLanes: true }));
    const started = code.startCodeAttempt(s.home, runId, {});
    const { round, attempts } = started.rounds.at(-1);
    const dir = path.join(common.runDir(s.home, runId), attempts[0].dir, 'backend');
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
      schema: 'debate-review.run.v1', local: true, base: { name: 'main', sha: started.code.baseSha }, snapshotCommit: git(s.repo, 'rev-parse', 'HEAD'),
      who: { main: { implementer: 'codex', lane: 'review-main' }, debate: { implementer: 'opencode', lane: 'review-debate' } },
      stages: { main: { seconds: 1, doc: mainDoc(findings) }, debate: { seconds: 1, doc: debateDoc(findings) }, ...(findings.length ? { final: { seconds: 1, doc: finalDoc(findings) } } : {}) },
      startedAt: '2026-12-15T00:00:00Z', finishedAt: '2026-12-15T00:00:03Z',
    }));
    return code.codeDoc(code.ingestCodeReview(s.home, runId, round, 1, dir, { exitCode: 0, seconds: 3 }));
  };
  s.commit({ 'app.py': 'def avg(items):\n    return sum(items) / len(items)  # changed\n' }, '-m', 'feat: avg candidate');
  assert.deepEqual(ingest([BLOCKER]).findings.map(f => f.id), ['R1:F1']);
  s.commit({ 'notes.txt': 'unrelated edit\n' }, ...AMEND);
  assert.equal(s.verdict(runId, 1, { verdicts: NOT_FIXED }).next, 'continue');
  return { s, runId, second: ingest([]) };
}

test('a confirmed blocker that a later round never mentions stays open until a review calls it fixed', (t) => {
  const { s, runId, second } = silentSecondRound(t);
  assert.equal('earlyStopHint' in second, false);
  assert.deepEqual(second.carriedBlockers, ['R1:F1']);
  assert.equal(s.verdict(runId, 2).stopReason, 'no_changes');
  const blocked = s.cli('finish', '--run', runId);
  assert.deepEqual([blocked.outcome, blocked.unresolvedFindings], ['blocked', ['R1:F1']]);

  // Round 2 has no record of complete reviewers, so round 3 reviews the full diff, still with the open blocker.
  s.commit({ 'app.py': 'def avg(items):\n    return sum(items) / len(items) if items else 0\n' }, ...AMEND);
  s.answer(mainDoc([], disposed('fixed')), debateDoc([], disposed('fixed')));
  const { doc, record, inputs } = s.review(runId);
  assert.deepEqual([record.incremental.requested, inputs.delta], [false, null]);
  assert.deepEqual(inputs.prior.carriedBlockers.map(b => b.id), ['R1:F1']);
  assert.deepEqual(doc.priorBlockers.map(b => b.status), ['fixed']);
  s.verdict(runId, 3);
  const passed = s.cli('finish', '--run', runId);
  assert.deepEqual([passed.outcome, passed.unresolvedFindings], ['passed', []]);
});

test('a docs-only amendment does not end a review with an open carried blocker', (t) => {
  const { s, runId } = silentSecondRound(t);
  // A release note like this one ends the review when nothing is open.
  s.commit({ 'CHANGELOG.md': '- Fixed averages for empty lists.\n' }, ...AMEND);
  const { agreed, next } = code.applyCodeVerdict(s.home, runId, 2, verdictDoc()).rounds.at(-1);
  assert.deepEqual([agreed, next], [false, 'continue']);
});

test('round 2 of a small edit adds round-delta.patch, a contract change gets the full review again, and a carried blocker passes only once both reviewers call it fixed', (t) => {
  const s = setup(t);
  const runId = s.begin();
  // A large multi-file candidate, so that a small edit in round 2 stays well below the 40% byte cap.
  const source = (name, value = 1) => ({ [`src/${name}.js`]: `${`// ${name}\n`.repeat(200)}const ${name} = ${value};\n` });
  s.commit({ ...source('a'), ...source('b'), ...source('c'), 'src/schemas/order.json': '{"type":"object"}\n' }, '-m', 'feat: big candidate');
  const blocker = { ...BLOCKER, file: 'src/schemas/order.json', line_start: 1, line_end: 1, claim: 'Schema missing required field.', evidence: 'order.json:1', recommendation: 'Add required.' };

  s.answer(mainDoc([blocker]), debateDoc([blocker]));
  s.review(runId);
  s.commit(source('a', 2), ...AMEND);
  s.verdict(runId, 1, { verdicts: NOT_FIXED });

  // The reviewers disagree on the blocker: the final stage has to decide, and it stays open.
  s.answer(mainDoc([], disposed('fixed')), debateDoc([], disposed('still_present')), finalDoc([], disposed('still_present')));
  const second = s.review(runId);
  assert.equal(second.record.incremental.active, true);
  assert.equal(second.record.stages.final.shortCircuited, undefined);
  assert.ok(second.inputs.diff && second.inputs.delta.includes('+const a = 2;'));
  assert.equal('earlyStopHint' in second.doc, false);
  s.verdict(runId, 2);
  const blocked = s.cli('finish', '--run', runId);
  assert.deepEqual([blocked.outcome, blocked.unresolvedFindings], ['blocked', ['R1:F1']]);

  s.commit({ 'src/schemas/order.json': '{"type":"object","required":["id"]}\n' }, ...AMEND);
  s.answer(mainDoc([], disposed('fixed')), debateDoc([], disposed('fixed')));
  const third = s.review(runId);
  assert.deepEqual([third.record.incremental.active, third.record.incremental.fallbackReason], [false, 'shared_contract_path']);
  assert.equal(third.record.stages.final.shortCircuited, true);
  assert.equal(third.inputs.delta, null, 'the full diff is the primary input again');
  assert.deepEqual(third.inputs.prior.carriedBlockers.map(b => b.id), ['R1:F1']);
  assert.deepEqual(third.doc.priorBlockers.map(b => b.status), ['fixed']);
  s.verdict(runId, 3);
  const passed = s.cli('finish', '--run', runId);
  assert.deepEqual([passed.outcome, passed.unresolvedFindings], ['passed', []]);

  const { runs, outcomes } = aggregateHistory(readHistory({ home: s.home, reviewCache: s.at('no-cache'), archives: [] })).workflows.code;
  assert.deepEqual([runs, outcomes.passed], [1, 1], 'history-report counts the run once');
});

test('review --local falls back cleanly on missing prev-tree and fails closed if round-delta.patch contains a secret', (t) => {
  const s = setup(t);
  const base = git(s.repo, 'rev-parse', 'HEAD');
  // The earlier tree holds a secret that the amended commit no longer has: only the delta between them shows it.
  s.commit({ 'notes.txt': `token=${'AKIA' + 'Z'.repeat(16)}\n` }, '-m', 'feat: temp');
  const treeWithSecret = git(s.repo, 'rev-parse', 'HEAD^{tree}');
  s.commit({ 'notes.txt': 'clean line\n' }, ...AMEND);
  s.answer(mainDoc([]), debateDoc([]));
  const review = (prevTree, out) => s.debate('review', '--local', '--repo-dir', s.repo, '--base', base, '--prev-tree', prevTree, '--out-dir', out);

  const missing = review('9'.repeat(40), s.at('out-missing'));
  assert.equal(missing.status, 0, missing.stderr);
  const { incremental } = readJson(s.at('out-missing', 'run.json'));
  assert.deepEqual([incremental.active, incremental.fallbackReason], [false, 'prev_tree_unavailable']);

  const secret = review(treeWithSecret, s.at('out-secret'));
  assert.equal(secret.status, 1);
  assert.match(secret.stderr, /potential secret.*round delta/i);
  assert.equal(fs.existsSync(s.at('out-secret', 'main')), false, 'no reviewer may run when delta has a secret');
});
