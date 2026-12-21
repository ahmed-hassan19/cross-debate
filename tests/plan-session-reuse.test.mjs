import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'skills', 'cross-debate', 'scripts', 'debate.mjs');

function makeTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initRepo(repo) {
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 1;\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'init']);
}

/**
 * Installs stub `codex` and `claude` binaries in `binDir` driven by a JSON behavior file.
 * Every invocation appends a record to `captureFile` with tool, argv, resumedSession, codexHome, round, role, brief.
 */
function installStubClis(binDir, captureFile, behaviorFile) {
  const codexStub = path.join(binDir, 'codex');
  fs.writeFileSync(codexStub, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.179.0'); process.exit(0); }
const outIdx = args.indexOf('-o');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const resumeIdx = args.indexOf('resume');
const resumedSession = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const modelIdx = args.indexOf('-m');
const model = modelIdx >= 0 ? args[modelIdx + 1] : null;
const brief = fs.readFileSync(0, 'utf8');
const round = Number((brief.match(/Review round (\\d+)/) || [])[1] || 1);
const role = (brief.match(/Review pass: ([^.\\n]+)/) || [])[1] || 'unknown';
const codexHome = process.env.CODEX_HOME || null;
const state = fs.existsSync(${JSON.stringify(behaviorFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(behaviorFile)}, 'utf8')) : {};
const countKey = 'codex:' + role + ':r' + round + ':' + (resumedSession ? 'resume' : 'fresh');
const priorCalls = fs.existsSync(${JSON.stringify(captureFile)}) ? fs.readFileSync(${JSON.stringify(captureFile)}, 'utf8').trim().split('\\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const callNum = priorCalls.filter(c => c.key === countKey).length + 1;
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ key: countKey, callNum, tool: 'codex', role, round, model, resumedSession, codexHome, argv: args, brief }) + '\\n');

// Simulate Codex persisting a rollout marker file into CODEX_HOME/sessions on fresh runs
const threadId = resumedSession || ('codex-sess-' + role + '-' + (model || 'm'));
if (!resumedSession && codexHome) {
  fs.mkdirSync(path.join(codexHome, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'sessions', threadId + '.jsonl'), '{"ok":true}\\n');
}

const rule = state[countKey] || state['codex:' + role + ':r' + round] || state['codex:' + role] || {};
if (rule.rateLimit && (!rule.onlyCall || rule.onlyCall === callNum)) {
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit. Try again in 2 hours.' } }));
  process.exit(1);
}
if (rule.missingSession && resumedSession) {
  process.stderr.write('Error: no rollout found for thread id ' + resumedSession + '\\n');
  process.exit(1);
}
if (resumedSession && codexHome && !rule.serviceError && !rule.readOnlyViolation && !rule.badOutput) {
  const rolloutMarker = path.join(codexHome, 'sessions', resumedSession + '.jsonl');
  if (!fs.existsSync(rolloutMarker)) {
    process.stderr.write('Error: no rollout found for thread id ' + resumedSession + '\\n');
    process.exit(1);
  }
}
if (rule.serviceError && (!rule.onlyCall || rule.onlyCall === callNum)) {
  process.stderr.write('Internal server error 500\\n');
  process.exit(1);
}
if (rule.readOnlyViolation && resumedSession) {
  fs.writeFileSync(path.join(process.cwd(), 'app.js'), 'export const x = 999;\\n');
  process.stderr.write('mutated repo\\n');
  process.exit(1);
}
if (rule.badOutput && resumedSession) {
  if (outFile) fs.writeFileSync(outFile, 'not json at all');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: resumedSession }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } }));
  process.exit(0);
}
const nextF = (brief.match(/New finding IDs start at (F\\d+)/) || [])[1] || 'F1';
const nextA = (brief.match(/assumptions at (A\\d+)/) || [])[1] || 'A1';
const findings = rule.noFindings ? [] : (rule.findings ? rule.findings : (round === 1 ? [{
  id: nextF, severity: 'blocking', axis: 'correctness', confidence: 0.9,
  where: 'Phase 1', claim: 'Missing retry bound.', evidence: 'app.js:1', recommendation: 'Cap retries at 3.'
}] : []));
const assumptions = rule.assumptions ? rule.assumptions : [];
const contests = rule.contests ? rule.contests : [];
const reply = JSON.stringify({
  schema: 'debate-plan.review.v1',
  round,
  plan_rating: rule.rating ?? (findings.length ? 6 : 9),
  summary: 'Codex review round ' + round,
  findings,
  assumptions,
  contests,
});
if (outFile) fs.writeFileSync(outFile, '\`\`\`json\\n' + reply + '\\n\`\`\`\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: threadId }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: resumedSession ? 120 : 400, cached_input_tokens: resumedSession ? 90 : 0, output_tokens: 30 } }));
`, { mode: 0o755 });

  const claudeStub = path.join(binDir, 'claude');
  fs.writeFileSync(claudeStub, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const resumeIdx = args.indexOf('--resume');
const resumedSession = resumeIdx >= 0 ? args[resumeIdx + 1] : null;
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : null;
const brief = fs.readFileSync(0, 'utf8');
const round = Number((brief.match(/Review round (\\d+)/) || [])[1] || 1);
const role = (brief.match(/Review pass: ([^.\\n]+)/) || [])[1] || 'unknown';
const state = fs.existsSync(${JSON.stringify(behaviorFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(behaviorFile)}, 'utf8')) : {};
const countKey = 'claude:' + role + ':r' + round + ':' + (resumedSession ? 'resume' : 'fresh');
const priorCalls = fs.existsSync(${JSON.stringify(captureFile)}) ? fs.readFileSync(${JSON.stringify(captureFile)}, 'utf8').trim().split('\\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const callNum = priorCalls.filter(c => c.key === countKey).length + 1;
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ key: countKey, callNum, tool: 'claude', role, round, model, resumedSession, argv: args, brief }) + '\\n');

const rule = state[countKey] || state['claude:' + role + ':r' + round] || state['claude:' + role] || {};
const sid = resumedSession || ('claude-sess-' + role + '-' + (model || 'm'));
if (rule.missingSession && resumedSession) {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, result: 'No conversation found with session ID: ' + resumedSession }));
  process.exit(1);
}
if (rule.rateLimit && (!rule.onlyCall || rule.onlyCall === callNum)) {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, result: 'Rate limit exceeded. Resets in 1 hour.' }));
  process.exit(1);
}
if (rule.serviceError && (!rule.onlyCall || rule.onlyCall === callNum)) {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, result: 'Upstream 503 service unavailable' }));
  process.exit(1);
}
if (rule.readOnlyViolation && resumedSession) {
  fs.writeFileSync(path.join(process.cwd(), 'app.js'), 'export const x = 888;\\n');
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, result: 'No conversation found with session ID: ' + resumedSession }));
  process.exit(1);
}
if (rule.badOutput && resumedSession) {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, permissionMode: 'plan' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'not valid json', usage: { input_tokens: 50, output_tokens: 5 } }));
  process.exit(0);
}
const nextF = (brief.match(/New finding IDs start at (F\\d+)/) || [])[1] || 'F1';
const nextA = (brief.match(/assumptions at (A\\d+)/) || [])[1] || 'A1';
const findings = rule.noFindings ? [] : (rule.findings ? rule.findings : (rule.emitEveryRound ? [{
  id: nextF, severity: 'blocking', axis: 'correctness', confidence: 0.9,
  where: 'Phase ' + round, claim: 'Secondary issue round ' + round, evidence: 'app.js:1', recommendation: 'Fix round ' + round
}] : (round === 1 ? [{
  id: nextF, severity: 'blocking', axis: 'correctness', confidence: 0.9,
  where: 'Phase 1', claim: 'Secondary check missing.', evidence: 'app.js:1', recommendation: 'Add check.'
}] : [])));
const assumptions = rule.emitEveryRound ? [{
  id: nextA, decision: 'Choice round ' + round, recommended: 'Option A', options: ['Option A', 'Option B']
}] : (rule.assumptions ? rule.assumptions : []);
const contests = rule.contests ? rule.contests : [];
const reply = JSON.stringify({
  schema: 'debate-plan.review.v1',
  round,
  plan_rating: rule.rating ?? (findings.length ? 6 : 9),
  summary: 'Claude review round ' + round,
  findings,
  assumptions,
  contests,
});
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, permissionMode: 'plan' }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: '\`\`\`json\\n' + reply + '\\n\`\`\`', usage: { input_tokens: resumedSession ? 110 : 350, cache_read_input_tokens: resumedSession ? 80 : 0, output_tokens: 25 }, total_cost_usd: 0.01 }));
`, { mode: 0o755 });
}

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
}

