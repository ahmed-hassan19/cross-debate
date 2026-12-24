import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import * as common from '../skills/cross-agent-review/scripts/lib/common.mjs';
import * as code from '../skills/cross-agent-review/scripts/code.mjs';
import { handleHook } from '../skills/cross-agent-review/scripts/hooks.mjs';
import { reviewerReadiness, reviewFinalReadiness } from '../skills/cross-agent-review/scripts/setup.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');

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
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));

  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
const get = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const outFile = get('-o');
const model = get('-m');
const effArg = args.find(a => a.startsWith('model_reasoning_effort='));
const effort = effArg ? effArg.split('=')[1].replace(/^"|"$/g, '') : null;
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
if (process.env.CALL_LOG) fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({ stage, implementer: 'codex', model, effort, variant: null }) + '\\n');
const rules = JSON.parse(fs.readFileSync(process.env.RULES_FILE, 'utf8'));
if ((rules.rateLimitModels || []).includes(model)) { process.stderr.write('HTTP 429 Too Many Requests; retry-after 30s\\n'); process.exit(1); }
if ((rules.failStages || []).includes(stage)) { process.stderr.write('service outage\\n'); process.exit(1); }
fs.writeFileSync(outFile, '\`\`\`json\\n' + JSON.stringify(rules.payloads[stage]) + '\\n\`\`\`\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-' + stage }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }));
`, { mode: 0o755 });

  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const get = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const model = get('--model');
const effort = get('--effort');
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
if (process.env.CALL_LOG) fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({ stage, implementer: 'claude', model, effort, variant: null }) + '\\n');
const rules = JSON.parse(fs.readFileSync(process.env.RULES_FILE, 'utf8'));
if ((rules.rateLimitModels || []).includes(model)) { process.stderr.write('HTTP 429 Too Many Requests; retry-after 30s\\n'); process.exit(1); }
if ((rules.failStages || []).includes(stage)) { process.stderr.write('service outage\\n'); process.exit(1); }
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-' + stage, result: '\`\`\`json\\n' + JSON.stringify(rules.payloads[stage]) + '\\n\`\`\`' }));
`, { mode: 0o755 });

  fs.writeFileSync(path.join(bin, 'opencode'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.17.13'); process.exit(0); }
const get = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const model = get('--model');
const variant = get('--variant');
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
if (process.env.CALL_LOG) fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({ stage, implementer: 'opencode', model, effort: null, variant }) + '\\n');
const rules = JSON.parse(fs.readFileSync(process.env.RULES_FILE, 'utf8'));
if ((rules.rateLimitModels || []).includes(model)) { process.stderr.write('HTTP 429 Too Many Requests; retry-after 30s\\n'); process.exit(1); }
if ((rules.failStages || []).includes(stage)) { process.stderr.write('service outage\\n'); process.exit(1); }
console.log(JSON.stringify({ type: 'text', sessionID: 'ses-' + stage, part: { id: 'p1', type: 'text', text: '\`\`\`json\\n' + JSON.stringify(rules.payloads[stage]) + '\\n\`\`\`' } }));
console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses-' + stage, part: {} }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses-' + stage, part: { cost: 0.01 } }));
`, { mode: 0o755 });

  return bin;
}

function writeNativeConfig(root, doc) {
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(path.join(xdg, 'cross-agent-review'), { recursive: true });
  fs.writeFileSync(path.join(xdg, 'cross-agent-review', 'config.json'), JSON.stringify({
    version: 'cross-agent-review.config.v1',
    ...doc,
  }));
  return xdg;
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
      verdicts: [{ id: 'F1', verdict: 'refute', reason: 'b is never zero' }],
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
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const xdg = writeNativeConfig(root, {
      lead: { cli: 'codex', model: 'm-main-rl', effort: 'xhigh', fallbacks: ['fallback-main'] },
      challenger: { cli: 'opencode', model: 'p/m-debate', variant: 'high' },
      lanes: {
        'fallback-main': { cli: 'claude', model: 'm-fallback' },
      },
    });
    const rulesFile = path.join(root, 'rules.json');
    fs.writeFileSync(rulesFile, JSON.stringify({
      rateLimitModels: ['m-main-rl'],
      payloads: payloadsWithBlocker(),
    }));
    const callLog = path.join(root, 'calls.jsonl');
    const outDir = path.join(root, 'out');
    const env = {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      DEBATE_HOME: home,
      XDG_CONFIG_HOME: xdg,
      DEBATE_CODEX_ISOLATE: '0',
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
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const xdg = writeNativeConfig(root, {
      lead: { cli: 'codex', model: 'm-main', effort: 'xhigh', fallbacks: ['fallback-main'] },
      challenger: { cli: 'opencode', model: 'p/m-debate', variant: 'high' },
      lanes: {
        'review-final': { cli: 'codex', model: 'm-final', effort: 'high', fallbacks: ['fallback-final'] },
        'alt-main': { cli: 'claude', model: 'm-alt-main' },
        'alt-final': { cli: 'opencode', model: 'p/m-alt-final', variant: 'medium' },
        'fallback-main': { cli: 'claude', model: 'm-fb-main' },
        'fallback-final': { cli: 'claude', model: 'm-fb-final' },
      },
    });
    const rulesFile = path.join(root, 'rules.json');
    const baseEnv = {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      DEBATE_HOME: home,
      XDG_CONFIG_HOME: xdg,
      DEBATE_CODEX_ISOLATE: '0',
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

    // 6) Malformed review-final (opencode missing model) fails closed
    {
      const badXdg = path.join(root, 'xdg-bad-final');
      fs.mkdirSync(path.join(badXdg, 'cross-agent-review'), { recursive: true });
      fs.writeFileSync(path.join(badXdg, 'cross-agent-review', 'config.json'), JSON.stringify({
        version: 'cross-agent-review.config.v1',
        lead: { cli: 'codex', model: 'm-main' },
        challenger: { cli: 'opencode', model: 'p/m-debate' },
        lanes: { 'review-final': { cli: 'opencode' } },
      }));
      const r = runCli(['review', '--local', '--repo-dir', repo, '--base', base, '--out-dir', path.join(root, 'out-bad-final')], { ...baseEnv, XDG_CONFIG_HOME: badXdg });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /opencode requires model/i);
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
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    DELEGATE_SKILLS_DIR: process.env.DELEGATE_SKILLS_DIR,
    RULES_FILE: process.env.RULES_FILE,
  };
  try {
    const repo = path.join(root, 'repo');
    const { base } = initRepo(repo);
    const bin = makeStubBin(root);
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    const xdg = writeNativeConfig(root, {
      lead: { cli: 'codex', model: 'm-main', effort: 'xhigh' },
      challenger: { cli: 'opencode', model: 'p/m-debate', variant: 'high' },
      lanes: {
        'review-final': { cli: 'codex', model: 'm-final', effort: 'high' },
        'alt-final': { cli: 'claude', model: 'm-alt-final' },
        'alt-main': { cli: 'claude', model: 'm-alt-main' },
      },
    });
    const rulesFile = path.join(root, 'rules.json');
    fs.writeFileSync(rulesFile, JSON.stringify({ payloads: payloadsWithBlocker() }));

    process.env.PATH = `${bin}:/usr/bin:/bin`;
    process.env.DEBATE_HOME = home;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.DEBATE_CODEX_ISOLATE = '0';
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

    // Invalid review-final (opencode missing model) fails codePreflight closed
    writeNativeConfig(root, {
      lead: { cli: 'codex', model: 'm-main' },
      challenger: { cli: 'opencode', model: 'p/m-debate' },
      lanes: {
        'review-final': { cli: 'opencode' },
      },
    });
    const preBad = code.codePreflight(home, common.loadRun(home, runId2));
    assert.equal(preBad.ok, false);
    assert.equal(preBad.status, 'lane_config');
    assert.match(preBad.reason, /opencode requires model/i);

    // Restore valid global lanes; force Stage 3 failure twice so run enters stopped/needsUserDecision
    writeNativeConfig(root, {
      lead: { cli: 'codex', model: 'm-main', effort: 'xhigh' },
      challenger: { cli: 'opencode', model: 'p/m-debate', variant: 'high' },
      lanes: {
        'review-final': { cli: 'codex', model: 'm-final', effort: 'high' },
        'alt-final': { cli: 'claude', model: 'm-alt-final' },
        'alt-main': { cli: 'claude', model: 'm-alt-main' },
      },
    });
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
    writeNativeConfig(root, {
      lead: { cli: 'codex', model: 'm-main', effort: 'xhigh' },
      challenger: { cli: 'opencode', model: 'p/m-debate', variant: 'high' },
      lanes: {
        'review-final': { cli: 'codex', model: 'm-final', effort: 'high' },
        'alt-main': { cli: 'claude', model: 'm-alt-main' },
      },
    });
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

test('setup.mjs optional checks omit unconfigured review-final, report configured global review-final, and warn on unavailable review-final without failing ready.ok', async () => {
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
    fs.mkdirSync(path.join(xdg, 'cross-agent-review'), { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(state, { recursive: true });

    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.DEBATE_HOME = state;
    process.env.PATH = `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
    delete process.env.DELEGATE_SKILLS_DIR;

    const globalFile = path.join(xdg, 'cross-agent-review', 'config.json');
    const baseDoc = {
      version: 'cross-agent-review.config.v1',
      lead: { cli: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' },
      challenger: { cli: 'claude' },
    };

    // 1) Unconfigured: omitted from optionalChecks (optionalChecks[0] remains plan-judge)
    fs.writeFileSync(globalFile, JSON.stringify(baseDoc));
    let ready = await reviewerReadiness(repo, { seats: ['claude'] });
    assert.equal(ready.ok, true);
    assert.equal(ready.optionalChecks.length, 1);
    assert.equal(ready.optionalChecks[0].lane, 'plan-judge');
    assert.equal(reviewFinalReadiness(repo), null);

    // 2) Configured global review-final: ok in optionalChecks + printed in doctor
    fs.writeFileSync(globalFile, JSON.stringify({
      ...baseDoc,
      lanes: { 'review-final': { cli: 'codex', model: 'gpt-6.3-astra', effort: 'high' } },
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

    // 3) Unavailable CLI on review-final warns in optionalChecks without failing mandatory ready.ok
    fs.rmSync(path.join(bin, 'opencode'));
    fs.writeFileSync(globalFile, JSON.stringify({
      ...baseDoc,
      lanes: { 'review-final': { cli: 'opencode', model: 'p/m-final' } },
    }));
    ready = await reviewerReadiness(repo, { seats: ['claude'] });
    assert.equal(ready.ok, true);
    const rfBad = ready.optionalChecks.find(c => c.lane === 'review-final');
    assert.equal(rfBad.ok, false);
    assert.match(rfBad.error, /not on PATH/i);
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
