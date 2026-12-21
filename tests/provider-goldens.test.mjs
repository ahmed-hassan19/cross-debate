// Provider launch, env, isolation, tripwire, and result.json golden contract tests.
// Written before replacing the bundled relays so every native reviewer proves behavioral parity.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runRelay, runRelayAsync, resetOpencodeMajor } from '../skills/cross-debate/scripts/lib/common.mjs';
import { dispatch } from '../skills/cross-debate/scripts/lib/reviewers/index.mjs';
import { failureDetails, isRateLimitedFailoverEligible } from '../skills/cross-debate/scripts/lib/recovery.mjs';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-goldens-')));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const originalEnv = { ...process.env };
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  resetOpencodeMajor();
});

for (const key of ['DELEGATE_SKILLS_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete process.env[key];
Object.assign(process.env, {
  HOME: path.join(scratch, 'home'),
  XDG_CONFIG_HOME: path.join(scratch, 'xdg'),
  DEBATE_HOME: path.join(scratch, 'state'),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
});

const bin = path.join(scratch, 'bin');
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.DEBATE_HOME, { recursive: true });
fs.symlinkSync(process.execPath, path.join(bin, 'node'));
process.env.PATH = `${bin}:/usr/bin:/bin`;

// Fake Claude CLI capturing argv, env, stdin, and settings file; supports simulating dirty-file mutation & error results.
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.353 (Claude Code)'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
const settingsIdx = args.indexOf('--settings');
const settingsDoc = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], 'utf8')) : null;
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  argv: args,
  stdin,
  cwd: process.cwd(),
  settings: settingsDoc,
  env: {
    DEBATE_CHILD: process.env.DEBATE_CHILD ?? null,
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL ?? null,
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS ?? null,
    CLAUDECODE: process.env.CLAUDECODE ?? null,
  },
}));
if (process.env.MUTATE_FILE) {
  fs.writeFileSync(process.env.MUTATE_FILE, 'mutated-by-reviewer\\n');
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'ses-claude-1', model: 'claude-fable-5-2', permissionMode: 'plan' }));
if (process.env.CLAUDE_ERROR_RESULT === '1') {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'You hit your usage limit. Resets at 5pm.', session_id: 'ses-claude-1' }));
  process.exit(1);
}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '{"ok":true}',
  session_id: 'ses-claude-1',
  num_turns: 2,
  total_cost_usd: 0.123,
  usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 25 },
}));
`, { mode: 0o755 });

// Fake Codex CLI capturing argv, env, stdin, and writing -o file.
fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 0.169.0'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  argv: args,
  stdin,
  cwd: process.cwd(),
  env: {
    DEBATE_CHILD: process.env.DEBATE_CHILD ?? null,
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL ?? null,
    HOME: process.env.HOME ?? null,
    CODEX_HOME: process.env.CODEX_HOME ?? null,
  },
}));
const outIdx = args.indexOf('-o');
if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1], '{"ok":true}');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-codex-1' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 40 } }));
`, { mode: 0o755 });