function readCaptures(captureFile) {
  if (!fs.existsSync(captureFile)) return [];
  return fs.readFileSync(captureFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

test('planSessionReuse settings validation, env override, and setup.mjs preservation', async () => {
  const { readSettings, planSessionReuseEnabled } = await import('../skills/cross-debate/scripts/lib/common.mjs');
  const dir = makeTmp('debate-sess-settings-');
  try {
    assert.equal(planSessionReuseEnabled(dir, {}), true, 'default must be true');
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ planSessionReuse: true }));
    assert.equal(readSettings(dir).planSessionReuse, true);
    assert.equal(planSessionReuseEnabled(dir, {}), true);
    assert.equal(planSessionReuseEnabled(dir, { DEBATE_PLAN_SESSION_REUSE: '0' }), false);
    assert.equal(planSessionReuseEnabled(dir, { DEBATE_PLAN_SESSION_REUSE: 'false' }), false);

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ planSessionReuse: false }));
    assert.equal(planSessionReuseEnabled(dir, {}), false);
    assert.equal(planSessionReuseEnabled(dir, { DEBATE_PLAN_SESSION_REUSE: '1' }), true);
    assert.equal(planSessionReuseEnabled(dir, { DEBATE_PLAN_SESSION_REUSE: 'true' }), true);
    assert.throws(() => planSessionReuseEnabled(dir, { DEBATE_PLAN_SESSION_REUSE: 'maybe' }), /DEBATE_PLAN_SESSION_REUSE/);

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ planSessionReuse: 'yes' }));
    assert.throws(() => readSettings(dir), /planSessionReuse must be a boolean/);

    // setup.mjs preserves planSessionReuse when writing another setting (isolated from real XDG_CONFIG_HOME and PATH)
    const { lanesCommand } = await import('../skills/cross-debate/scripts/setup.mjs');
    const xdg = path.join(dir, 'xdg');
    const binDir = path.join(dir, 'bin');
    const plugin = path.join(dir, 'keep.js');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.join(xdg, 'delegate-skills'), { recursive: true });
    fs.writeFileSync(path.join(xdg, 'delegate-skills', 'config.json'), JSON.stringify({ version: 'delegate-fleet.v1', lanes: {} }));
    fs.writeFileSync(plugin, 'export default {};\n');
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ planSessionReuse: true }));
    const prevDebateHome = process.env.DEBATE_HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const prevPath = process.env.PATH;
    process.env.DEBATE_HOME = dir;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.PATH = binDir;
    try {
      await lanesCommand({ opencodeKeepPlugin: [plugin], write: true }, () => 'y');
    } finally {
      if (prevDebateHome === undefined) delete process.env.DEBATE_HOME;
      else process.env.DEBATE_HOME = prevDebateHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal(saved.planSessionReuse, true);
    assert.deepEqual(saved.opencodeKeepPlugins, [plugin]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareCodexIsolation supports persistent per-role codexHomeDir while isolating HOME and AGENTS.md', async () => {
  const { prepareCodexIsolation } = await import('../skills/cross-debate/scripts/lib/common.mjs');
  const dir = makeTmp('debate-codex-home-persist-');
  try {
    const realHome = path.join(dir, 'real-home');
    const realCodex = path.join(realHome, '.codex');
    const persistDir = path.join(dir, 'run-codex-home', 'primary');
    fs.mkdirSync(realCodex, { recursive: true });
    fs.writeFileSync(path.join(realCodex, 'auth.json'), '{"token":"ok"}\n');
    fs.writeFileSync(path.join(realCodex, 'AGENTS.md'), '# User global instructions\n');

    const iso = prepareCodexIsolation({
      implementer: 'codex',
      codexHomeDir: persistDir,
      env: { ...process.env, HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: '1' },
    });
    assert.equal(iso.env.CODEX_HOME, persistDir);
    assert.notEqual(iso.env.HOME, realHome);
    assert.ok(fs.existsSync(path.join(persistDir, 'auth.json')), 'auth.json must be linked');
    assert.equal(fs.existsSync(path.join(persistDir, 'AGENTS.md')), false, 'AGENTS.md must not leak');
    fs.mkdirSync(path.join(persistDir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(persistDir, 'sessions', 'thread-1.jsonl'), '{}');

    const fakeHome = iso.env.HOME;
    iso.cleanup();
    assert.equal(fs.existsSync(fakeHome), false, 'ephemeral fakeHome must be cleaned up');
    assert.ok(fs.existsSync(path.join(persistDir, 'sessions', 'thread-1.jsonl')), 'persistent codexHomeDir must survive cleanup');

    // Switching CODEX_HOME to an empty account B directory or missing directory must clear account A's auth.json symlink
    const emptyCodexB = path.join(dir, 'account-b-codex');
    fs.mkdirSync(emptyCodexB, { recursive: true });
    const isoB = prepareCodexIsolation({
      implementer: 'codex',
      codexHomeDir: persistDir,
      env: { ...process.env, HOME: realHome, CODEX_HOME: emptyCodexB, DEBATE_CODEX_ISOLATE: '1' },
    });
    assert.equal(fs.existsSync(path.join(persistDir, 'auth.json')), false, 'stale auth.json must be removed when new CODEX_HOME has none');
    assert.ok(fs.existsSync(path.join(persistDir, 'sessions', 'thread-1.jsonl')), 'session state must survive auth refresh');
    isoB.cleanup();

    // Re-link account A, then switch to a non-existent CODEX_HOME: stale auth.json must still be removed
    const isoA2 = prepareCodexIsolation({
      implementer: 'codex',
      codexHomeDir: persistDir,
      env: { ...process.env, HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: '1' },
    });
    assert.ok(fs.existsSync(path.join(persistDir, 'auth.json')));
    isoA2.cleanup();
    const isoMissing = prepareCodexIsolation({
      implementer: 'codex',
      codexHomeDir: persistDir,
      env: { ...process.env, HOME: realHome, CODEX_HOME: path.join(dir, 'missing-codex-home'), DEBATE_CODEX_ISOLATE: '1' },
    });
    assert.equal(fs.existsSync(path.join(persistDir, 'auth.json')), false, 'stale auth.json must be removed when CODEX_HOME does not exist');
    isoMissing.cleanup();

    const targetDir = path.join(dir, 'outside-target');
    fs.mkdirSync(targetDir, { recursive: true });
    const symlinkLeaf = path.join(dir, 'symlink-leaf');
    fs.symlinkSync(targetDir, symlinkLeaf);
    assert.throws(() => prepareCodexIsolation({
      implementer: 'codex',
      codexHomeDir: symlinkLeaf,
      env: { ...process.env, HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: '1' },
    }), /unsafe codexHomeDir/);
    assert.throws(() => prepareCodexIsolation({
      implementer: 'codex',
      codexHomeDir: path.join(symlinkLeaf, 'primary'),
      env: { ...process.env, HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: '1' },
    }), /unsafe codexHomeDir/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveReusableSession enforces round > 1, attempt 1, completed non-superseded agent, and strict identity match', async () => {
  const { resolveReusableSession } = await import('../skills/cross-debate/scripts/plan.mjs');
  const baseAgent = {
    stage: 'primary',
    status: 'completed',
    implementer: 'codex',
    lane: 'plan-main-claude',
    model: 'gpt-6.3-astra',
    requestedModel: 'gpt-6.3-astra',
    dials: { model: 'gpt-6.3-astra', effort: 'high' },
    sessionId: 'thr-123',
  };
  const run = {
    rounds: [
      { round: 1, attempts: [{ attempt: 1, status: 'completed', agents: [baseAgent] }] },
      { round: 2, attempts: [] },
    ],
  };
  const candidate = { implementer: 'codex', lane: 'plan-main-claude', model: 'gpt-6.3-astra', dials: { model: 'gpt-6.3-astra', effort: 'high' } };

  assert.equal(resolveReusableSession(run, 1, 1, 'primary', candidate).eligible, false);
  assert.equal(resolveReusableSession(run, 2, 2, 'primary', candidate).eligible, false, 'attempt > 1 must never resume');
  assert.deepEqual(resolveReusableSession(run, 2, 1, 'primary', candidate), { eligible: true, reason: null, sessionId: 'thr-123' });

  // Mismatched implementer, lane, model, effort
  assert.equal(resolveReusableSession(run, 2, 1, 'primary', { ...candidate, implementer: 'claude' }).eligible, false);
  assert.equal(resolveReusableSession(run, 2, 1, 'primary', { ...candidate, lane: 'other-lane' }).eligible, false);
  assert.equal(resolveReusableSession(run, 2, 1, 'primary', { ...candidate, model: 'other-model', dials: { model: 'other-model', effort: 'high' } }).eligible, false);
  assert.equal(resolveReusableSession(run, 2, 1, 'primary', { ...candidate, dials: { model: 'gpt-6.3-astra', effort: 'medium' } }).eligible, false);

  // Superseded failover agent must not be reused
  const failoverRun = {
    rounds: [{
      round: 1,
      attempts: [{
        attempt: 1,
        status: 'completed',
        agents: [
          { ...baseAgent, status: 'failed', supersededByFailover: true, sessionId: 'thr-failed' },
          { ...baseAgent, implementer: 'claude', lane: 'fallback-lane', model: 'claude-fable', requestedModel: 'claude-fable', dials: { model: 'claude-fable' }, sessionId: 'cl-fb' },
        ],
      }],
    }],
  };
  assert.equal(resolveReusableSession(failoverRun, 2, 1, 'primary', candidate).eligible, false, 'failover session must not match primary lane');
});

test('role-scoped sourceId map distinguishes repeated secondary F1/A1 across three rounds (F7, F11)', async () => {
  const { buildRoleIdMap, renderResumedHistory, buildResumedBrief } = await import('../skills/cross-debate/scripts/plan.mjs');
  const { buildPlanDiff } = await import('../skills/cross-debate/scripts/lib/plan-diff.mjs');
  const run = {
    cwd: '/tmp/repo',
    rounds: [
      {
        round: 1,
        review: {
          findings: [{ id: 'S1', sourceId: 'F1', reviewer: 'secondary-1', severity: 'blocking', where: 'Step 1', claim: 'R1 sec bug', evidence: 'a.js:1', recommendation: 'Fix 1' }],
          assumptions: [{ id: 'B1', sourceId: 'A1', reviewer: 'secondary-1', decision: 'D1', recommended: 'O1', options: ['O1', 'O2'] }],
          contests: [],
        },
        verdict: {
          verdicts: [{ id: 'S1', verdict: 'confirm', reason: 'Ok', evidence: 'a.js:1', change: 'Fixed 1' }],
          assumptions: [{ id: 'B1', resolution: 'kept_default', answer: 'O1', changed_plan: false }],
          contest_rulings: [],
          missed: [],
        },
      },
      {
        round: 2,
        review: {
          findings: [{ id: 'S2', sourceId: 'F1', reviewer: 'secondary-1', severity: 'blocking', where: 'Step 2', claim: 'R2 sec bug', evidence: 'a.js:2', recommendation: 'Fix 2' }],
          assumptions: [{ id: 'B2', sourceId: 'A1', reviewer: 'secondary-1', decision: 'D2', recommended: 'O3', options: ['O3', 'O4'] }],
          contests: [],
        },
        verdict: {
          verdicts: [{ id: 'S2', verdict: 'modify', reason: 'Adjusted', evidence: 'a.js:2', change: 'Partial fix' }],
          assumptions: [{ id: 'B2', resolution: 'kept_default', answer: 'O3', changed_plan: false }],
          contest_rulings: [],
          missed: [],
        },
      },
    ],
  };

  const secMap = buildRoleIdMap(run, 3, 'secondary-1');
  assert.deepEqual(secMap, [
    { round: 1, role: 'secondary-1', findings: [{ sourceId: 'F1', mergedId: 'S1' }], assumptions: [{ sourceId: 'A1', mergedId: 'B1' }] },
    { round: 2, role: 'secondary-1', findings: [{ sourceId: 'F1', mergedId: 'S2' }], assumptions: [{ sourceId: 'A1', mergedId: 'B2' }] },
  ]);
  const priMap = buildRoleIdMap(run, 3, 'primary');
  assert.deepEqual(priMap, []);

  const hist = JSON.parse(renderResumedHistory(run, 3, 'secondary-1'));
  assert.equal(hist.round, 2, 'resumed history must contain only the immediately preceding round');
  assert.equal(hist.findings[0].id, 'S2');

  const unchangedPad = '# Plan\n## Scope\n' + 'Keep scope tight, bounded, and verifiable across rounds.\n'.repeat(6);
  const prevPlan = `${unchangedPad}## Step 2\nOld line\n`;
  const currPlan = `${unchangedPad}## Step 2\nNew line\n`;
  const diff = buildPlanDiff(prevPlan, currPlan, { prevRound: 2 });
  const { brief, resumeMode } = buildResumedBrief(run, 3, diff, currPlan, { implementer: 'claude' }, 'secondary-1');
  assert.equal(resumeMode, 'diff');
  assert.equal(brief.includes('\nPLAN:\n'), false, 'resumed brief must omit full PLAN body');
  assert.ok(brief.includes('CHANGES SINCE ROUND 2:'));
  assert.ok(brief.includes('"sourceId":"F1","mergedId":"S1"'));
  assert.ok(brief.includes('"sourceId":"F1","mergedId":"S2"'));
  assert.ok(brief.includes('New finding IDs start at F1'));
  assert.ok(brief.includes('assumptions at A1'));
});

test('E2E: 3-round paired plan session reuse with repeated secondary F1/A1, failover reset, paired retry, and narrow fallback', async () => {
  const dir = makeTmp('debate-plan-session-e2e-');
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  const xdg = path.join(dir, 'xdg');
  const binDir = path.join(dir, 'bin');
  const captureFile = path.join(dir, 'captures.jsonl');
  const behaviorFile = path.join(dir, 'behavior.json');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(xdg, 'delegate-skills'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  initRepo(repo);
  installStubClis(binDir, captureFile, behaviorFile);

  fs.writeFileSync(path.join(xdg, 'delegate-skills', 'config.json'), JSON.stringify({
    version: 'delegate-fleet.v1',
    lanes: {
      'plan-main-claude': { implementer: 'codex', model: 'stub-codex', effort: 'high' },
      'plan-debate-claude': { implementer: 'claude', model: 'stub-claude', effort: 'high' },
      'fallback-claude': { implementer: 'claude', model: 'stub-claude-fb', effort: 'high' },
    },
  }));
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
    planSessionReuse: true,
    fallbackLanes: { 'plan-main-claude': ['fallback-claude'] },
  }));

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    DEBATE_HOME: home,
    XDG_CONFIG_HOME: xdg,
    HOME: dir,
    DEBATE_CODEX_ISOLATE: '1',
  };
  delete env.DEBATE_PLAN_SESSION_REUSE;

  try {
    const p1 = path.join(dir, 'p1.md');
    const p2 = path.join(dir, 'p2.md');
    const p3 = path.join(dir, 'p3.md');
    const stableScope = '# Plan\n## Scope\n' + 'Keep scope tight and stable across all rounds without changing unrelated sections.\n'.repeat(5);
    fs.writeFileSync(p1, `${stableScope}## Retries\nRetry forever.\n`);
    fs.writeFileSync(p2, `${stableScope}## Retries\nCap retries at 3.\n`);
    fs.writeFileSync(p3, `${stableScope}## Retries\nCap retries at 3 with backoff.\n`);

    // Scenario 1: 3-round reuse where primary reports nothing in R1 & R2 and secondary repeats F1 & A1 (F11)
    fs.writeFileSync(behaviorFile, JSON.stringify({
      'codex:primary': { noFindings: true, rating: 7 },
      'claude:secondary-1': { emitEveryRound: true, rating: 6 },
    }));

    const r1 = runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 's-3r', '--cwd', repo, '--plan', p1], env);
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    const d1 = JSON.parse(r1.stdout);
    assert.equal(d1.runStatus, 'awaiting_verdict');
    assert.deepEqual(d1.findings.map(f => f.id), ['S1']);
    assert.deepEqual(d1.assumptions.map(a => a.id), ['B1']);

    const v1File = path.join(dir, 'v1.json');
    fs.writeFileSync(v1File, JSON.stringify({
      review_rating: 8,
      verdicts: [{ id: 'S1', verdict: 'confirm', reason: 'Confirmed', evidence: 'app.js:1', change: 'Cap retries at 3' }],
      assumptions: [{ id: 'B1', resolution: 'kept_default', answer: 'Option A', changed_plan: false }],
      contest_rulings: [],
      missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', d1.runId, '--round', '1', '--verdicts', v1File, '--plan', p2], env).status, 0);

    const r2 = runCli(['plan', 'review', '--run', d1.runId, '--plan', p2], env);
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    const d2 = JSON.parse(r2.stdout);
    assert.equal(d2.runStatus, 'awaiting_verdict');
    assert.deepEqual(d2.findings.map(f => f.id), ['S2'], 'secondary F1 in round 2 must namespace cleanly to S2');
    assert.deepEqual(d2.assumptions.map(a => a.id), ['B2']);

    const v2File = path.join(dir, 'v2.json');
    fs.writeFileSync(v2File, JSON.stringify({
      review_rating: 8,
      verdicts: [{ id: 'S2', verdict: 'confirm', reason: 'Confirmed', evidence: 'app.js:1', change: 'Add backoff' }],
      assumptions: [{ id: 'B2', resolution: 'kept_default', answer: 'Option A', changed_plan: false }],
      contest_rulings: [],
      missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', d1.runId, '--round', '2', '--verdicts', v2File, '--plan', p3], env).status, 0);

    const r3 = runCli(['plan', 'review', '--run', d1.runId, '--plan', p3], env);
    assert.equal(r3.status, 0, r3.stdout + r3.stderr);
    const d3 = JSON.parse(r3.stdout);
    assert.equal(d3.runStatus, 'awaiting_verdict');
    assert.deepEqual(d3.findings.map(f => f.id), ['S3']);
    assert.deepEqual(d3.assumptions.map(a => a.id), ['B3']);

    const caps1 = readCaptures(captureFile);
    const r2Codex = caps1.find(c => c.round === 2 && c.role === 'primary');
    const r2Claude = caps1.find(c => c.round === 2 && c.role === 'secondary-1');
    const r3Claude = caps1.find(c => c.round === 3 && c.role === 'secondary-1');
    assert.equal(r2Codex.resumedSession, 'codex-sess-primary-stub-codex');
    assert.equal(r2Claude.resumedSession, 'claude-sess-secondary-1-stub-claude');
    assert.equal(r3Claude.resumedSession, 'claude-sess-secondary-1-stub-claude');
    assert.equal(r2Codex.brief.includes('\nPLAN:\n'), false, 'resumed brief must omit full PLAN');
    assert.ok(r2Codex.brief.includes('-Retry forever.'));
    assert.ok(r2Codex.brief.includes('+Cap retries at 3.'));
    assert.ok(r3Claude.brief.includes('"sourceId":"F1","mergedId":"S1"'));
    assert.ok(r3Claude.brief.includes('"sourceId":"F1","mergedId":"S2"'));
    // Persistent isolated CODEX_HOME matched across R1 -> R2, and R3 resumed historyBytes reflects only R2 (smaller than full R1+R2 history)
    const r1Codex = caps1.find(c => c.round === 1 && c.role === 'primary');
    assert.equal(r2Codex.codexHome, r1Codex.codexHome, 'Codex isolated CODEX_HOME must persist across resumed rounds');
    const { renderHistory, renderResumedHistory } = await import('../skills/cross-debate/scripts/plan.mjs');
    const s1Run = JSON.parse(fs.readFileSync(path.join(home, 'runs', d1.runId, 'run.json'), 'utf8'));
    const fullR3HistoryBytes = Buffer.byteLength(renderHistory(s1Run, 3));
    const resumedR3HistoryBytes = Buffer.byteLength(renderResumedHistory(s1Run, 3, 'primary'));
    assert.ok(resumedR3HistoryBytes < fullR3HistoryBytes, 'resumed R3 history must be smaller than full R1+R2 history');
    for (const ps of s1Run.rounds[2].attempts[0].promptSizes) {
      assert.equal(ps.historyBytes, resumedR3HistoryBytes, 'resumed R3 promptSizes must record actual resumed historyBytes');
    }

    // Scenario 2: Round 1 cross-provider failover -> Round 2 returns to primary lane without resuming failover session (F8/S11)
    fs.writeFileSync(captureFile, '');
    fs.writeFileSync(behaviorFile, JSON.stringify({
      'codex:primary:r1:fresh': { rateLimit: true },
      'claude:primary:r1:fresh': { noFindings: true, rating: 7 },
      'claude:secondary-1:r1:fresh': { rating: 6 },
      'codex:primary:r2:fresh': { noFindings: true, rating: 9 },
      'claude:secondary-1:r2:resume': { noFindings: true, rating: 9 },
    }));
    const f1 = JSON.parse(runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 's-fo', '--cwd', repo, '--plan', p1], env).stdout);
    assert.equal(f1.runStatus, 'awaiting_verdict');
    const vf1 = path.join(dir, 'vf1.json');
    fs.writeFileSync(vf1, JSON.stringify({
      review_rating: 8,
      verdicts: f1.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Ok', evidence: 'app.js:1', change: 'Cap retries' })),
      assumptions: [], contest_rulings: [], missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', f1.runId, '--round', '1', '--verdicts', vf1, '--plan', p2], env).status, 0);
    const f2 = JSON.parse(runCli(['plan', 'review', '--run', f1.runId, '--plan', p2], env).stdout);
    assert.equal(f2.runStatus, 'awaiting_verdict');
    const caps2 = readCaptures(captureFile);
    const f2Pri = caps2.find(c => c.round === 2 && c.role === 'primary');
    const f2Sec = caps2.find(c => c.round === 2 && c.role === 'secondary-1');
    assert.equal(f2Pri.resumedSession, null, 'primary returning after R1 failover must NOT resume failover session');
    assert.ok(f2Pri.brief.includes('\nPLAN:\n'), 'non-resumed primary must receive full brief');
    assert.equal(f2Sec.resumedSession, 'claude-sess-secondary-1-stub-claude', 'unaffected secondary still resumes');

    // Scenario 3: Resumed primary completes while secondary fails -> paired retry runs BOTH fresh with full briefs (F12)
    fs.writeFileSync(captureFile, '');
    fs.writeFileSync(behaviorFile, JSON.stringify({
      'codex:primary:r1:fresh': { rating: 6 },
      'claude:secondary-1:r1:fresh': { noFindings: true, rating: 7 },
      'codex:primary:r2:resume': { noFindings: true, rating: 9 },
      'claude:secondary-1:r2:resume': { serviceError: true },
      'codex:primary:r2:fresh': { noFindings: true, rating: 9 },
      'claude:secondary-1:r2:fresh': { noFindings: true, rating: 9 },
    }));
    const t1 = JSON.parse(runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 's-retry', '--cwd', repo, '--plan', p1], env).stdout);
    assert.equal(t1.runStatus, 'awaiting_verdict');
    const vt1 = path.join(dir, 'vt1.json');
    fs.writeFileSync(vt1, JSON.stringify({
      review_rating: 8,
      verdicts: t1.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Ok', evidence: 'app.js:1', change: 'Cap retries' })),
      assumptions: [], contest_rulings: [], missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', t1.runId, '--round', '1', '--verdicts', vt1, '--plan', p2], env).status, 0);
    const t2Fail = JSON.parse(runCli(['plan', 'review', '--run', t1.runId, '--plan', p2], env).stdout);
    assert.equal(t2Fail.runStatus, 'review_failed');
    const t2Retry = JSON.parse(runCli(['plan', 'review', '--run', t1.runId, '--retry'], env).stdout);
    assert.equal(t2Retry.runStatus, 'awaiting_verdict');
    const caps3 = readCaptures(captureFile).filter(c => c.round === 2);
    // First two calls are attempt 1 (resumed); next two calls are attempt 2 retry (both fresh!)
    assert.equal(caps3.length, 4);
    assert.equal(caps3[2].resumedSession, null);
    assert.equal(caps3[3].resumedSession, null);
    assert.ok(caps3[2].brief.includes('\nPLAN:\n'));
    assert.ok(caps3[3].brief.includes('\nPLAN:\n'));

    // Scenario 4: Missing/expired session triggers fresh-session fallback (with full brief under stagingRoot when DEBATE_HOME is inside checkout)
    const inRepoHome = path.join(repo, '.local-debate-home');
    fs.mkdirSync(inRepoHome, { recursive: true });
    fs.writeFileSync(path.join(inRepoHome, 'settings.json'), JSON.stringify({ planSessionReuse: true }));
    fs.writeFileSync(path.join(repo, '.gitignore'), '.local-debate-home/\n');
    execFileSync('git', ['-C', repo, 'add', '.gitignore']);
    execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@e', 'commit', '-q', '-m', 'ignore local home']);
    const envInRepo = { ...env, DEBATE_HOME: inRepoHome };
    fs.writeFileSync(captureFile, '');
    fs.writeFileSync(behaviorFile, JSON.stringify({
      'codex:primary:r1:fresh': { rating: 6 },
      'claude:secondary-1:r1:fresh': { noFindings: true, rating: 7 },
      'codex:primary:r2:resume': { missingSession: true },
      'codex:primary:r2:fresh': { noFindings: true, rating: 9 },
      'claude:secondary-1:r2:resume': { noFindings: true, rating: 9 },
    }));
    const m1 = JSON.parse(runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 's-miss', '--cwd', repo, '--plan', p1], envInRepo).stdout);
    assert.equal(m1.runStatus, 'awaiting_verdict');
    const vm1 = path.join(dir, 'vm1.json');
    fs.writeFileSync(vm1, JSON.stringify({
      review_rating: 8,
      verdicts: m1.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Ok', evidence: 'app.js:1', change: 'Cap retries' })),
      assumptions: [], contest_rulings: [], missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', m1.runId, '--round', '1', '--verdicts', vm1, '--plan', p2], envInRepo).status, 0);
    const m2 = JSON.parse(runCli(['plan', 'review', '--run', m1.runId, '--plan', p2], envInRepo).stdout);
    assert.equal(m2.runStatus, 'awaiting_verdict', JSON.stringify(m2));
    const caps4 = readCaptures(captureFile).filter(c => c.round === 2 && c.role === 'primary');
    assert.equal(caps4.length, 2, 'missing session must fall back once to fresh session');
    assert.equal(caps4[0].resumedSession, 'codex-sess-primary-stub-codex');
    assert.equal(caps4[1].resumedSession, null);
    assert.ok(caps4[1].brief.includes('\nPLAN:\n'), 'fresh fallback must use full brief');
    const mRun = JSON.parse(fs.readFileSync(path.join(inRepoHome, 'runs', m1.runId, 'run.json'), 'utf8'));
    assert.equal(mRun.rounds[1].attempts[0].sessionFallbacks?.length, 1);
    assert.equal(mRun.rounds[1].attempts[0].coverage !== 'violation', true, 'staged fallback must not trigger read-only violation on peer');

    // Scenario 4b: Successful staged Codex resume with DEBATE_HOME inside checkout proves stored codex-home is synced to stagingRoot
    fs.writeFileSync(captureFile, '');
    fs.writeFileSync(behaviorFile, JSON.stringify({
      'codex:primary:r1:fresh': { rating: 6 },
      'claude:secondary-1:r1:fresh': { noFindings: true, rating: 7 },
      'codex:primary:r2:resume': { noFindings: true, rating: 9 },
      'claude:secondary-1:r2:resume': { noFindings: true, rating: 9 },
    }));
    const st1 = JSON.parse(runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 's-staged-ok', '--cwd', repo, '--plan', p1], envInRepo).stdout);
    assert.equal(st1.runStatus, 'awaiting_verdict');
    const vst1 = path.join(dir, 'vst1.json');
    fs.writeFileSync(vst1, JSON.stringify({
      review_rating: 8,
      verdicts: st1.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Ok', evidence: 'app.js:1', change: 'Cap retries' })),
      assumptions: [], contest_rulings: [], missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', st1.runId, '--round', '1', '--verdicts', vst1, '--plan', p2], envInRepo).status, 0);
    const st2 = JSON.parse(runCli(['plan', 'review', '--run', st1.runId, '--plan', p2], envInRepo).stdout);
    assert.equal(st2.runStatus, 'awaiting_verdict', JSON.stringify(st2));
    const stRun = JSON.parse(fs.readFileSync(path.join(inRepoHome, 'runs', st1.runId, 'run.json'), 'utf8'));
    assert.equal(stRun.rounds[1].attempts[0].sessionFallbacks?.length || 0, 0, 'staged resume must restore saved Codex rollout without falling back');
    assert.equal(stRun.rounds[1].attempts[0].agents.find(a => a.stage === 'primary')?.resumedSession, 'codex-sess-primary-stub-codex');

    // Scenario 5: Read-only violation on resumed session MUST stay terminal (never fall back to fresh)
    fs.writeFileSync(captureFile, '');
    fs.writeFileSync(behaviorFile, JSON.stringify({
      'codex:primary:r1:fresh': { rating: 6 },
      'claude:secondary-1:r1:fresh': { noFindings: true, rating: 7 },
      'codex:primary:r2:resume': { noFindings: true, rating: 9 },
      'claude:secondary-1:r2:resume': { readOnlyViolation: true },
    }));
    const ro1 = JSON.parse(runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 's-ro', '--cwd', repo, '--plan', p1], env).stdout);
    assert.equal(ro1.runStatus, 'awaiting_verdict');
    const vro1 = path.join(dir, 'vro1.json');
    fs.writeFileSync(vro1, JSON.stringify({
      review_rating: 8,
      verdicts: ro1.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Ok', evidence: 'app.js:1', change: 'Cap retries' })),
      assumptions: [], contest_rulings: [], missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', ro1.runId, '--round', '1', '--verdicts', vro1, '--plan', p2], env).status, 0);
    const ro2 = JSON.parse(runCli(['plan', 'review', '--run', ro1.runId, '--plan', p2], env).stdout);
    assert.equal(ro2.runStatus, 'review_failed');
    assert.equal(ro2.failureDetails.failureClass, 'read_only_violation');
    const caps5 = readCaptures(captureFile).filter(c => c.round === 2 && c.role === 'secondary-1');
    assert.equal(caps5.length, 1, 'read-only violation must never fall back to a fresh session');
    // Restore repo file mutated by stub
    execFileSync('git', ['-C', repo, 'checkout', '--', 'app.js']);

    // Scenario 6: Rate-limited resumed session uses configured failover lane with fresh full brief (no --session)
    fs.writeFileSync(captureFile, '');
    fs.writeFileSync(behaviorFile, JSON.stringify({
      'codex:primary:r1:fresh': { rating: 6 },
      'claude:secondary-1:r1:fresh': { noFindings: true, rating: 7 },
      'codex:primary:r2:resume': { rateLimit: true },
      'claude:primary:r2:fresh': { noFindings: true, rating: 9 },
      'claude:secondary-1:r2:resume': { noFindings: true, rating: 9 },
    }));
    const rl1 = JSON.parse(runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 's-rl', '--cwd', repo, '--plan', p1], env).stdout);
    const vrl1 = path.join(dir, 'vrl1.json');
    fs.writeFileSync(vrl1, JSON.stringify({
      review_rating: 8,
      verdicts: rl1.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Ok', evidence: 'app.js:1', change: 'Cap retries' })),
      assumptions: [], contest_rulings: [], missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', rl1.runId, '--round', '1', '--verdicts', vrl1, '--plan', p2], env).status, 0);
    const rl2 = JSON.parse(runCli(['plan', 'review', '--run', rl1.runId, '--plan', p2], env).stdout);
    assert.equal(rl2.runStatus, 'awaiting_verdict');
    const caps6 = readCaptures(captureFile).filter(c => c.round === 2 && c.role === 'primary');
    assert.equal(caps6.length, 2);
    assert.equal(caps6[0].tool, 'codex');
    assert.equal(caps6[0].resumedSession, 'codex-sess-primary-stub-codex');
    assert.equal(caps6[1].tool, 'claude', 'rate limit must fail over to fallback-claude, not fresh-retry codex');
    assert.equal(caps6[1].resumedSession, null);
    assert.ok(caps6[1].brief.includes('\nPLAN:\n'));

    // Scenario 7: Broad-rewrite keeps --session (preserving repo context & KV cache) while sending full updated plan instead of a bloated/truncated diff
    const broadBase = path.join(dir, 'broad-r1.md');
    const broadRewrite = path.join(dir, 'broad-r2.md');
    const baseLines = ['# Plan', '## Steps', ...Array.from({ length: 24 }, (_, i) => `step ${i + 1}: original`)];
    const rewrittenLines = ['# Plan', '## Steps', ...Array.from({ length: 24 }, (_, i) => `step ${i + 1}: completely rewritten`)];
    fs.writeFileSync(broadBase, `${baseLines.join('\n')}\n`);
    fs.writeFileSync(broadRewrite, `${rewrittenLines.join('\n')}\n`);
    fs.writeFileSync(captureFile, '');
    fs.writeFileSync(behaviorFile, JSON.stringify({
      'codex:primary:r1:fresh': { rating: 6 },
      'claude:secondary-1:r1:fresh': { noFindings: true, rating: 7 },
      'codex:primary:r2:resume': { noFindings: true, rating: 9 },
      'claude:secondary-1:r2:resume': { noFindings: true, rating: 9 },
    }));
    const br1 = JSON.parse(runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 's-broad', '--cwd', repo, '--plan', broadBase], env).stdout);
    assert.equal(br1.runStatus, 'awaiting_verdict');
    const vbr1 = path.join(dir, 'vbr1.json');
    fs.writeFileSync(vbr1, JSON.stringify({
      review_rating: 8,
      verdicts: br1.findings.map(f => ({ id: f.id, verdict: 'confirm', reason: 'Ok', evidence: 'app.js:1', change: 'Rewrite steps' })),
      assumptions: [], contest_rulings: [], missed: [],
    }));
    assert.equal(runCli(['plan', 'verdict', '--run', br1.runId, '--round', '1', '--verdicts', vbr1, '--plan', broadRewrite], env).status, 0);
    const br2 = JSON.parse(runCli(['plan', 'review', '--run', br1.runId, '--plan', broadRewrite], env).stdout);
    assert.equal(br2.runStatus, 'awaiting_verdict', JSON.stringify(br2));
    const caps7 = readCaptures(captureFile).filter(c => c.round === 2);
    assert.equal(caps7.length, 2);
    for (const c of caps7) {
      assert.ok(c.resumedSession, 'broad-rewrite must still resume --session to preserve repo exploration and KV cache');
      assert.ok(c.brief.includes('UPDATED PLAN FOR ROUND 2'), 'broad-rewrite resumed brief must deliver updated plan header');
      assert.ok(c.brief.includes('step 24: completely rewritten'), 'broad-rewrite resumed brief must include full updated plan content');
    }
    const brRun = JSON.parse(fs.readFileSync(path.join(home, 'runs', br1.runId, 'run.json'), 'utf8'));
    assert.deepEqual(brRun.rounds[1].attempts[0].promptSizes.map(p => p.resumeMode), ['full_plan', 'full_plan']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isSessionFallbackEligible only triggers on missing/expired/unsupported session errors', async () => {
  const { isSessionFallbackEligible } = await import('../skills/cross-debate/scripts/plan.mjs');
  const mk = (result, stderrTail = '', extra = {}) => ({
    resumedSession: 'sess-123',
    resultAtExit: JSON.stringify(result),
    stderrTail,
    ...extra,
  });

  // Positive cases
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'Session sess-123 not found' }), 'primary'), true);
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'relay exited 1' }, 'Error: No conversation found with session ID: sess-123'), 'secondary-1'), true);
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'relay exited 1' }, 'Error: no rollout found for thread id 01a29002-c573-7823-9fd3-7e4c7617001c'), 'primary'), true);
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'unknown option --session' }), 'primary'), true);

  // Negative cases (must never fall back to fresh)
  assert.equal(isSessionFallbackEligible(mk({ status: 'completed', readOnlyViolation: false, finalMessage: 'not json' }), 'primary'), false, 'bad_output must not fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: true, error: 'Session not found' }), 'primary'), false, 'read_only_violation must never fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'timeout', readOnlyViolation: false, error: 'timed out' }), 'primary'), false, 'timeout must not fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'HTTP 429 rate limit exceeded' }), 'primary'), false, 'rate_limited must defer to lane failover');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: '500 Internal Server Error' }), 'primary'), false, 'generic error must not fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'Failed to resume session: HTTP 503' }), 'primary'), false, 'HTTP 503 during resume must not fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'session request failed: service unavailable' }), 'primary'), false, 'service unavailable must not fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'Session initialization failed: invalid API key' }), 'primary'), false, 'invalid API key during init must not fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'Session initialization failed: unknown model gpt-99' }), 'primary'), false, 'unknown model during init must not fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, error: 'Session initialization failed: missing configuration' }), 'primary'), false, 'missing config during init must not fall back');
  assert.equal(isSessionFallbackEligible(mk({ status: 'failed', readOnlyViolation: false, signal: 'SIGKILL', error: 'Session not found' }), 'primary'), false, 'killed worker must not fall back');
  assert.equal(isSessionFallbackEligible({ resumedSession: null, resultAtExit: JSON.stringify({ status: 'failed', error: 'Session not found' }) }, 'primary'), false, 'non-resumed entry must not fall back');
});

