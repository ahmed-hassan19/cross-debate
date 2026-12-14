import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as common from '../skills/cross-debate/scripts/lib/common.mjs';
import * as plan from '../skills/cross-debate/scripts/plan.mjs';
import { readHistory, aggregateHistory } from '../scripts/history-report.mjs';

function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('loadLaneConfig matches subprocess output when DELEGATE_SKILLS_DIR is unset vs set', () => {
  const dir = makeTmp('debate-cfg-parity-');
  const xdg = path.join(dir, 'xdg');
  const repo = path.join(dir, 'repo');
  const savedSkills = process.env.DELEGATE_SKILLS_DIR;
  const savedXdg = process.env.XDG_CONFIG_HOME;
  const savedOrch = process.env.DELEGATE_ORCHESTRATOR;
  try {
    fs.mkdirSync(path.join(xdg, 'delegate-skills'), { recursive: true });
    fs.writeFileSync(path.join(xdg, 'delegate-skills', 'config.json'), JSON.stringify({
      version: 'delegate-fleet.v1',
      lanes: {
        'review-main': { implementer: 'codex', model: 'gpt-5.4', effort: 'high' },
        'review-debate': { implementer: 'claude', model: 'claude-opus-4-6' },
      },
      agents: {
        claude: { lanes: { 'review-main': { implementer: 'claude' } } },
      },
    }));
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q']);
    process.env.XDG_CONFIG_HOME = xdg;
    delete process.env.DELEGATE_ORCHESTRATOR;

    delete process.env.DELEGATE_SKILLS_DIR;
    const inProcess = common.loadLaneConfig(repo);

    process.env.DELEGATE_SKILLS_DIR = common.VENDOR_SKILLS_DIR;
    const subprocess = common.loadLaneConfig(repo);

    assert.deepEqual(inProcess, subprocess);

    process.env.DELEGATE_ORCHESTRATOR = 'claude';
    delete process.env.DELEGATE_SKILLS_DIR;
    const inProcessAgent = common.loadLaneConfig(repo);
    process.env.DELEGATE_SKILLS_DIR = common.VENDOR_SKILLS_DIR;
    const subprocessAgent = common.loadLaneConfig(repo);
    assert.deepEqual(inProcessAgent, subprocessAgent);
  } finally {
    if (savedSkills === undefined) delete process.env.DELEGATE_SKILLS_DIR; else process.env.DELEGATE_SKILLS_DIR = savedSkills;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
    if (savedOrch === undefined) delete process.env.DELEGATE_ORCHESTRATOR; else process.env.DELEGATE_ORCHESTRATOR = savedOrch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upsertStatsRow appends O(1) rows while readStats and history-report keep last-row-wins semantics', () => {
  const home = makeTmp('debate-stats-append-');
  try {
    const base = {
      schema: common.STATS_SCHEMA, recordType: 'run', kind: 'code', seat: 'claude', status: 'running', outcome: null,
      rounds: 1, claims: { total: 0 }, tokens: {}, perRound: [], ratings: { plan: [], review: [] },
      startedAt: '2026-12-14T00:00:00.000Z',
    };
    common.upsertStatsRow(home, { ...base, runId: 'run-a', status: 'running', rounds: 1 });
    common.appendAuditRow(home, { type: 'push_approved', eventId: 'ev-1', runId: 'run-a', kind: 'code', at: '2026-12-14T00:01:00.000Z' });
    common.upsertStatsRow(home, { ...base, runId: 'run-b', status: 'finished', outcome: 'passed', rounds: 1 });
    common.upsertStatsRow(home, { ...base, runId: 'run-a', status: 'finished', outcome: 'passed', rounds: 2 });

    // File contains all 4 appended lines (no rewrite).
    const rawLines = fs.readFileSync(common.statsPath(home), 'utf8').trim().split('\n');
    assert.equal(rawLines.length, 4);

    // readStats deduplicates run rows (last row wins) while preserving audit rows and order.
    const rows = common.readStats(home);
    assert.equal(rows.length, 3);
    assert.equal(rows[0].recordType, 'audit');
    assert.equal(rows[1].runId, 'run-b');
    assert.equal(rows[2].runId, 'run-a');
    assert.equal(rows[2].status, 'finished');
    assert.equal(rows[2].rounds, 2);

    const report = aggregateHistory(readHistory({ home, reviewCache: path.join(home, 'no-cache'), archives: [] }));
    assert.equal(report.statsOnly.runs, 2);
    assert.equal(report.statsOnly.outcomes.passed, 2);

    // Existing stats.jsonl without a trailing newline must not concatenate and corrupt records.
    const noNlHome = makeTmp('debate-stats-nonl-');
    try {
      const existing = { ...base, runId: 'run-orig', status: 'finished', outcome: 'passed', rounds: 1 };
      fs.writeFileSync(common.statsPath(noNlHome), JSON.stringify(existing)); // intentionally no trailing '\n'
      common.upsertStatsRow(noNlHome, { ...base, runId: 'run-new', status: 'finished', outcome: 'passed', rounds: 1 });
      const recovered = common.readStats(noNlHome);
      assert.equal(recovered.length, 2);
      assert.deepEqual(recovered.map(r => r.runId), ['run-orig', 'run-new']);
    } finally {
      fs.rmSync(noNlHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('usageFromRelayDir extracts OpenCode step_finish tokens only when all started steps finish', () => {
  const dir = makeTmp('debate-oc-tokens-');
  try {
    const completeDir = path.join(dir, 'complete');
    fs.mkdirSync(completeDir, { recursive: true });
    fs.writeFileSync(path.join(completeDir, 'events.jsonl'), [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.1, tokens: { input: 1000, output: 120, reasoning: 30, cache: { read: 0, write: 200 } } } }),
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.05, tokens: { input: 300, output: 80, reasoning: 0, cache: { read: 900, write: 0 } } } }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(completeDir, 'result.json'), JSON.stringify({
      status: 'completed', cost: 0.15, sessionId: 'oc-1', eventsPath: 'events.jsonl', readOnlyViolation: false,
    }));

    const complete = common.usageFromRelayDir('opencode', completeDir);
    assert.deepEqual(complete.usage, { input: 2400, cacheRead: 900, cacheWrite: 200, output: 230 });
    assert.equal(complete.cost, 0.15);
    assert.equal(complete.sessionId, 'oc-1');
    assert.equal(complete.coverage, 'complete');

    const incompleteDir = path.join(dir, 'incomplete');
    fs.mkdirSync(incompleteDir, { recursive: true });
    fs.writeFileSync(path.join(incompleteDir, 'events.jsonl'), [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { tokens: { input: 1000, output: 100, cache: { read: 0, write: 0 } } } }),
      JSON.stringify({ type: 'step_start' }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(incompleteDir, 'result.json'), JSON.stringify({
      status: 'completed', cost: null, sessionId: 'oc-2', readOnlyViolation: false,
    }));

    const incomplete = common.usageFromRelayDir('opencode', incompleteDir);
    assert.equal(incomplete.usage, null);

    // A step_finish missing part.tokens must return null rather than reporting a partial sum as complete.
    const partialTokensDir = path.join(dir, 'partial-tokens');
    fs.mkdirSync(partialTokensDir, { recursive: true });
    fs.writeFileSync(path.join(partialTokensDir, 'events.jsonl'), [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { tokens: { input: 1000, output: 100, cache: { read: 0, write: 0 } } } }),
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { cost: 0.05 } }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(partialTokensDir, 'result.json'), JSON.stringify({
      status: 'completed', cost: 0.15, sessionId: 'oc-3', readOnlyViolation: false,
    }));
    assert.equal(common.usageFromRelayDir('opencode', partialTokensDir).usage, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plan ingest reuses relocated result for token extraction and still catches post-exit tampering', () => {
  const home = makeTmp('debate-plan-reloc-');
  const repo = makeTmp('debate-plan-repo-');
  try {
    const planFile = path.join(repo, 'plan.md');
    const planBody = '# Demo Plan\n\nSteps here.\n';
    fs.writeFileSync(planFile, planBody);
    const run = plan.newPlanRun({ seat: 'claude', sessionId: 'sess-1', cwd: repo, sourcePath: planFile, origin: 'file', timeout: '5m' });
    common.createRun(home, run);
    plan.startRound(home, run.runId, planBody);
    const reviewer = { role: 'primary', lane: 'plan-main', implementer: 'opencode', model: 'p/m', dials: { model: 'p/m' } };
    plan.startAttempt(home, run.runId, [reviewer]);
    const attemptDir = path.join(common.runDir(home, run.runId), 'round-1', 'attempt-1');
    const relayDir = path.join(attemptDir, 'relay-primary');
    const fakeStaging = path.join(home, 'staging-orig');
    fs.mkdirSync(relayDir, { recursive: true });

    fs.writeFileSync(path.join(relayDir, 'events.jsonl'), [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'step_finish', part: { tokens: { input: 500, output: 50, cache: { read: 100, write: 0 } } } }),
    ].join('\n') + '\n');
    const reviewDoc = {
      schema: 'debate-plan.review.v1', round: 1, plan_rating: 9, summary: 'good',
      findings: [], assumptions: [], contests: [],
    };
    const resultJson = JSON.stringify({
      status: 'completed',
      model: 'p/m',
      cost: 0.02,
      sessionId: 'oc-staged',
      readOnlyViolation: false,
      eventsPath: path.join(fakeStaging, 'events.jsonl'),
      finalMessage: '```json\n' + JSON.stringify(reviewDoc) + '\n```',
    });
    fs.writeFileSync(path.join(relayDir, 'result.json'), resultJson);

    const updated = plan.ingestPlanReview(home, run.runId, 1, 1, [{
      role: 'primary', reviewer, relayDir, staging: fakeStaging, exitCode: 0, seconds: 2, resultAtExit: resultJson,
    }]);
    assert.equal(updated.status, 'awaiting_verdict');
    assert.deepEqual(updated.rounds[0].attempts[0].agents[0].usage, { input: 600, cacheRead: 100, cacheWrite: 0, output: 50 });
    const relocated = JSON.parse(fs.readFileSync(path.join(relayDir, 'result.json'), 'utf8'));
    assert.equal(relocated.eventsPath, path.join(relayDir, 'events.jsonl'));

    // Tampered resultAtExit still triggers read_only_violation.
    const run2 = plan.newPlanRun({ seat: 'claude', sessionId: 'sess-2', cwd: repo, sourcePath: planFile, origin: 'file', timeout: '5m' });
    common.createRun(home, run2);
    plan.startRound(home, run2.runId, planBody);
    plan.startAttempt(home, run2.runId, [reviewer]);
    const relayDir2 = path.join(common.runDir(home, run2.runId), 'round-1', 'attempt-1', 'relay-primary');
    fs.mkdirSync(relayDir2, { recursive: true });
    fs.writeFileSync(path.join(relayDir2, 'result.json'), resultJson);
    const tampered = plan.ingestPlanReview(home, run2.runId, 1, 1, [{
      role: 'primary', reviewer, relayDir: relayDir2, exitCode: 0, seconds: 1, resultAtExit: '{"status":"tampered"}',
    }]);
    assert.equal(tampered.rounds[0].attempts[0].failure, 'read_only_violation');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
