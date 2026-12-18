import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import * as common from '../skills/cross-debate/scripts/lib/common.mjs';
import * as code from '../skills/cross-debate/scripts/code.mjs';
import { handleHook } from '../skills/cross-debate/scripts/hooks.mjs';
import { reviewerReadiness, reviewFinalReadiness } from '../skills/cross-debate/scripts/setup.mjs';

const CLI = path.resolve('skills/cross-debate/scripts/debate.mjs');

for (const name of ['DELEGATE_SKILLS_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'DEBATE', 'DEBATE_CHILD']) {
  delete process.env[name];
}

function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function git(dir, ...args) {
  return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export function div(a, b) { return a / b; }\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'chore: base');
  const base = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'app.js'), 'export function div(a, b) { return a / (b + 0); }\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'feat: candidate');
  const head = git(dir, 'rev-parse', 'HEAD');
  return { base, head };
}

function makeStubBin(root) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['codex', 'claude', 'opencode']) {
    const p = path.join(bin, name);
    fs.writeFileSync(p, `#!/bin/sh\necho '${name} 1.0.0'\n`, { mode: 0o755 });
  }
  return bin;
}

function makeFakeSkills(root) {
  const fakeSkills = path.join(root, 'skills');
  const makeRelay = (impl) => `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
if (process.argv.includes('--help')) { console.log('--read-only'); process.exit(0); }
const get = (flag) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : null;
};
const outDir = get('--out-dir');
const model = get('--model');
const effort = get('--effort');
const variant = get('--variant');
const stage = path.basename(outDir);
fs.mkdirSync(outDir, { recursive: true });
const callLog = process.env.CALL_LOG;
if (callLog) {
  fs.appendFileSync(callLog, JSON.stringify({ stage, implementer: ${JSON.stringify(impl)}, model, effort, variant }) + '\\n');
}
const rules = JSON.parse(fs.readFileSync(process.env.RULES_FILE, 'utf8'));
const rateLimitModels = new Set(rules.rateLimitModels || []);
if (rateLimitModels.has(model)) {
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({
    status: 'failed',
    error: 'HTTP 429 Too Many Requests; retry-after 30s',
    model,
    effort,
    variant,
  }));
  process.exit(1);
}
if (rules.failStages && rules.failStages.includes(stage)) {
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({
    status: 'failed',
    error: 'service outage',
    model,
    effort,
    variant,
  }));
  process.exit(1);
}
const payload = rules.payloads[stage];
fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({
  status: 'completed',
  readOnlyViolation: false,
  model,
  effort,
  variant,
  finalMessage: '\`\`\`json\\n' + JSON.stringify(payload) + '\\n\`\`\`',
}));
`;
  for (const impl of ['codex', 'claude', 'opencode']) {
    const p = path.join(fakeSkills, `${impl}-delegate`, 'scripts', 'relay.mjs');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, makeRelay(impl), { mode: 0o755 });
  }
  const cfgScript = path.join(fakeSkills, 'delegate-setup', 'scripts', 'config.mjs');
  fs.mkdirSync(path.dirname(cfgScript), { recursive: true });
  fs.writeFileSync(cfgScript, `#!/usr/bin/env node
import fs from 'node:fs';
console.log(fs.readFileSync(process.env.LANES_FILE, 'utf8'));
`, { mode: 0o755 });
  return fakeSkills;
}

function payloadsWithBlocker(head = '0'.repeat(40)) {
  const f1 = {
    id: 'F1', axis: 'correctness', severity: 'blocking', confidence: 0.9,
    file: 'app.js', line_start: 1, line_end: 1,
    claim: 'b can be zero', evidence: 'no guard', recommendation: 'guard b === 0',
  };
  return {
    main: {
      schema: 'debate-review.findings.v1',
      head,
      verdict: 'needs-attention',
      summary: 'Found divide-by-zero.',
      findings: [f1],
    },
    debate: {
      schema: 'debate-review.debate.v1',
      head,
      verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'agreed' }],
      new_findings: [],
    },
    final: {
      schema: 'debate-review.final.v1',
      head,
      summary: 'Agreed blocker.',
      findings: [{ ...f1, status: 'agreed', debate_note: 'Confirmed.' }],
    },
  };
}

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
}