test('plan-diff parses fence-aware sections, flags reorders, and truncates broad rewrites', async () => {
  const { parsePlanSections, buildPlanDiff } = await import('../skills/cross-debate/scripts/lib/plan-diff.mjs');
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

test('normalizeResumedClaudeCost subtracts prior cumulative session cost when Claude reports cumulative modelUsage and avoids double-counting', async () => {
  const { normalizeResumedClaudeCost } = await import('../skills/cross-debate/scripts/plan.mjs');
  const dir = makeTmp('debate-claude-cost-');
  try {
    const run = {
      rounds: [
        {
          round: 1,
          attempts: [{
            attempt: 1,
            agents: [{ stage: 'secondary-1', implementer: 'claude', sessionId: 'sess-c1', cost: 2.2304334 }],
          }],
        },
        {
          round: 2,
          attempts: [{
            attempt: 1,
            agents: [{ stage: 'secondary-1', implementer: 'claude', sessionId: 'sess-c1', resumedSession: 'sess-c1', cost: 0.8544664, cumulativeSessionCost: 3.0848998 }],
          }],
        },
      ],
    };

    // Cumulative Claude result (modelUsage.outputTokens > usage.output_tokens) on Round 2
    const r2Dir = path.join(dir, 'r2');
    fs.mkdirSync(r2Dir, { recursive: true });
    fs.writeFileSync(path.join(r2Dir, 'events.jsonl'), JSON.stringify({
      type: 'result',
      modelUsage: { 'claude-fable-5-2': { outputTokens: 27024, cacheReadInputTokens: 1052019, costUSD: 3.0848998 } },
    }) + '\n');
    const r2 = normalizeResumedClaudeCost(run, 2, 'sess-c1', 3.0848998, r2Dir, { usage: { output_tokens: 9480, cache_read_input_tokens: 416892 } });
    assert.equal(r2.cost, 0.8544664);
    assert.equal(r2.cumulativeSessionCost, 3.0848998);

    // Round 3 chains off Round 2's cumulativeSessionCost (not incremental cost!)
    const r3Dir = path.join(dir, 'r3');
    fs.mkdirSync(r3Dir, { recursive: true });
    fs.writeFileSync(path.join(r3Dir, 'events.jsonl'), JSON.stringify({
      type: 'result',
      modelUsage: { 'claude-fable-5-2': { outputTokens: 35000, cacheReadInputTokens: 1400000, costUSD: 3.7048998 } },
    }) + '\n');
    const r3 = normalizeResumedClaudeCost(run, 3, 'sess-c1', 3.7048998, r3Dir, { usage: { output_tokens: 7976, cache_read_input_tokens: 347981 } });
    assert.equal(r3.cost, 0.62);
    assert.equal(r3.cumulativeSessionCost, 3.7048998);

    // Per-turn Claude result with cost ABOVE priorWatermark (modelUsage matches usage): must NOT subtract
    const perTurnDir = path.join(dir, 'per-turn');
    fs.mkdirSync(perTurnDir, { recursive: true });
    fs.writeFileSync(path.join(perTurnDir, 'events.jsonl'), JSON.stringify({
      type: 'result',
      modelUsage: { 'claude-fable-5-2': { outputTokens: 9480, cacheReadInputTokens: 416892, costUSD: 2.5 } },
    }) + '\n');
    const pt = normalizeResumedClaudeCost(run, 2, 'sess-c1', 2.5, perTurnDir, { usage: { output_tokens: 9480, cache_read_input_tokens: 416892 } });
    assert.equal(pt.cost, 2.5);
    assert.equal(pt.cumulativeSessionCost, null);

    // Missing modelUsage telemetry: never guess/subtract (both equal and increasing per-turn costs stay intact)
    const noModelDir = path.join(dir, 'no-model-usage');
    fs.mkdirSync(noModelDir, { recursive: true });
    fs.writeFileSync(path.join(noModelDir, 'events.jsonl'), JSON.stringify({ type: 'result', total_cost_usd: 2.5 }) + '\n');
    const nmEqual = normalizeResumedClaudeCost(run, 2, 'sess-c1', 2.2304334, noModelDir, { usage: { output_tokens: 500 } });
    assert.equal(nmEqual.cost, 2.2304334);
    assert.equal(nmEqual.cumulativeSessionCost, null);
    const nmHigher = normalizeResumedClaudeCost(run, 2, 'sess-c1', 2.5, noModelDir, { usage: { output_tokens: 500 } });
    assert.equal(nmHigher.cost, 2.5);
    assert.equal(nmHigher.cumulativeSessionCost, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractJson recovers complete JSON when a reviewer omits only the trailing closing ``` fence', async () => {
  const { extractJson: extractCommon } = await import('../skills/cross-debate/scripts/lib/common.mjs');
  const { extractJson: extractDispatch } = await import('../skills/cross-debate/scripts/lib/dispatch.mjs');

  const unclosed = '```json\n{\n  "schema": "debate-plan.review.v1",\n  "round": 3,\n  "plan_rating": 7,\n  "findings": []\n}\n';
  assert.deepEqual(extractCommon(unclosed), { schema: 'debate-plan.review.v1', round: 3, plan_rating: 7, findings: [] });
  assert.deepEqual(extractDispatch(unclosed), { schema: 'debate-plan.review.v1', round: 3, plan_rating: 7, findings: [] });

  const withPrefix = 'Review output:\n```json\n{"ok":true,"n":2}';
  assert.deepEqual(extractCommon(withPrefix), { ok: true, n: 2 });

  // Truncated/malformed unclosed fence still fails closed
  assert.equal(extractCommon('```json\n{"broken": '), null);
  assert.throws(() => extractDispatch('```json\n{"broken": '), /no parseable JSON block/);

  // Earlier valid closed fence still wins over a later malformed unclosed fence
  const mixed = '```json\n{"winner":1}\n```\n```json\n{"broken": ';
  assert.deepEqual(extractCommon(mixed), { winner: 1 });
});
