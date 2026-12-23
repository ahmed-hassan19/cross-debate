// Provider launch, env, isolation, tripwire, and result.json golden contract tests.
// Written before replacing the bundled relays so every native reviewer proves behavioral parity.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runRelay, runRelayAsync, resetOpencodeMajor, usageFromRelayDir } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { dispatch } from '../skills/cross-agent-review/scripts/lib/reviewers/index.mjs';
import { agyWorkspaceLaunchers } from '../skills/cross-agent-review/scripts/lib/reviewers/agy.mjs';
import { failureDetails, isRateLimitedFailoverEligible } from '../skills/cross-agent-review/scripts/lib/recovery.mjs';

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
  config: pluginsDir && fs.existsSync(path.join(pluginsDir, '../opencode.json')) ? JSON.parse(fs.readFileSync(path.join(pluginsDir, '../opencode.json'), 'utf8')) : null,
  env: {
    DEBATE_CHILD: process.env.DEBATE_CHILD ?? null,
    PWD: process.env.PWD ?? null,
    OPENCODE_CONFIG: process.env.OPENCODE_CONFIG ?? null,
    OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR ?? null,
    OPENCODE_DISABLE_PROJECT_CONFIG: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
    OPENCODE_DISABLE_CLAUDE_CODE: process.env.OPENCODE_DISABLE_CLAUDE_CODE ?? null,
    OPENCODE_PERMISSION: process.env.OPENCODE_PERMISSION ?? null,
  },
}));
console.log(JSON.stringify({ type: 'step_start', sessionID: 'ses-oc-1', part: {} }));
console.log(JSON.stringify({ type: 'text', sessionID: 'ses-oc-1', part: { id: 'p1', type: 'text', text: '{"ok":true}' } }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses-oc-1', part: { cost: 0.05, tokens: { input: 300, output: 20, reasoning: 10, cache: { read: 100, write: 0 } } } }));
`, { mode: 0o755 });

// Fake Antigravity CLI: replays a trimmed real stream, or prints FAKE_AGY_RESULT as its result event.
fs.writeFileSync(path.join(bin, 'agy'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.6.1'); process.exit(0); }
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  argv: args,
  stdin: fs.readFileSync(0, 'utf8'),
  settings: JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8')),
  child: process.env.DEBATE_CHILD ?? null,
  hostSession: Object.keys(process.env).filter(name => name.startsWith('ANTIGRAVITY_')),
}));
if (process.env.FAKE_AGY_RESULT) {
  const result = JSON.parse(process.env.FAKE_AGY_RESULT);
  console.log(JSON.stringify({ event: 'result', result }));
  process.exit(result.status === 'SUCCESS' ? 0 : 1);
}
process.stdout.write(fs.readFileSync(${JSON.stringify(new URL('fixtures/agy-stream.jsonl', import.meta.url).pathname)}, 'utf8'));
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
  assert.equal(capPlan.argv[capPlan.argv.indexOf('--tools') + 1], 'Read,Glob,Grep,WebSearch', 'a caller that does not say gets search only');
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
  const cfgDir = path.join(process.env.XDG_CONFIG_HOME, 'cross-agent-review');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ version: 'cross-agent-review.config.v1', opencodeKeepPlugins: [kept] }));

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

test('web lookup: own work may open pages, other people\'s pull requests may only search, and the option turns both off', async () => {
  const repo = makeRepo('web-repo');
  const cfg = path.join(process.env.XDG_CONFIG_HOME, 'cross-agent-review', 'config.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  let count = 0;
  const launch = async (implementer, web, version) => {
    process.env.CAPTURE_FILE = path.join(scratch, `cap-web-${count}.json`);
    process.env.FAKE_OC_VERSION = version || '';
    resetOpencodeMajor();
    await dispatch({ role: 'main', who: { implementer, dials: implementer === 'opencode' ? { model: 'prov/mod' } : {} }, brief: 'Review.', cwd: repo, outDir: path.join(scratch, `out-web-${count++}`), timeout: '10s', web });
    return JSON.parse(fs.readFileSync(process.env.CAPTURE_FILE, 'utf8'));
  };
  const flag = (argv, name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  const codexSearch = argv => argv.find(arg => arg.startsWith('web_search=')) ?? null;
  const denied = capture => capture.config?.permissions.map(rule => { assert.deepEqual([rule.resource, rule.effect], ['*', 'deny']); return rule.action; }) ?? null;
  for (const [enabled, web, claude, codex, opencode] of [
    [true, 'full', ['Read,Glob,Grep,WebSearch,WebFetch', 'WebSearch,WebFetch'], null, null],
    [true, 'search', ['Read,Glob,Grep,WebSearch', 'WebSearch'], 'web_search=cached', ['edit', 'webfetch', 'shell']],
    [true, undefined, ['Read,Glob,Grep,WebSearch', 'WebSearch'], 'web_search=cached', ['edit', 'webfetch', 'shell']],
    [false, 'full', ['Read,Glob,Grep', null], 'web_search=disabled', ['edit', 'webfetch', 'websearch', 'shell']],
  ]) {
    fs.writeFileSync(cfg, JSON.stringify({ version: 'cross-agent-review.config.v1', options: { webLookup: enabled } }));
    const label = `${enabled} ${web}`;
    const { argv } = await launch('claude', web);
    assert.deepEqual([flag(argv, '--tools'), flag(argv, '--allowedTools')], claude, label);
    assert.equal(codexSearch((await launch('codex', web)).argv), codex, label);
    assert.deepEqual(denied(await launch('opencode', web, '2.2.5')), opencode, label);
    process.env.OPENCODE_CONFIG_CONTENT = '{"model":"kept","agent":{"plan":{"permission":{"bash":"allow","*":"allow"}}}}';
    process.env.OPENCODE_PERMISSION = '{"webfetch":"allow","read":{"*.env":"deny"}}';
    const v1 = (await launch('opencode', web, '1.17.13')).env;
    delete process.env.OPENCODE_CONFIG_CONTENT;
    delete process.env.OPENCODE_PERMISSION;
    const rules = opencode && Object.fromEntries(['task', ...opencode].map(tool => [tool === 'shell' ? 'bash' : tool, 'deny']));
    assert.deepEqual(JSON.parse(v1.OPENCODE_PERMISSION), rules ? { read: { '*.env': 'deny' }, ...rules } : { webfetch: 'allow', read: { '*.env': 'deny' } }, `${label}: the user's own rules stay`);
    assert.equal(v1.OPENCODE_CONFIG_CONTENT, JSON.stringify({ model: 'kept', agent: { plan: { permission: rules ? { '*': 'allow', ...rules } : { bash: 'allow', '*': 'allow' } } } }), `${label}: denials come last`);
  }
  fs.writeFileSync(cfg, JSON.stringify({ version: 'cross-agent-review.config.v1' }));
  process.env.DEBATE_WEB_LOOKUP = '0';
  try {
    assert.equal(codexSearch((await launch('codex', 'full')).argv), 'web_search=disabled', 'the environment overrides the config');
    const brief = JSON.parse((await relayAgy('web-off', repo, { web: 'full' })).capture.stdin).message.content;
    assert.match(brief, /^Web lookup is turned off\. Do not use web search .*\n\nReview "this"\nplan\.$/, 'agy keeps its search tool, so its brief forbids it');
  }
  finally { delete process.env.DEBATE_WEB_LOOKUP; delete process.env.FAKE_OC_VERSION; resetOpencodeMajor(); }
});

