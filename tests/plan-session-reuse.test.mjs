import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { extractJson, prepareCodexIsolation } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { parsePlanSections, buildPlanDiff } from '../skills/cross-agent-review/scripts/lib/plan-diff.mjs';
import { isSessionFallbackEligible, normalizeResumedClaudeCost, normalizeResumedCodexUsage, renderResumedHistory, resolveReusableSession } from '../skills/cross-agent-review/scripts/plan.mjs';
import { makeFakeBin, writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import { commitAll, makeRepo, makeTmp } from './helpers/repo.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|OPENCODE_)/.test(name)) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });

/**
 * Both stubs log every call. By default the primary finds one problem in round 1 and nothing else is found; rules.json
 * changes that for `<tool>:<role>:r<round>:<fresh|resume>` or for `<tool>:<role>`. The codex stub keeps its sessions in
 * CODEX_HOME like the real one, so it can resume only where that folder was kept.
 */
const stub = (tool, dir) => `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('${tool === 'codex' ? 'codex-cli 0.179.0' : '2.1.0 (Claude Code)'}'); process.exit(0); }
const after = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
const resumedSession = after('${tool === 'codex' ? 'resume' : '--resume'}');
const brief = fs.readFileSync(0, 'utf8');
const round = Number(brief.match(/Review round (\\d+)/)[1]);
const role = brief.match(/Review pass: ([^.\\n]+)/)[1];
const codexHome = process.env.CODEX_HOME;
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls.jsonl'))}, JSON.stringify({ tool: '${tool}', role, round, resumedSession, codexHome, brief }) + '\\n');
const rules = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'rules.json'))}, 'utf8'));
const rule = rules['${tool}:' + role + ':r' + round + (resumedSession ? ':resume' : ':fresh')] || rules['${tool}:' + role] || {};
const session = resumedSession || '${tool}-' + role;
const print = event => console.log(JSON.stringify(event));
const nextId = pattern => brief.match(pattern)[1];
const findings = rule.everyRound || (round === 1 && role === 'primary' && !rule.quiet) ? [{
  id: nextId(/New finding IDs start at (F\\d+)/), severity: 'blocking', axis: 'correctness', confidence: 0.9,
  where: 'Phase ' + round, claim: 'Problem of round ' + round, evidence: 'app.js:1', recommendation: 'Fix round ' + round,
}] : [];
const assumptions = rule.everyRound ? [{ id: nextId(/assumptions at (A\\d+)/), decision: 'Choice of round ' + round, recommended: 'Option A', options: ['Option A', 'Option B'] }] : [];
const answer = '\`\`\`json\\n' + JSON.stringify({ schema: 'debate-plan.review.v1', round, plan_rating: findings.length ? 6 : round === 1 ? 7 : 9, summary: 'Round ' + round, findings, assumptions, contests: [] }) + '\\n\`\`\`';
${tool === 'codex' ? `const rollout = path.join(codexHome, 'sessions', session + '.jsonl');
if (!resumedSession) { fs.mkdirSync(path.dirname(rollout), { recursive: true }); fs.writeFileSync(rollout, '{}'); }
if (rule.rateLimit) { print({ type: 'turn.failed', error: { message: 'You have hit your usage limit. Try again in 2 hours.' } }); process.exit(1); }
if (rule.lostSession || !fs.existsSync(rollout)) { process.stderr.write('Error: no rollout found for thread id ' + session + '\\n'); process.exit(1); }
fs.writeFileSync(after('-o'), answer);
print({ type: 'thread.started', thread_id: session });
// Like the real CLI, a resumed turn reports the totals of the whole session.
const resumedRounds = resumedSession ? round - 1 : 0;
print({ type: 'turn.completed', usage: { input_tokens: 400 + 120 * resumedRounds, cached_input_tokens: 90 * resumedRounds, output_tokens: 30 * (1 + resumedRounds) } });`
    : `if (rule.edit) fs.writeFileSync('app.js', 'export const x = 888;\\n');
if (rule.error) { print({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: session, result: rule.error }); process.exit(1); }
print({ type: 'system', subtype: 'init', session_id: session, permissionMode: 'plan' });
print({ type: 'result', subtype: 'success', is_error: false, session_id: session, result: answer, usage: { input_tokens: 350, output_tokens: 25 }, total_cost_usd: 0.01 });`}
`;

/** A repository, stub reviewers with a backup lane for the primary, and a plan with one more revision per round. */
function setup(t, { rules = {}, lanes = {}, homeInRepo = false } = {}) {
  const dir = makeTmp('debate-plan-session-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...parts) => path.join(dir, ...parts);
  const write = (name, text) => { fs.writeFileSync(at(name), text); return at(name); };
  const repo = makeRepo(at('repo'));
  const home = homeInRepo ? path.join(repo, '.debate-home') : at('home');
  if (homeInRepo) { fs.writeFileSync(path.join(repo, '.gitignore'), '.debate-home/\n'); commitAll(repo, 'chore: ignore state'); }
  makeFakeBin(dir, { codex: stub('codex', dir), claude: stub('claude', dir) });
  writeCrossDebateConfig(at('xdg'), {
    lanes: {
      'plan-main-claude': { cli: 'codex', model: 'stub-codex', effort: 'high' },
      'plan-debate-claude': { cli: 'claude', model: 'stub-claude', effort: 'high' },
      backup: { cli: 'claude', model: 'stub-backup', effort: 'high' },
      ...lanes,
    },
    fallbackLanes: { 'plan-main-claude': ['backup'] },
    options: { planSessionReuse: true },
  });
  write('rules.json', JSON.stringify(rules));
  const scope = `# Plan\n## Scope\n${'Keep the scope tight and stable across all rounds.\n'.repeat(8)}## Retries\n`;
  const plans = ['Retry forever.', 'Cap retries at 3.', 'Cap retries at 3 with backoff.'].map((text, i) => write(`plan-${i + 1}.md`, `${scope}${text}\n`));
  const env = { ...process.env, PATH: `${at('bin')}:/usr/bin:/bin`, DEBATE_HOME: home, XDG_CONFIG_HOME: at('xdg'), HOME: dir };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [CLI, 'plan', ...args], { encoding: 'utf8', env });
    assert.ok(r.stdout.startsWith('{'), r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  const run = ({ runId }) => JSON.parse(fs.readFileSync(path.join(home, 'runs', runId, 'run.json'), 'utf8'));
  const review = (doc, plan) => cli('review', '--run', doc.runId, '--plan', plan);
  /** Accept everything a round raised and record the plan that answers it. */
  const accept = (doc, plan) => {
    const verdicts = write('verdict.json', JSON.stringify({
      review_rating: 8, contest_rulings: [], missed: [],
      verdicts: doc.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Confirmed', evidence: 'app.js:1', change: 'Changed the plan' })),
      assumptions: doc.assumptions.map(a => ({ id: a.id, resolution: 'kept_default', answer: 'Option A', changed_plan: false })),
    }));
    assert.equal(cli('verdict', '--run', doc.runId, '--round', String(doc.round), '--verdicts', verdicts, '--plan', plan).runStatus, 'continue');
  };
  const start = (plan = plans[0]) => {
    const doc = cli('review', '--new', '--seat', 'claude', '--session', 'session', '--cwd', repo, '--plan', plan);
    assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
    return doc;
  };
  return {
    repo, plans, write, cli, review, accept, start,
    /** Go through round 1 and review the changed plan in round 2. */
    secondRound: ([first, second] = plans) => { const doc = start(first); accept(doc, second); return review(doc, second); },
    calls: (round, role) => fs.readFileSync(at('calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(c => c.round === round && (!role || c.role === role)),
    run,
    lastAttempt: doc => run(doc).rounds.at(-1).attempts.at(-1),
  };
}
const hasFullPlan = call => call.brief.includes('\nPLAN:\n');

test('each plan reviewer resumes its own session with only the changes and a map of the IDs it used before', (t) => {
  const s = setup(t, { rules: { 'codex:primary': { quiet: true }, 'claude:secondary-1': { everyRound: true } } });
  let doc = s.start();
  for (const round of [1, 2, 3]) {
    if (round > 1) { s.accept(doc, s.plans[round - 1]); doc = s.review(doc, s.plans[round - 1]); }
    assert.equal(doc.runStatus, 'awaiting_verdict');
    // The reviewer starts at F1 and A1 again in every round; the merged IDs stay unique.
    assert.deepEqual([doc.findings, doc.assumptions].map(list => list.map(x => x.id)), [[`S${round}`], [`B${round}`]]);
  }
  const [[primary1], [primary2], [primary3]] = [1, 2, 3].map(round => s.calls(round, 'primary'));
  const [[secondary2], [secondary3]] = [2, 3].map(round => s.calls(round, 'secondary-1'));
  assert.deepEqual([primary2, primary3, secondary2, secondary3].map(c => c.resumedSession), ['codex-primary', 'codex-primary', 'claude-secondary-1', 'claude-secondary-1']);
  assert.equal(primary2.codexHome, primary1.codexHome, 'the isolated CODEX_HOME is kept between rounds');
  assert.equal(hasFullPlan(primary2), false);
  for (const text of ['CHANGES SINCE ROUND 1:', '-Retry forever.', '+Cap retries at 3.']) assert.ok(primary2.brief.includes(text), text);

  const used = round => ({ round, role: 'secondary-1', findings: [{ sourceId: 'F1', mergedId: `S${round}` }], assumptions: [{ sourceId: 'A1', mergedId: `B${round}` }] });
  assert.ok(secondary3.brief.includes(JSON.stringify([used(1), used(2)])), secondary3.brief);
  assert.match(primary3.brief, /none: no prior findings or assumptions recorded for your role/);
  const history = renderResumedHistory(s.run(doc), 3);
  assert.deepEqual([JSON.parse(history).round, JSON.parse(history).findings.map(f => f.id)], [2, ['S2']], 'only the round before');
  assert.ok(secondary3.brief.includes(history));
  assert.deepEqual(s.lastAttempt(doc).promptSizes.map(p => [p.resumeMode, p.historyBytes]), Array(2).fill(['diff', Buffer.byteLength(history)]));

  // Each resumed Codex round counts only its own tokens; the session totals are kept to subtract from next time.
  const codex = s.run(doc).rounds.map(r => r.attempts[0].agents.find(a => a.stage === 'primary'));
  assert.deepEqual(codex.map(a => [a.usage.input, a.usage.cacheRead, a.usage.output]), [[400, 0, 30], [120, 90, 30], [120, 90, 30]]);
  assert.deepEqual(codex.map(a => a.cumulativeSessionUsage?.input), [undefined, 520, 640]);
});

test('after a failover in round 1, round 2 starts the first lane fresh and still resumes the other reviewer', (t) => {
  const s = setup(t, { rules: { 'codex:primary:r1:fresh': { rateLimit: true } } });
  assert.equal(s.secondRound().runStatus, 'awaiting_verdict');
  const [[primary], [secondary]] = ['primary', 'secondary-1'].map(role => s.calls(2, role));
  assert.deepEqual([primary.tool, primary.resumedSession, hasFullPlan(primary)], ['codex', null, true]);
  assert.equal(secondary.resumedSession, 'claude-secondary-1');
});

test('a backup reviewer resumes its own session in later rounds, and starts fresh when that session is gone', async (t) => {
  const limited = { 'codex:primary': { rateLimit: true }, 'claude:primary': { everyRound: true } };
  const seen = (s, round, tool) => s.calls(round, 'primary').filter(c => c.tool === tool).map(c => [c.resumedSession, hasFullPlan(c)]);
  const backup = attempt => attempt.agents.filter(a => a.lane === 'backup');

  await t.test('in every later round, with only the changes', (t) => {
    const s = setup(t, { rules: limited });
    let doc = s.secondRound();
    s.accept(doc, s.plans[2]);
    doc = s.review(doc, s.plans[2]);
    assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
    assert.deepEqual([1, 2, 3].map(round => seen(s, round, 'claude')), [[[null, true]], [['claude-primary', false]], [['claude-primary', false]]]);
    for (const [round, change] of [[2, '+Cap retries at 3.'], [3, '+Cap retries at 3 with backoff.']]) assert.ok(s.calls(round, 'primary').at(-1).brief.includes(change), change);
    const attempt = s.lastAttempt(doc);
    assert.deepEqual(backup(attempt).map(a => a.resumedSession), ['claude-primary']);
    assert.equal(attempt.promptSizes.find(p => p.lane === 'backup').resumeMode, 'diff');
  });
  await t.test('also Codex with the state inside the checkout, whose session folder is staged outside it', (t) => {
    const s = setup(t, {
      homeInRepo: true, rules: { 'claude:primary': { error: 'Rate limit exceeded. Resets in 1 hour.' } },
      lanes: { 'plan-main-claude': { cli: 'claude', model: 'stub-claude', effort: 'high' }, backup: { cli: 'codex', model: 'stub-codex', effort: 'high' } },
    });
    const doc = s.secondRound();
    assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
    assert.deepEqual(seen(s, 2, 'codex'), [['codex-primary', false]]);
    assert.deepEqual(backup(s.lastAttempt(doc)).map(a => a.usage.input), [120]);
  });
  await t.test('when its session is gone', (t) => {
    const s = setup(t, { rules: { ...limited, 'claude:primary:r2:resume': { error: 'No conversation found with session ID: claude-primary' } } });
    const doc = s.secondRound();
    assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
    assert.deepEqual(seen(s, 2, 'claude'), [['claude-primary', false], [null, true]]);
    assert.equal(s.lastAttempt(doc).sessionFallbacks.length, 1);
    assert.ok(fs.existsSync(path.join(doc.artifacts.attemptDir, 'relay-fallback-1-fresh', 'result.json')));
  });
});

test('when one resumed reviewer fails, the retry starts both fresh with the full plan', (t) => {
  const s = setup(t, { rules: { 'claude:secondary-1:r2:resume': { error: 'Upstream 503 service unavailable' } } });
  const failed = s.secondRound();
  assert.equal(failed.runStatus, 'review_failed');
  assert.equal(s.cli('review', '--run', failed.runId, '--retry').runStatus, 'awaiting_verdict');
  const calls = s.calls(2);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.slice(2).map(c => [c.resumedSession, hasFullPlan(c)]), [[null, true], [null, true]]);
});

test('a lost session is replaced once by a fresh one with the full plan, also with the state inside the checkout', (t) => {
  const s = setup(t, { homeInRepo: true, rules: { 'codex:primary:r2:resume': { lostSession: true } } });
  const doc = s.secondRound();
  assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
  assert.deepEqual(s.calls(2, 'primary').map(c => [c.resumedSession, hasFullPlan(c)]), [['codex-primary', false], [null, true]]);
  const attempt = s.lastAttempt(doc);
  assert.equal(attempt.sessionFallbacks.length, 1);
  assert.notEqual(attempt.coverage, 'violation', 'the staged fallback is not taken for an edit');
});

test('with the state inside the checkout, a Codex session is restored to the staging folder and its tokens are counted', (t) => {
  const s = setup(t, { homeInRepo: true });
  const doc = s.secondRound();
  assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
  const attempt = s.lastAttempt(doc);
  assert.equal(attempt.sessionFallbacks?.length || 0, 0);
  const primary = attempt.agents.find(a => a.stage === 'primary');
  assert.deepEqual([primary.resumedSession, primary.usage.input, primary.usage.output], ['codex-primary', 120, 30]);
});

test('a resumed reviewer that edits the checkout fails the review, even when it also reports a lost session', (t) => {
  const s = setup(t, { rules: { 'claude:secondary-1:r2:resume': { edit: true, error: 'No conversation found with session ID: claude-secondary-1' } } });
  const doc = s.secondRound();
  assert.equal(doc.runStatus, 'review_failed');
  assert.equal(doc.failureDetails.failureClass, 'read_only_violation');
  assert.equal(s.calls(2, 'secondary-1').length, 1, 'no fresh session');
});

test('a rate-limited resumed reviewer moves to its backup lane with the full plan', (t) => {
  const s = setup(t, { rules: { 'codex:primary:r2:resume': { rateLimit: true } } });
  assert.equal(s.secondRound().runStatus, 'awaiting_verdict');
  assert.deepEqual(s.calls(2, 'primary').map(c => [c.tool, c.resumedSession, hasFullPlan(c)]), [['codex', 'codex-primary', false], ['claude', null, true]]);
});

test('a broad rewrite keeps the sessions but sends the whole updated plan instead of a diff', (t) => {
  const s = setup(t);
  const plan = word => s.write(`${word}.md`, `# Plan\n## Steps\n${Array.from({ length: 24 }, (_, i) => `step ${i + 1}: ${word}\n`).join('')}`);
  const doc = s.secondRound([plan('original'), plan('rewritten')]);
  assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
  const calls = s.calls(2);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.ok(c.resumedSession, c.role);
    assert.ok(c.brief.includes('UPDATED PLAN FOR ROUND 2') && c.brief.includes('step 1: rewritten') && c.brief.includes('step 24: rewritten'), c.role);
  }
  assert.deepEqual(s.lastAttempt(doc).promptSizes.map(p => p.resumeMode), ['full_plan', 'full_plan']);
});

test('prepareCodexIsolation keeps a per-role CODEX_HOME between runs, refreshes its login, and refuses symlinked folders', (t) => {
  const dir = makeTmp('debate-codex-home-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (...parts) => path.join(dir, ...parts);
  for (const name of ['login', 'no-login', 'outside']) fs.mkdirSync(at(name));
  fs.writeFileSync(at('login', 'auth.json'), '{"token":"ok"}\n');
  fs.writeFileSync(at('login', 'AGENTS.md'), '# User global instructions\n');
  fs.symlinkSync(at('outside'), at('link'));
  const kept = at('run', 'primary');
  const isolate = (login, codexHomeDir = kept) => prepareCodexIsolation({ implementer: 'codex', codexHomeDir, env: { ...process.env, HOME: dir, CODEX_HOME: at(login) } });
  const has = (...parts) => fs.existsSync(path.join(kept, ...parts));

  const first = isolate('login');
  assert.equal(first.env.CODEX_HOME, kept);
  assert.notEqual(first.env.HOME, dir);
  assert.deepEqual([has('auth.json'), has('AGENTS.md')], [true, false]);
  fs.mkdirSync(path.join(kept, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(kept, 'sessions', 'thread-1.jsonl'), '{}');
  first.cleanup();
  assert.equal(fs.existsSync(first.env.HOME), false, 'the temporary HOME is removed');

  // The login of an earlier account must not survive a switch to a CODEX_HOME without one.
  for (const [login, isLinked] of [['no-login', false], ['login', true], ['missing', false]]) {
    const next = isolate(login);
    assert.deepEqual([has('auth.json'), has('sessions', 'thread-1.jsonl')], [isLinked, true], login);
    next.cleanup();
  }
  for (const unsafe of [at('link'), at('link', 'primary')]) assert.throws(() => isolate('login', unsafe), /unsafe codexHomeDir/);
});

test('resolveReusableSession enforces round > 1, attempt 1, completed non-superseded agent, and strict identity match', () => {
  const dials = { model: 'gpt-6.3-astra', effort: 'high' };
  const candidate = { implementer: 'codex', lane: 'plan-main-claude', model: dials.model, dials };
  const agent = { ...candidate, stage: 'primary', status: 'completed', requestedModel: dials.model, sessionId: 'thr-123' };
  const runWith = (...agents) => ({ rounds: [{ round: 1, attempts: [{ attempt: 1, status: 'completed', agents }] }, { round: 2, attempts: [] }] });
  const resolve = ({ run = runWith(agent), round = 2, attempt = 1, ...changed }) => resolveReusableSession(run, round, attempt, 'primary', { ...candidate, ...changed });

  assert.deepEqual(resolve({}), { eligible: true, reason: null, sessionId: 'thr-123' });
  for (const [label, changed] of [
    ['round 1', { round: 1 }],
    ['a retry', { attempt: 2 }],
    ['another CLI', { implementer: 'claude' }],
    ['another lane', { lane: 'other-lane' }],
    ['another model', { model: 'other-model', dials: { ...dials, model: 'other-model' } }],
    ['another effort', { dials: { ...dials, effort: 'medium' } }],
    ['a round that a backup answered', { run: runWith(
      { ...agent, status: 'failed', supersededByFailover: true, sessionId: 'thr-failed' },
      { ...agent, implementer: 'claude', lane: 'backup', model: 'claude-fable', requestedModel: 'claude-fable', dials: { model: 'claude-fable' }, sessionId: 'cl-fb' },
    ) }],
  ]) assert.equal(resolve(changed).eligible, false, label);
});

test('isSessionFallbackEligible only triggers on missing/expired/unsupported session errors', () => {
  const isEligible = ({ stderrTail = '', resumedSession = 'sess-123', ...result }) =>
    isSessionFallbackEligible({ resumedSession, stderrTail, resultAtExit: JSON.stringify({ status: 'failed', readOnlyViolation: false, ...result }) }, 'primary');
  for (const lost of [
    { error: 'Session sess-123 not found' },
    { error: 'relay exited 1', stderrTail: 'Error: No conversation found with session ID: sess-123' },
    { error: 'relay exited 1', stderrTail: 'Error: no rollout found for thread id 01a29002-c573-7823-9fd3-7e4c7617001c' },
    { error: 'unknown option --session' },
  ]) assert.equal(isEligible(lost), true, JSON.stringify(lost));
  for (const other of [
    { status: 'completed', finalMessage: 'not json' },
    { readOnlyViolation: true, error: 'Session not found' },
    { status: 'timeout', error: 'timed out' },
    { error: 'HTTP 429 rate limit exceeded' },
    { error: '500 Internal Server Error' },
    { error: 'Failed to resume session: HTTP 503' },
    { error: 'session request failed: service unavailable' },
    { error: 'Session initialization failed: invalid API key' },
    { error: 'Session initialization failed: unknown model gpt-99' },
    { error: 'Session initialization failed: missing configuration' },
    { signal: 'SIGKILL', error: 'Session not found' },
    { resumedSession: null, error: 'Session not found' },
  ]) assert.equal(isEligible(other), false, JSON.stringify(other));
});

test('plan-diff parses fence-aware sections, flags reorders, and truncates broad rewrites', () => {
  const fenced = [
    'Intro.',
    '# Overview',
    '```bash',
    '# comment inside fence',
    '```',
    '## Phase 1',
    '### Verify',
    'Check 1.',
    '## Phase 2',
    '### Verify',
    'Check 2.',
  ].join('\n');
  const secs = parsePlanSections(fenced);
  assert.deepEqual(secs.map(s => s.key), [
    '(preamble)',
    'Overview',
    'Overview > Phase 1',
    'Overview > Phase 1 > Verify',
    'Overview > Phase 2',
    'Overview > Phase 2 > Verify',
  ]);

  const same = buildPlanDiff(fenced, fenced, { prevRound: 1 });
  assert.equal(same.changed, false);

  const ordA = '# Plan\n## A\nAlpha.\n## B\nBeta.\n## C\nGamma.\n';
  const ordBAC = '# Plan\n## B\nBeta.\n## A\nAlpha.\n## C\nGamma.\n';
  const ordBCA = '# Plan\n## B\nBeta.\n## C\nGamma.\n## A\nAlpha.\n';
  const reordBAC = buildPlanDiff(ordA, ordBAC, { prevRound: 1 });
  const reordBCA = buildPlanDiff(ordA, ordBCA, { prevRound: 1 });
  assert.equal(reordBAC.changed, true);
  assert.equal(reordBCA.changed, true);
  assert.ok(reordBAC.reordered.length > 0);
  assert.notEqual(reordBAC.text, reordBCA.text, 'distinct section reorders must produce distinct diffs');
  assert.ok(reordBAC.text.includes('Current section order: 1. Plan | 2. Plan > B | 3. Plan > A | 4. Plan > C.'));
  assert.ok(reordBCA.text.includes('Current section order: 1. Plan | 2. Plan > B | 3. Plan > C | 4. Plan > A.'));

  const withInsert = '# Plan\n## A\nAlpha.\n## Middle\nInserted.\n## B\nBeta.\n## C\nGamma.\n';
  const inserted = buildPlanDiff(ordA, withInsert, { prevRound: 1 });
  assert.ok(inserted.text.includes('### [added] Plan > Middle (after: Plan > A)'));
  assert.ok(inserted.text.includes('Current section order: 1. Plan | 2. Plan > A | 3. Plan > Middle | 4. Plan > B | 5. Plan > C.'));

  // Trailing '#' without preceding whitespace (e.g. C -> C#) must remain part of the heading key, while ATX closing hashes with whitespace are stripped
  const langC = '# Plan\n## Target language: C\nUse standard toolchain.\n';
  const langCSharp = '# Plan\n## Target language: C#\nUse standard toolchain.\n';
  const langDiff = buildPlanDiff(langC, langCSharp, { prevRound: 1 });
  assert.equal(langDiff.changed, true, 'C -> C# heading edit must not be dropped');
  assert.deepEqual(langDiff.removed, ['Plan > Target language: C']);
  assert.deepEqual(langDiff.added, ['Plan > Target language: C#']);
  assert.deepEqual(parsePlanSections('## Title ##\nBody.\n').map(s => s.key), ['Title']);
  assert.deepEqual(parsePlanSections('## C# ##\nBody.\n').map(s => s.key), ['C#']);

  // First-line indentation change must be preserved and reported
  const indA = '# Plan\n## Cleanup\n    Delete obsolete records\nDone.\n';
  const indB = '# Plan\n## Cleanup\nDelete obsolete records\nDone.\n';
  const indDiff = buildPlanDiff(indA, indB, { prevRound: 1 });
  assert.equal(indDiff.changed, true, 'first-line indentation change must not disappear');
  assert.ok(indDiff.text.includes('-    Delete obsolete records'));
  assert.ok(indDiff.text.includes('+Delete obsolete records'));

  // Identical repeated 5-line blocks in one section must get distinct @@ -old,n +new,m @@ hunk ranges
  const repeatedBase = [
    '# Plan',
    '## Deploy',
    'Staging:',
    'line 1',
    'line 2',
    'run check',
    'line 4',
    'line 5',
    'Production:',
    'line 1',
    'line 2',
    'run check',
    'line 4',
    'line 5',
  ];
  const editStaging = [...repeatedBase];
  editStaging[5] = 'run strict check';
  const editProd = [...repeatedBase];
  editProd[11] = 'run strict check';
  const diffStaging = buildPlanDiff(repeatedBase.join('\n'), editStaging.join('\n'), { prevRound: 1 });
  const diffProd = buildPlanDiff(repeatedBase.join('\n'), editProd.join('\n'), { prevRound: 1 });
  assert.notEqual(diffStaging.text, diffProd.text, 'edits to separate occurrences of repeated text must have distinct hunk headers');
  assert.match(diffStaging.text, /@@ -4,5 \+4,5 @@/);
  assert.match(diffProd.text, /@@ -10,5 \+10,5 @@/);

  // Generated duplicate-heading display keys must not collide with literal '(#2)' headings
  const dupBase = '# Plan\n## Retry\nFirst.\n## Retry\nSecond old.\n## Retry (#2)\nLiteral third.\n';
  const dupEdited = '# Plan\n## Retry\nFirst.\n## Retry\nSecond new.\n## Retry (#2)\nLiteral third.\n';
  const dupDiff = buildPlanDiff(dupBase, dupEdited, { prevRound: 1 });
  assert.equal(dupDiff.changed, true);
  assert.ok(dupDiff.text.includes('-Second old.'), 'edit to second duplicate heading must not be hidden by literal (#2) heading');
  assert.ok(dupDiff.text.includes('+Second new.'));

  const base = ['# Plan', '## Body', ...Array.from({ length: 28 }, (_, i) => `line ${i}: keep`)];
  const mild = base.map((l, i) => (i >= 2 && i < 10 ? `line ${i}: edited` : l));
  const heavy = base.map((l, i) => (i >= 2 && i < 24 ? `line ${i}: rewritten` : l));
  assert.equal(buildPlanDiff(base.join('\n'), mild.join('\n'), { prevRound: 1 }).truncated, false);
  assert.equal(buildPlanDiff(base.join('\n'), heavy.join('\n'), { prevRound: 1 }).truncated, true);
});

test('normalizeResumedClaudeCost subtracts the earlier rounds only when Claude reports the usage of the whole session', (t) => {
  const dir = makeTmp('debate-claude-cost-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const round = (number, agent) => ({ round: number, attempts: [{ attempt: 1, agents: [{ stage: 'secondary-1', implementer: 'claude', sessionId: 'sess-c1', ...agent }] }] });
  const run = { rounds: [round(1, { cost: 2.2304334 }), round(2, { resumedSession: 'sess-c1', cost: 0.8544664, cumulativeSessionCost: 3.0848998 })] };
  const turn = { output_tokens: 9480, cache_read_input_tokens: 416892 };
  for (const [label, roundNo, reported, session, usage, expected] of [
    ['whole session', 2, 3.0848998, { outputTokens: 27024, cacheReadInputTokens: 1052019 }, turn, [0.8544664, 3.0848998]],
    ['whole session after a resumed round', 3, 3.7048998, { outputTokens: 35000, cacheReadInputTokens: 1400000 }, { output_tokens: 7976, cache_read_input_tokens: 347981 }, [0.62, 3.7048998]],
    ['one turn that cost more than the session before it', 2, 2.5, { outputTokens: 9480, cacheReadInputTokens: 416892 }, turn, [2.5, null]],
    ['no session usage, same cost', 2, 2.2304334, null, turn, [2.2304334, null]],
    ['no session usage, higher cost', 2, 2.5, null, turn, [2.5, null]],
  ]) {
    fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'result', ...(session ? { modelUsage: { 'claude-fable-5-2': { ...session, costUSD: reported } } } : {}) })}\n`);
    const { cost, cumulativeSessionCost } = normalizeResumedClaudeCost(run, roundNo, 'sess-c1', reported, dir, { usage });
    assert.deepEqual([cost, cumulativeSessionCost], expected, label);
  }
});

test('normalizeResumedCodexUsage counts only the resumed round and keeps totals that restarted', () => {
  const usage = (input, cacheRead, output) => ({ input, cacheRead, cacheWrite: null, output });
  const round = (roundUsage, extra) => ({ attempts: [{ agents: [{ implementer: 'codex', sessionId: 's1', usage: roundUsage, ...extra }] }] });
  const total = usage(1000, 700, 50);
  const first = round(usage(400, 100, 20));
  const unchanged = { usage: total, cumulativeSessionUsage: null };
  for (const [label, rounds, session, expected] of [
    ['an older run, which stored the session totals as the usage of the round', [first, round(usage(900, 600, 40))], 's1', { usage: usage(100, 100, 10), cumulativeSessionUsage: total }],
    ['a run that stored both', [first, round(usage(500, 500, 20), { cumulativeSessionUsage: usage(900, 600, 40) })], 's1', { usage: usage(100, 100, 10), cumulativeSessionUsage: total }],
    ['another session', [first], 'other-session', unchanged],
    ['totals lower than before', [round(usage(2000, 0, 5))], 's1', unchanged],
  ]) assert.deepEqual(normalizeResumedCodexUsage({ rounds }, rounds.length + 1, session, total), expected, label);
  assert.equal(normalizeResumedCodexUsage({ rounds: [first] }, 2, 's1', null).usage, null);
});

test('extractJson accepts a missing closing fence but not truncated JSON, where an earlier block still wins', () => {
  assert.deepEqual(extractJson('Review output:\n```json\n{"ok":true,"n":2}\n'), { ok: true, n: 2 });
  assert.equal(extractJson('```json\n{"broken": '), null);
  assert.deepEqual(extractJson('```json\n{"winner":1}\n```\n```json\n{"broken": '), { winner: 1 });
});