test('unconfigured review-final reuses chains.main after Stage 1 Lead failover without re-resolving review-main', () => {
  const root = makeTmp('debate-final-unconfigured-');
  try {
    const repo = path.join(root, 'repo');
    const { base } = initRepo(repo);
    const bin = makeStubBin(root);
    const skills = makeFakeSkills(root);
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
      fallbackLanes: { 'review-main': ['fallback-main'] },
    }));
    const lanesFile = path.join(root, 'lanes.json');
    fs.writeFileSync(lanesFile, JSON.stringify({
      lanes: {
        'review-main': { implementer: 'codex', model: 'm-main-rl', effort: 'xhigh', source: 'global' },
        'review-debate': { implementer: 'opencode', model: 'p/m-debate', variant: 'high', source: 'global' },
        'fallback-main': { implementer: 'claude', model: 'm-fallback', source: 'global' },
      },
    }));
    const rulesFile = path.join(root, 'rules.json');
    fs.writeFileSync(rulesFile, JSON.stringify({
      rateLimitModels: ['m-main-rl'],
      payloads: payloadsWithBlocker(),
    }));
    const callLog = path.join(root, 'calls.jsonl');
    const outDir = path.join(root, 'out');
    const env = {
      ...process.env,
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      DEBATE_HOME: home,
      DELEGATE_SKILLS_DIR: skills,
      LANES_FILE: lanesFile,
      RULES_FILE: rulesFile,
      CALL_LOG: callLog,
    };
    const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--global-lanes-only', '--out-dir', outDir], env);
    assert.equal(r.status, 0, r.stderr);
    const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(calls.map(c => [c.stage, c.implementer, c.model]), [
      ['main', 'codex', 'm-main-rl'],
      ['main', 'claude', 'm-fallback'],
      ['debate', 'opencode', 'p/m-debate'],
      ['final', 'claude', 'm-fallback'],
    ]);
    const runLog = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
    assert.equal(runLog.who.final, undefined, 'unconfigured review-final must not populate runLog.who.final');
    assert.equal(runLog.stages.final.who.lane, 'fallback-main');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('configured global review-final resolves its own global-only chain, honors explicit/manual overrides, and runs independently after Lead failover', () => {
  const root = makeTmp('debate-final-configured-');
  try {
    const repo = path.join(root, 'repo');
    const { base } = initRepo(repo);
    const bin = makeStubBin(root);
    const skills = makeFakeSkills(root);
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
      fallbackLanes: {
        'review-main': ['fallback-main'],
        'review-final': ['fallback-final'],
      },
    }));
    const lanesFile = path.join(root, 'lanes.json');
    fs.writeFileSync(lanesFile, JSON.stringify({
      lanes: {
        'review-main': { implementer: 'codex', model: 'm-main', effort: 'xhigh', source: 'global' },
        'review-debate': { implementer: 'opencode', model: 'p/m-debate', variant: 'high', source: 'global' },
        'review-final': { implementer: 'codex', model: 'm-final', effort: 'high', source: 'global' },
        'alt-main': { implementer: 'claude', model: 'm-alt-main', source: 'global' },
        'alt-final': { implementer: 'opencode', model: 'p/m-alt-final', variant: 'medium', source: 'global' },
        'fallback-main': { implementer: 'claude', model: 'm-fb-main', source: 'global' },
        'fallback-final': { implementer: 'claude', model: 'm-fb-final', source: 'global' },
      },
    }));
    const rulesFile = path.join(root, 'rules.json');
    const baseEnv = {
      ...process.env,
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      DEBATE_HOME: home,
      DELEGATE_SKILLS_DIR: skills,
      LANES_FILE: lanesFile,
      RULES_FILE: rulesFile,
    };

    // 1) Default run uses review-final (effort=high) while main stays on review-main (effort=xhigh)
    {
      const callLog = path.join(root, 'calls-1.jsonl');
      const outDir = path.join(root, 'out-1');
      fs.writeFileSync(rulesFile, JSON.stringify({ payloads: payloadsWithBlocker() }));
      const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--global-lanes-only', '--out-dir', outDir], { ...baseEnv, CALL_LOG: callLog });
      assert.equal(r.status, 0, r.stderr);
      const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(calls.map(c => [c.stage, c.model, c.effort]), [
        ['main', 'm-main', 'xhigh'],
        ['debate', 'p/m-debate', null],
        ['final', 'm-final', 'high'],
      ]);
      const runLog = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
      assert.equal(runLog.who.final.lane, 'review-final');
      assert.equal(runLog.stages.final.who.lane, 'review-final');
    }

    // 2) Lead failover still runs configured review-final on its own chain (and fails over independently)
    {
      const callLog = path.join(root, 'calls-2.jsonl');
      const outDir = path.join(root, 'out-2');
      fs.writeFileSync(rulesFile, JSON.stringify({ rateLimitModels: ['m-main', 'm-final'], payloads: payloadsWithBlocker() }));
      const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--global-lanes-only', '--out-dir', outDir], { ...baseEnv, CALL_LOG: callLog });
      assert.equal(r.status, 0, r.stderr);
      const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(calls.map(c => [c.stage, c.model]), [
        ['main', 'm-main'],
        ['main', 'm-fb-main'],
        ['debate', 'p/m-debate'],
        ['final', 'm-final'],
        ['final', 'm-fb-final'],
      ]);
      const runLog = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
      assert.equal(runLog.stages.main.who.lane, 'fallback-main');
      assert.equal(runLog.stages.final.who.lane, 'fallback-final');
    }

    // 3) Explicit --main implementer reuses explicit implementer for final (does not silently jump to review-final)
    {
      const callLog = path.join(root, 'calls-3.jsonl');
      const outDir = path.join(root, 'out-3');
      fs.writeFileSync(rulesFile, JSON.stringify({ payloads: payloadsWithBlocker() }));
      const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--main', 'claude', '--debate', 'codex', '--out-dir', outDir], { ...baseEnv, CALL_LOG: callLog });
      assert.equal(r.status, 0, r.stderr);
      const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(calls.map(c => [c.stage, c.implementer]), [
        ['main', 'claude'],
        ['debate', 'codex'],
        ['final', 'claude'],
      ]);
    }

    // 4) Manual --main-lane override without --final-lane reuses alt-main for final
    {
      const callLog = path.join(root, 'calls-4.jsonl');
      const outDir = path.join(root, 'out-4');
      const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--main-lane', 'alt-main', '--debate-lane', 'review-debate', '--out-dir', outDir], { ...baseEnv, CALL_LOG: callLog });
      assert.equal(r.status, 0, r.stderr);
      const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(calls.map(c => [c.stage, c.model]), [
        ['main', 'm-alt-main'],
        ['debate', 'p/m-debate'],
        ['final', 'm-alt-main'],
      ]);
    }

    // 5) Explicit --final-lane overrides final even with --main-lane override
    {
      const callLog = path.join(root, 'calls-5.jsonl');
      const outDir = path.join(root, 'out-5');
      const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--main-lane', 'alt-main', '--debate-lane', 'review-debate', '--final-lane', 'alt-final', '--global-lanes-only', '--out-dir', outDir], { ...baseEnv, CALL_LOG: callLog });
      assert.equal(r.status, 0, r.stderr);
      const calls = fs.readFileSync(callLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.deepEqual(calls.map(c => [c.stage, c.model, c.variant]), [
        ['main', 'm-alt-main', null],
        ['debate', 'p/m-debate', 'high'],
        ['final', 'p/m-alt-final', 'medium'],
      ]);
    }

    // 6) Project-bound review-final fails closed (must use a global binding)
    {
      const projLanes = path.join(root, 'lanes-proj.json');
      fs.writeFileSync(projLanes, JSON.stringify({
        projectTrusted: true,
        lanes: {
          'review-main': { implementer: 'codex', model: 'm-main', source: 'global' },
          'review-debate': { implementer: 'opencode', model: 'p/m-debate', source: 'global' },
          'review-final': { implementer: 'codex', model: 'm-proj-final', source: 'project' },
          'fallback-main': { implementer: 'claude', model: 'm-fb-main', source: 'global' },
        },
      }));
      const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--out-dir', path.join(root, 'out-proj')], { ...baseEnv, LANES_FILE: projLanes });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /review-final.*global binding/i);
    }

    // 7) Unconfigured --final-lane fails without suggesting nonexistent --final flag
    {
      const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--final-lane', 'no-such-final', '--out-dir', path.join(root, 'out-missing-final')], baseEnv);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /lane "no-such-final" is not configured/);
      assert.doesNotMatch(r.stderr, /--final\s+<implementer>/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('code workflow wires review-final through codePreflight, agentsFromBackend attribution, code resume --final-lane, and hooks.mjs strict arg schema', () => {
  const root = makeTmp('debate-final-code-');
  const prev = {
    PATH: process.env.PATH,
    DEBATE_HOME: process.env.DEBATE_HOME,
    DELEGATE_SKILLS_DIR: process.env.DELEGATE_SKILLS_DIR,
    LANES_FILE: process.env.LANES_FILE,
    RULES_FILE: process.env.RULES_FILE,
  };
  try {
    const repo = path.join(root, 'repo');
    const { base } = initRepo(repo);
    const bin = makeStubBin(root);
    const skills = makeFakeSkills(root);
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const lanesFile = path.join(root, 'lanes.json');
    const rulesFile = path.join(root, 'rules.json');
    fs.writeFileSync(lanesFile, JSON.stringify({
      projectTrusted: true,
      lanes: {
        'review-main': { implementer: 'codex', model: 'm-main', effort: 'xhigh', source: 'global' },
        'review-debate': { implementer: 'opencode', model: 'p/m-debate', variant: 'high', source: 'global' },
        'review-final': { implementer: 'codex', model: 'm-final', effort: 'high', source: 'global' },
        'alt-final': { implementer: 'claude', model: 'm-alt-final', source: 'global' },
      },
    }));
    fs.writeFileSync(rulesFile, JSON.stringify({ payloads: payloadsWithBlocker() }));

    process.env.PATH = `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
    process.env.DEBATE_HOME = home;
    process.env.DELEGATE_SKILLS_DIR = skills;
    process.env.LANES_FILE = lanesFile;
    process.env.RULES_FILE = rulesFile;

    const env = { ...process.env };
    const sid = 'sess-final-1';
    const begin = runCli(['code', 'begin', '--cwd', repo, '--seat', 'claude', '--session', sid, '--adopt', '--base', base, '--reason', 'local unpushed branch'], env);
    assert.equal(begin.status, 0, begin.stderr);
    const runId = JSON.parse(begin.stdout).runId;

    // code review rejects --final-lane without resume
    const badReview = runCli(['code', 'review', '--run', runId, '--final-lane', 'alt-final'], env);
    assert.equal(badReview.status, 2);
    assert.match(badReview.stdout, /lane overrides require a user-authorized resume/);

    // Run normal review with configured review-final; verify agentsFromBackend attributes final to review-final
    const rev = runCli(['code', 'review', '--run', runId], env);
    assert.equal(rev.status, 0, rev.stderr);
    const runAfter = common.loadRun(home, runId);
    const att = runAfter.rounds[0].attempts[0];
    assert.equal(att.reviewers.final.lane, 'review-final');
    const finalAgent = att.agents.find(a => a.stage === 'final');
    assert.equal(finalAgent.lane, 'review-final');
    assert.equal(finalAgent.model, 'm-final');
    assert.equal(finalAgent.dials.effort, 'high');

    // Now test failure on final stage + code resume --final-lane alt-final + hooks.mjs background task recognition
    const repo2 = path.join(root, 'repo2');
    const { base: base2 } = initRepo(repo2);
    const begin2 = runCli(['code', 'begin', '--cwd', repo2, '--seat', 'claude', '--session', 'sess-final-2', '--adopt', '--base', base2, '--reason', 'local unpushed branch'], env);
    assert.equal(begin2.status, 0, begin2.stderr);
    const runId2 = JSON.parse(begin2.stdout).runId;

    // Project-scoped review-final fails codePreflight closed
    fs.writeFileSync(lanesFile, JSON.stringify({
      projectTrusted: true,
      lanes: {
        'review-main': { implementer: 'codex', model: 'm-main', source: 'global' },
        'review-debate': { implementer: 'opencode', model: 'p/m-debate', source: 'global' },
        'review-final': { implementer: 'codex', model: 'm-proj', source: 'project' },
      },
    }));
    const preBad = code.codePreflight(home, common.loadRun(home, runId2));
    assert.equal(preBad.ok, false);
    assert.equal(preBad.status, 'lane_config');
    assert.match(preBad.reason, /global/i);

    // Restore valid global lanes; force Stage 3 failure twice so run enters stopped/needsUserDecision
    fs.writeFileSync(lanesFile, JSON.stringify({
      lanes: {
        'review-main': { implementer: 'codex', model: 'm-main', effort: 'xhigh', source: 'global' },
        'review-debate': { implementer: 'opencode', model: 'p/m-debate', variant: 'high', source: 'global' },
        'review-final': { implementer: 'codex', model: 'm-final', effort: 'high', source: 'global' },
        'alt-final': { implementer: 'claude', model: 'm-alt-final', source: 'global' },
      },
    }));
    fs.writeFileSync(rulesFile, JSON.stringify({ failStages: ['final'], payloads: payloadsWithBlocker() }));
    assert.equal(runCli(['code', 'review', '--run', runId2], env).status, 0);
    assert.equal(runCli(['code', 'review', '--run', runId2, '--retry'], env).status, 0);
    const stopped = common.loadRun(home, runId2);
    assert.equal(stopped.status, 'stopped');
    const failedFinal = stopped.rounds[0].attempts[0].agents.find(a => a.stage === 'final');
    assert.equal(failedFinal.lane, 'review-final', 'failed final stage must still be attributed to review-final, not main');

    // hooks.mjs strict schema accepts --final-lane on code resume, rejects on code review
    const resumeCmd = `node ${JSON.stringify(common.CLI)} code resume --run ${runId2} --seat claude --session sess-final-2 --reason "user authorized: use alt final" --final-lane alt-final`;
    const passStop = handleHook('claude', 'Stop', {
      session_id: 'sess-final-2',
      cwd: repo2,
      background_tasks: [{ id: 'bg-1', type: 'shell', status: 'running', command: resumeCmd }],
    }, { home, env });
    assert.equal(passStop.note, 'background review resume starting');
    assert.equal(passStop.output, null);

    const badReviewCmd = `node ${JSON.stringify(common.CLI)} code review --run ${runId2} --final-lane alt-final`;
    const blockStop = handleHook('claude', 'Stop', {
      session_id: 'sess-final-2',
      cwd: repo2,
      background_tasks: [{ id: 'bg-2', type: 'shell', status: 'running', command: badReviewCmd }],
    }, { home, env });
    assert.notEqual(blockStop.note, 'background review resume starting');
    assert.ok(blockStop.output, 'invalid --final-lane on code review must not satisfy Stop hook');

    // Execute code resume --final-lane alt-final cleanly
    fs.writeFileSync(rulesFile, JSON.stringify({ payloads: payloadsWithBlocker() }));
    const res = runCli(['code', 'resume', '--run', runId2, '--seat', 'claude', '--session', 'sess-final-2', '--reason', 'user authorized: use alt final', '--final-lane', 'alt-final'], env);
    assert.equal(res.status, 0, res.stderr);
    const resumedRun = common.loadRun(home, runId2);
    assert.equal(resumedRun.status, 'awaiting_verdict');
    const lastAtt = resumedRun.rounds[0].attempts.at(-1);
    assert.equal(lastAtt.reviewers.final.lane, 'alt-final');
    assert.equal(lastAtt.agents.find(a => a.stage === 'final').lane, 'alt-final');
    assert.equal(lastAtt.agents.find(a => a.stage === 'final').model, 'm-alt-final');

    // code resume --main-lane alt-main (without --final-lane) reuses alt-main for final even when review-final exists
    const repo3 = path.join(root, 'repo3');
    const { base: base3 } = initRepo(repo3);
    fs.writeFileSync(lanesFile, JSON.stringify({
      lanes: {
        'review-main': { implementer: 'codex', model: 'm-main', effort: 'xhigh', source: 'global' },
        'review-debate': { implementer: 'opencode', model: 'p/m-debate', variant: 'high', source: 'global' },
        'review-final': { implementer: 'codex', model: 'm-final', effort: 'high', source: 'global' },
        'alt-main': { implementer: 'claude', model: 'm-alt-main', source: 'global' },
      },
    }));
    const begin3 = runCli(['code', 'begin', '--cwd', repo3, '--seat', 'claude', '--session', 'sess-final-3', '--adopt', '--base', base3, '--reason', 'local unpushed branch'], env);
    assert.equal(begin3.status, 0, begin3.stderr);
    const runId3 = JSON.parse(begin3.stdout).runId;
    fs.writeFileSync(rulesFile, JSON.stringify({ failStages: ['main'], payloads: payloadsWithBlocker() }));
    assert.equal(runCli(['code', 'review', '--run', runId3], env).status, 0);
    assert.equal(runCli(['code', 'review', '--run', runId3, '--retry'], env).status, 0);
    fs.writeFileSync(rulesFile, JSON.stringify({ payloads: payloadsWithBlocker() }));
    const res3 = runCli(['code', 'resume', '--run', runId3, '--seat', 'claude', '--session', 'sess-final-3', '--reason', 'user authorized: override main', '--main-lane', 'alt-main'], env);
    assert.equal(res3.status, 0, res3.stderr);
    const resumed3 = common.loadRun(home, runId3);
    const att3 = resumed3.rounds[0].attempts.at(-1);
    assert.equal(att3.reviewers.final, undefined, 'manual --main-lane override without --final-lane must reuse main');
    assert.equal(att3.agents.find(a => a.stage === 'final').lane, 'alt-main');
    assert.equal(att3.agents.find(a => a.stage === 'final').model, 'm-alt-main');
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setup.mjs optional checks omit unconfigured review-final, report configured global review-final, and warn on project review-final without failing ready.ok', async () => {
  const root = makeTmp('debate-final-setup-');
  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    DEBATE_HOME: process.env.DEBATE_HOME,
    PATH: process.env.PATH,
    DELEGATE_SKILLS_DIR: process.env.DELEGATE_SKILLS_DIR,
  };
  try {
    const repo = path.join(root, 'repo');
    initRepo(repo);
    const home = path.join(root, 'home');
    const xdg = path.join(root, 'xdg');
    const state = path.join(root, 'state');
    const bin = makeStubBin(root);
    fs.mkdirSync(path.join(xdg, 'delegate-skills'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(state, { recursive: true });

    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.DEBATE_HOME = state;
    process.env.PATH = `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
    delete process.env.DELEGATE_SKILLS_DIR;

    const globalFile = path.join(xdg, 'delegate-skills', 'config.json');
    const baseLanes = {
      'plan-main': { implementer: 'codex' },
      'plan-debate': { implementer: 'claude' },
      'review-main': { implementer: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' },
      'review-debate': { implementer: 'claude' },
    };

    // 1) Unconfigured: omitted from optionalChecks (optionalChecks[0] remains plan-judge)
    fs.writeFileSync(globalFile, JSON.stringify({ version: 'delegate-fleet.v1', lanes: baseLanes }));
    let ready = await reviewerReadiness(repo, { seats: ['claude'] });
    assert.equal(ready.ok, true);
    assert.equal(ready.optionalChecks.length, 1);
    assert.equal(ready.optionalChecks[0].lane, 'plan-judge');
    assert.equal(reviewFinalReadiness(repo), null);

    // 2) Configured global review-final: ok in optionalChecks + printed in doctor
    fs.writeFileSync(globalFile, JSON.stringify({
      version: 'delegate-fleet.v1',
      lanes: { ...baseLanes, 'review-final': { implementer: 'codex', model: 'gpt-6.3-astra', effort: 'high' } },
    }));
    ready = await reviewerReadiness(repo, { seats: ['claude'] });
    assert.equal(ready.ok, true);
    assert.equal(ready.optionalChecks[0].lane, 'plan-judge');
    const rf = ready.optionalChecks.find(c => c.lane === 'review-final');
    assert.equal(rf.ok, true);
    assert.equal(rf.entry.effort, 'high');
    const docOk = runCli(['setup', 'doctor', '--agent', 'claude', '--cwd', repo], process.env);
    assert.equal(docOk.status, 0, docOk.stdout + docOk.stderr);
    assert.match(docOk.stdout, /✓ optional lane review-final: codex gpt-6\.3-astra effort=high/);

    // 3) Project-scoped review-final warns in optionalChecks without failing mandatory ready.ok
    fs.writeFileSync(globalFile, JSON.stringify({ version: 'delegate-fleet.v1', lanes: baseLanes }));
    fs.mkdirSync(path.join(repo, '.delegate'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.delegate', 'config.json'), JSON.stringify({
      version: 'delegate-fleet.v1',
      lanes: { 'review-final': { implementer: 'codex', model: 'proj-model' } },
    }));
    ready = await reviewerReadiness(repo, { seats: ['claude'] });
    assert.equal(ready.ok, true);
    const rfBad = ready.optionalChecks.find(c => c.lane === 'review-final');
    assert.equal(rfBad.ok, false);
    assert.match(rfBad.error, /global/i);
    const docWarn = runCli(['setup', 'doctor', '--agent', 'claude', '--cwd', repo], process.env);
    assert.equal(docWarn.status, 0, docWarn.stdout + docWarn.stderr);
    assert.match(docWarn.stdout, /! optional lane review-final:/);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