async function relayAgy(name, cwd, options = {}) {
  const outDir = path.join(scratch, `out-agy-${name}`);
  fs.mkdirSync(outDir, { recursive: true });
  const briefPath = path.join(outDir, 'brief.md');
  fs.writeFileSync(briefPath, 'Review "this"\nplan.');
  process.env.CAPTURE_FILE = path.join(scratch, `cap-agy-${name}.json`);
  const run = await runRelayAsync({ implementer: 'agy', dials: {}, briefPath, cwd, outDir, timeout: '10s', ...options });
  return { run, outDir, capture: JSON.parse(fs.readFileSync(process.env.CAPTURE_FILE, 'utf8')) };
}

test('Antigravity golden: stream-json brief, deny rules, own config directory, and usage summed from this run\'s steps', async () => {
  const { run, outDir, capture } = await relayAgy('fresh', makeRepo('agy-repo'), { dials: { model: 'gemini-4-carbon', effort: 'high' }, env: { ANTIGRAVITY_CONVERSATION_ID: 'host-session' } });
  assert.deepEqual(capture.hostSession, [], 'a reviewer launched from an Antigravity host must not join its session');
  assert.equal(run.exitCode, 0, run.stderrTail);
  assert.deepEqual(capture.argv, [
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
    '--settings', path.join(outDir, 'profile.json'), `--gemini_dir=${path.join(process.env.DEBATE_HOME, 'agy-home')}`,
    '--model', 'gemini-4-carbon', '--effort', 'high',
  ]);
  assert.deepEqual(capture.stdin.split('\n').filter(Boolean).map(line => JSON.parse(line)), [{ event: 'user', message: { content: 'Review "this"\nplan.' } }]);
  assert.equal(capture.child, '1', 'the reviewer must be exempt from cross-agent-review hooks');
  for (const tool of ['write_file', 'command', 'unsandboxed', 'read_url', 'execute_url', 'download_url', 'mcp']) assert.ok(capture.settings.permissions.deny.includes(`${tool}(*)`), tool);
  assert.deepEqual(capture.settings.permissions.allow, ['read_file(*)']);
  assert.equal(run.result.status, 'completed');
  assert.equal(run.result.readOnlyViolation, false);
  assert.equal(run.result.finalMessage, '{"ok":true}\n');
  const usage = usageFromRelayDir('agy', outDir);
  assert.equal(usage.sessionId, '6d3b93fd-7a39-4799-a0bc-62cff690cec2');
  assert.deepEqual(usage.usage, { input: 2240 + 18338 + 2151 + 18531, cacheRead: 18338 + 18531, output: 45 + 144 }, 'the result event also counts earlier rounds');
});