// Fake OpenCode CLI capturing argv, env, stdin, and plugins dir.
fs.writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(process.env.FAKE_OC_VERSION || '2.2.5'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
const pluginsDir = process.env.OPENCODE_CONFIG_DIR ? path.join(process.env.OPENCODE_CONFIG_DIR, 'plugins') : null;
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  argv: args,
  stdin,
  cwd: process.cwd(),
  plugins: pluginsDir && fs.existsSync(pluginsDir) ? fs.readdirSync(pluginsDir) : null,
  env: {
    DEBATE_CHILD: process.env.DEBATE_CHILD ?? null,
    PWD: process.env.PWD ?? null,
    OPENCODE_CONFIG: process.env.OPENCODE_CONFIG ?? null,
    OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR ?? null,
    OPENCODE_DISABLE_PROJECT_CONFIG: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
    OPENCODE_DISABLE_CLAUDE_CODE: process.env.OPENCODE_DISABLE_CLAUDE_CODE ?? null,
  },
}));
console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses-oc-1', part: {} }));
console.log(JSON.stringify({ type: 'text', sessionID: 'ses-oc-1', part: { id: 'p1', type: 'text', text: '{"ok":true}' } }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses-oc-1', part: { cost: 0.05, tokens: { input: 300, output: 20, reasoning: 10, cache: { read: 100, write: 0 } } } }));
`, { mode: 0o755 });

function makeRepo(name) {
  const repo = path.join(scratch, name);
  fs.mkdirSync(repo, { recursive: true });
  const git = (args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 1;\n');
  git(['add', '.']);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);
  return repo;
}

test('Claude golden: plan keeps CLAUDE.md while dispatch suppresses it; plan mode, tools, MCP deny, and resume match', async () => {
  const repo = makeRepo('claude-repo');
  const capturePlan = path.join(scratch, 'cap-claude-plan.json');
  const captureDispatch = path.join(scratch, 'cap-claude-dispatch.json');
  const outPlan = path.join(scratch, 'out-claude-plan');
  fs.mkdirSync(outPlan, { recursive: true });
  const briefPath = path.join(outPlan, 'brief.md');
  fs.writeFileSync(briefPath, 'Review plan.');

  // Plan path: runRelayAsync does NOT set CLAUDE_CODE_DISABLE_CLAUDE_MDS
  process.env.CAPTURE_FILE = capturePlan;
  process.env.CLAUDECODE = '1';
  try {
    const res = await runRelayAsync({
      implementer: 'claude',
      dials: { model: 'claude-fable-5-2', effort: 'high' },
      briefPath,
      cwd: repo,
      outDir: outPlan,
      timeout: '10s',
      extraArgs: ['--session', 'ses-prior-1'],
    });
    assert.equal(res.exitCode, 0, res.stderrTail);
  } finally {
    delete process.env.CLAUDECODE;
  }
  const capPlan = JSON.parse(fs.readFileSync(capturePlan, 'utf8'));
  const resultPlan = JSON.parse(fs.readFileSync(path.join(outPlan, 'result.json'), 'utf8'));
  assert.equal(capPlan.env.DEBATE_CHILD, '1');
  assert.equal(capPlan.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL, '1');
  assert.equal(capPlan.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, null, 'plan path must keep CLAUDE.md');
  assert.equal(capPlan.env.CLAUDECODE, null, 'CLAUDECODE must be stripped');
  assert.equal(capPlan.settings.disableClaudeAiConnectors, true);
  assert.ok(capPlan.argv.includes('--permission-mode') && capPlan.argv[capPlan.argv.indexOf('--permission-mode') + 1] === 'plan');
  assert.equal(capPlan.argv[capPlan.argv.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(capPlan.argv.includes('--strict-mcp-config'));
  assert.equal(capPlan.argv[capPlan.argv.indexOf('--disallowedTools') + 1], 'mcp__*');
  assert.ok(capPlan.argv.includes('--disable-slash-commands'));
  assert.equal(capPlan.argv[capPlan.argv.indexOf('--resume') + 1], 'ses-prior-1');
  assert.equal(capPlan.argv[capPlan.argv.indexOf('--model') + 1], 'claude-fable-5-2');
  assert.equal(capPlan.argv[capPlan.argv.indexOf('--effort') + 1], 'high');
  assert.equal(resultPlan.status, 'completed');
  assert.equal(resultPlan.sessionId, 'ses-claude-1');
  assert.equal(resultPlan.totalCostUsd, 0.123);
  assert.equal(resultPlan.readOnlyViolation, false);

  // Dispatch (code/PR) path: MUST set CLAUDE_CODE_DISABLE_CLAUDE_MDS=1
  process.env.CAPTURE_FILE = captureDispatch;
  const outDispatch = path.join(scratch, 'out-claude-dispatch');
  const disp = await dispatch({ role: 'main', who: { implementer: 'claude', dials: { model: 'claude-fable-5-2' } }, brief: 'Review code.', cwd: repo, outDir: outDispatch, timeout: '10s' });
  assert.equal(disp.text, '{"ok":true}');
  const capDisp = JSON.parse(fs.readFileSync(captureDispatch, 'utf8'));
  assert.equal(capDisp.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1', 'code/PR dispatch must disable CLAUDE.md');
  assert.equal(capDisp.env.DEBATE_CHILD, '1');
});

test('Claude golden: dirty-worktree fingerprinting detects mutation of an already-dirty file and classifies error results', async () => {
  const repo = makeRepo('claude-dirty-repo');
  const dirtyFile = path.join(repo, 'app.js');
  fs.writeFileSync(dirtyFile, 'export const x = 2; // already dirty\n');
  const outDir = path.join(scratch, 'out-claude-dirty');
  fs.mkdirSync(outDir, { recursive: true });
  const briefPath = path.join(outDir, 'brief.md');
  fs.writeFileSync(briefPath, 'Review.');
  process.env.CAPTURE_FILE = path.join(scratch, 'cap-claude-dirty.json');
  process.env.MUTATE_FILE = dirtyFile;
  try {
    const r = await runRelay({ implementer: 'claude', dials: {}, briefPath, cwd: repo, outDir, timeout: '10s' });
    assert.equal(r.result.readOnlyViolation, true, 'mutating an already-dirty file must trip readOnlyViolation');
  } finally {
    delete process.env.MUTATE_FILE;
  }

  // Error result classification contract with recovery.mjs
  const errDir = path.join(scratch, 'out-claude-err');
  fs.mkdirSync(errDir, { recursive: true });
  const errBrief = path.join(errDir, 'brief.md');
  fs.writeFileSync(errBrief, 'Review.');
  process.env.CLAUDE_ERROR_RESULT = '1';
  try {
    const r = await runRelay({ implementer: 'claude', dials: {}, briefPath: errBrief, cwd: repo, outDir: errDir, timeout: '10s' });
    assert.equal(r.result.status, 'failed');
    assert.match(r.result.error, /^claude returned an error result\b/);
    const details = failureDetails(r.result, 'relay', r.result.error, 'main');
    assert.equal(details.failureClass, 'rate_limited');
    assert.equal(isRateLimitedFailoverEligible({ result: r.result, failure: 'relay', failureDetails: details }), true);
  } finally {
    delete process.env.CLAUDE_ERROR_RESULT;
  }
});

test('Codex golden: fresh and resume argv order, isolation, ignore-user-config, and conditional skip-git-repo-check', async () => {
  const repo = makeRepo('codex-repo');
  const nonRepo = path.join(scratch, 'codex-nonrepo');
  fs.mkdirSync(nonRepo, { recursive: true });

  // Fresh in repo (no --skip-git-repo-check)
  const outFresh = path.join(scratch, 'out-codex-fresh');
  fs.mkdirSync(outFresh, { recursive: true });
  const briefFresh = path.join(outFresh, 'brief.md');
  fs.writeFileSync(briefFresh, 'Review repo.');
  const capFreshFile = path.join(scratch, 'cap-codex-fresh.json');
  process.env.CAPTURE_FILE = capFreshFile;
  const rFresh = await runRelay({ implementer: 'codex', dials: { model: 'gpt-6.2-sol', effort: 'high' }, briefPath: briefFresh, cwd: repo, outDir: outFresh, timeout: '10s' });
  assert.equal(rFresh.exitCode, 0, rFresh.stderrTail);
  const capFresh = JSON.parse(fs.readFileSync(capFreshFile, 'utf8'));
  assert.equal(capFresh.env.DEBATE_CHILD, '1');
  assert.notEqual(capFresh.env.HOME, process.env.HOME, 'Codex must run with isolated fake HOME');
  assert.ok(capFresh.argv.includes('--ignore-user-config'));
  assert.equal(capFresh.argv[capFresh.argv.indexOf('-s') + 1], 'read-only');
  assert.equal(capFresh.argv.includes('--skip-git-repo-check'), false);
  assert.equal(rFresh.result.threadId, 'thr-codex-1');

  // Resume with --skip-git-repo-check: -s MUST precede resume, all -c MUST follow resume
  const outResume = path.join(scratch, 'out-codex-resume');
  fs.mkdirSync(outResume, { recursive: true });
  const briefResume = path.join(outResume, 'brief.md');
  fs.writeFileSync(briefResume, 'Delta review.');
  const capResumeFile = path.join(scratch, 'cap-codex-resume.json');
  process.env.CAPTURE_FILE = capResumeFile;
  const rRes = await runRelay({
    implementer: 'codex',
    dials: { model: 'gpt-6.2-sol', effort: 'medium' },
    briefPath: briefResume,
    cwd: nonRepo,
    outDir: outResume,
    timeout: '10s',
    extraArgs: ['--session', 'thr-codex-1', '--skip-git-repo-check'],
  });
  assert.equal(rRes.exitCode, 0, rRes.stderrTail);
  const capRes = JSON.parse(fs.readFileSync(capResumeFile, 'utf8'));
  const resumeIdx = capRes.argv.indexOf('resume');
  assert.ok(resumeIdx > 0);
  assert.equal(capRes.argv[resumeIdx + 1], 'thr-codex-1');
  const sIdx = capRes.argv.indexOf('-s');
  assert.ok(sIdx > 0 && sIdx < resumeIdx, '-s must come before resume');
  assert.equal(capRes.argv[sIdx + 1], 'read-only');
  for (let i = 0; i < capRes.argv.length; i++) {
    if (capRes.argv[i] === '-c') assert.ok(i > resumeIdx, `every -c must come after resume (found at ${i})`);
  }
  assert.ok(capRes.argv.includes('--skip-git-repo-check'));
});

test('OpenCode golden: 2.x strips inherited OPENCODE_CONFIG*, sets PWD & OPENCODE_DISABLE_CLAUDE_CODE; 1.x uses --variant & dispatch disables project config', async () => {
  const repo = makeRepo('oc-repo');
  const kept = path.join(scratch, 'kept-provider.js');
  fs.writeFileSync(kept, 'export default { id: "prov" };\n');
  const cfgDir = path.join(process.env.XDG_CONFIG_HOME, 'cross-debate');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ version: 'cross-debate.config.v1', opencodeKeepPlugins: [kept] }));

  // 2.x isolated
  const cap2File = path.join(scratch, 'cap-oc-2.json');
  process.env.CAPTURE_FILE = cap2File;
  process.env.FAKE_OC_VERSION = '2.2.5';
  process.env.OPENCODE_CONFIG = '/should/be/stripped.json';
  process.env.OPENCODE_CONFIG_CONTENT = '{"bad":true}';
  resetOpencodeMajor();
  try {
    const out2 = path.join(scratch, 'out-oc-2');
    fs.mkdirSync(out2, { recursive: true });
    const brief2 = path.join(out2, 'brief.md');
    fs.writeFileSync(brief2, 'Review.');
    const r2 = await runRelay({ implementer: 'opencode', dials: { model: 'prov/mod', variant: 'high' }, briefPath: brief2, cwd: repo, outDir: out2, timeout: '10s' });
    assert.equal(r2.exitCode, 0, r2.stderrTail);
    const cap2 = JSON.parse(fs.readFileSync(cap2File, 'utf8'));
    assert.equal(cap2.env.DEBATE_CHILD, '1');
    assert.equal(cap2.env.PWD, repo);
    assert.equal(cap2.env.OPENCODE_CONFIG, null);
    assert.equal(cap2.env.OPENCODE_CONFIG_CONTENT, null);
    assert.equal(cap2.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    assert.equal(cap2.env.OPENCODE_DISABLE_CLAUDE_CODE, '1');
    assert.deepEqual(cap2.plugins, ['kept-provider.js']);
    assert.ok(cap2.argv.includes('--standalone'));
    assert.equal(cap2.argv[cap2.argv.indexOf('--model') + 1], 'prov/mod#high');
    assert.equal(cap2.argv.includes('--auto'), false);
    assert.equal(r2.result.sessionId, 'ses-oc-1');
    assert.equal(r2.result.cost, 0.05);
  } finally {
    delete process.env.OPENCODE_CONFIG;
    delete process.env.OPENCODE_CONFIG_CONTENT;
  }

  // 1.x dispatch
  const cap1File = path.join(scratch, 'cap-oc-1.json');
  process.env.CAPTURE_FILE = cap1File;
  process.env.FAKE_OC_VERSION = '1.17.13';
  resetOpencodeMajor();
  const out1 = path.join(scratch, 'out-oc-1');
  const d1 = await dispatch({ role: 'main', who: { implementer: 'opencode', dials: { model: 'prov/mod', variant: 'low' } }, brief: 'Review.', cwd: repo, outDir: out1, timeout: '10s' });
  assert.equal(d1.text, '{"ok":true}');
  const cap1 = JSON.parse(fs.readFileSync(cap1File, 'utf8'));
  assert.equal(cap1.env.PWD, repo);
  assert.equal(cap1.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1', 'dispatch on 1.x must disable project config');
  assert.equal(cap1.argv.includes('--standalone'), false);
  assert.equal(cap1.argv[cap1.argv.indexOf('--model') + 1], 'prov/mod');
  assert.equal(cap1.argv[cap1.argv.indexOf('--variant') + 1], 'low');
  assert.equal(cap1.argv.includes('--auto'), false);
});