test('Antigravity golden: a session resumes as a conversation in the same config directory', async () => {
  const repo = makeRepo('agy-resume-repo');
  const first = await relayAgy('round1', repo);
  const second = await relayAgy('round2', repo, { extraArgs: ['--session', first.run.result.sessionId] });
  assert.deepEqual(second.capture.argv.slice(-2), ['--conversation', first.run.result.sessionId]);
  const geminiDir = ({ capture }) => capture.argv.find(arg => arg.startsWith('--gemini_dir='));
  assert.equal(geminiDir(first), geminiDir(second));
  assert.equal(second.run.result.resumed, true);
});

test('Antigravity golden: only a quota error is eligible for failover, and an empty answer is a failure', async () => {
  const repo = makeRepo('agy-error-repo');
  const base = { conversation_id: '', status: 'ERROR', response: '' };
  const classify = async (name, result) => {
    process.env.FAKE_AGY_RESULT = JSON.stringify(result);
    try {
      const { run } = await relayAgy(name, repo);
      assert.equal(run.result.status, 'failed', name);
      const details = failureDetails(run.result, 'relay', run.result.error, 'main');
      return { error: run.result.error, eligible: isRateLimitedFailoverEligible({ result: run.result, failure: 'relay', failureDetails: details }) };
    } finally { delete process.env.FAKE_AGY_RESULT; }
  };
  assert.equal((await classify('quota-text', { ...base, error: 'quota exceeded for this model' })).eligible, true);
  assert.equal((await classify('quota-object', { ...base, error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'try again later' } })).eligible, true);
  const model = await classify('bad-model', { ...base, error: 'invalid model selection (--model "nope"): model nope is not recognized' });
  assert.equal(model.eligible, false);
  assert.match(model.error, /agy returned status ERROR: invalid model selection/);
  const empty = await classify('empty', { ...base, status: 'SUCCESS', denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] });
  assert.equal(empty.eligible, false);
  assert.match(empty.error, /empty response; denied actions: read_file$/);
});

test('Antigravity refuses a checkout whose own hooks, MCP servers or plugins it would start', async () => {
  const repo = makeRepo('agy-hooks-repo');
  const nested = path.join(repo, 'pkg', 'src');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(path.join(repo, '.agents', 'skills'), { recursive: true });
  assert.equal((await relayAgy('skills-only', nested)).run.result.status, 'completed', 'skills start nothing');
  for (const rel of ['.agents/hooks.json', '_agent/mcp_config.json', 'pkg/.agent/plugins/p/plugin.json']) {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    await assert.rejects(relayAgy('refused', nested), /agy refused: .*no way to turn them off/, rel);
    fs.rmSync(file);
    if (rel.includes('plugins')) fs.rmSync(path.join(repo, 'pkg/.agent'), { recursive: true });
  }

  const broken = path.join(scratch, 'agy-broken-repo');
  fs.mkdirSync(path.join(broken, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(broken, '.agents'));
  fs.writeFileSync(path.join(broken, '.agents/hooks.json'), '{}');
  assert.deepEqual(agyWorkspaceLaunchers(path.join(broken, 'pkg')), [], 'agy reads nothing above cwd outside a repository');
  fs.writeFileSync(path.join(broken, '.git'), '');
  assert.equal(agyWorkspaceLaunchers(path.join(broken, 'pkg')).length, 1, 'a repository git cannot open is still searched to its root');
});
