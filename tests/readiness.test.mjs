import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { reviewerReadiness, hookEntries, mergeHooks, opencodePlugin, seatPairs } from '../skills/cross-agent-review/scripts/setup.mjs';
import { makeFakeBin } from './helpers/fake-cli.mjs';
import { git, makeTmp } from './helpers/repo.mjs';

const originalEnv = { ...process.env };
const cli = fileURLToPath(new URL('../skills/cross-agent-review/scripts/debate.mjs', import.meta.url));
const nativeCfg = (cliName, extra = {}) => ({
  version: 'cross-agent-review.config.v1',
  lead: { cli: cliName },
  challenger: { cli: cliName },
  ...extra,
});
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const NEVER_CALLED = '#!/bin/sh\nprintf called > "$HOME/reviewer-called"\nexit 99\n';
let home, repo, globalFile;
/** Puts these programs on the doctor's PATH. */
const addClis = scripts => makeFakeBin(home, scripts);

beforeEach(() => {
  home = makeTmp('cross-agent-review-readiness-');
  addClis({ claude: NEVER_CALLED });
  for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|DELEGATE_|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(name)) delete process.env[name];
  Object.assign(process.env, {
    HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), DEBATE_HOME: path.join(home, 'state'),
    PATH: path.join(home, 'bin'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  });
  repo = path.join(home, 'repo'); fs.mkdirSync(repo); git(repo, 'init', '-q');
  globalFile = path.join(home, '.config/cross-agent-review/config.json');
  write(globalFile, JSON.stringify(nativeCfg('claude')));
});

afterEach(() => {
  assert.equal(fs.existsSync(path.join(home, 'reviewer-called')), false, 'readiness must not invoke reviewer CLIs');
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(home, { recursive: true, force: true });
});

const doctor = (...args) => spawnSync(process.execPath, [cli, 'setup', 'doctor', '--cwd', repo, ...args], { encoding: 'utf8' });

test('prospective global settings evaluate without writing and work on a fresh home', async () => {
  write(globalFile, JSON.stringify(nativeCfg('codex')));
  const before = fs.readFileSync(globalFile, 'utf8');
  const ready = await reviewerReadiness(repo, { globalConfig: nativeCfg('claude'), seats: ['codex'] });
  assert.equal(ready.ok, true, JSON.stringify(ready.checks));
  assert.equal(ready.lanes['review-main'].implementer, 'claude');
  assert.equal(fs.readFileSync(globalFile, 'utf8'), before);
  fs.rmSync(globalFile);
  assert.equal((await reviewerReadiness(repo, { globalConfig: nativeCfg('claude'), seats: ['codex'] })).ok, true);
  assert.equal(fs.existsSync(globalFile), false, 'a fresh installation can check its settings before creating the config');
});

test('doctor checks the plan lane and hooks of the selected host, or of every host, and fails on a missing reviewer', () => {
  const config = nativeCfg('claude', { lanes: { 'plan-main-codex': { cli: 'codex' } } });
  write(globalFile, JSON.stringify(config));
  const result = doctor('--agent', 'claude');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /✓ reviewer CLIs: claude/);
  assert.match(result.stdout, /supported.*diversity/);
  assert.match(result.stdout, /hooks claude:/);
  assert.doesNotMatch(result.stdout, /hooks (codex|cursor|opencode):|lane plan-main-codex:|seat codex:/);
  assert.match(result.stdout, /sign-in: unverified/);
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  const all = doctor();
  assert.equal(all.status, 1, 'without --agent, every agent on this computer is checked, so Codex and its missing reviewer count');
  assert.match(all.stdout, /✓ reviewer CLIs: claude\n/);
  assert.match(all.stdout, /✗ lane plan-main-codex: codex .*codex is not on PATH/);
  const invalid = doctor('--agent', 'unknown');
  assert.equal(invalid.status, 2);
  assert.match(invalid.stdout, /--agent must be/);
});

test('doctor names the mode, and needs only the reviewers that the mode uses', () => {
  fs.mkdirSync(path.join(home, '.claude'));
  const check = (config) => {
    write(globalFile, JSON.stringify({ version: nativeCfg('claude').version, lead: { cli: 'claude' }, challenger: { cli: 'codex' }, ...config }));
    const { status, stdout } = doctor();
    return { status, stdout, lanes: [...stdout.matchAll(/^. lane (\S+):/gm)].map(match => match[1]) };
  };
  const single = check({ mode: 'single', judge: { cli: 'codex', model: 'third' } });
  assert.equal(single.status, 0, single.stdout);
  assert.deepEqual(single.lanes, ['plan-debate', 'review-main']);
  assert.match(single.stdout, /✓ config: .*config\.json \(one reviewer\)/);
  assert.match(single.stdout, /seat claude: plan reviewer claude \(the seat's own CLI/);
  assert.match(single.stdout, /! code pairing: When you work in Claude Code, it reviews its own work, in a separate session\./);

  const pair = check({});
  assert.equal(pair.status, 1);
  assert.match(pair.stdout, /config: .*\(two reviewers\)[^]*✗ lane review-debate: codex .*not on PATH/);

  addClis({ claude: NEVER_CALLED, codex: NEVER_CALLED });
  const judge = check({ judge: { cli: 'agy' } });
  assert.equal(judge.status, 1);
  assert.match(judge.stdout, /config: .*\(two reviewers and a judge\)[^]*✗ lane review-final: agy .*not on PATH/);
  const same = check({ lanes: { 'review-final': { cli: 'codex' } } });
  assert.equal(same.status, 0, same.stdout);
  assert.match(same.stdout, /! code pairing: The judge uses the same model as the Challenger/);
});

test('doctor reports Git default, legacy skill warning, and Codex manual settings without parsing TOML', () => {
  write(path.join(home, '.codex/config.toml'), 'deliberately invalid TOML');
  fs.mkdirSync(path.join(home, '.agents/skills/debate'), { recursive: true });
  let result = doctor('--agent', 'codex');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /! legacy skill:/);
  assert.match(result.stdout, /automatic reviews: on: Git default/);
  assert.match(result.stdout, /does not parse config.toml\. /);
  assert.doesNotMatch(result.stdout, /native trust/);
  assert.match(result.stdout, /features.hooks = true.*sandbox_workspace_write.writable_roots/);
  assert.ok(result.stdout.includes(process.env.DEBATE_HOME));
  git(repo, 'config', '--local', 'debate.enabled', 'true');
  result = doctor('--agent', 'codex');
  assert.match(result.stdout, /automatic reviews: on: explicitly enabled/);
  git(repo, 'config', '--local', 'debate.enabled', 'false');
  assert.match(doctor('--agent', 'codex').stdout, /automatic reviews: off: explicit project opt-out/);
  result = doctor('--agent', 'codex', '--cwd', home);
  assert.match(result.stdout, /automatic reviews: off: not a Git repository/);
});

test('doctor run from the shared install finds Codex hooks written for the catalog path and reports an untrusted one', () => {
  const codexHome = path.join(home, '.codex');
  process.env.CODEX_HOME = codexHome;
  write(globalFile, JSON.stringify(nativeCfg('codex')));
  const entries = hookEntries('codex', path.join(codexHome, 'skills/cross-agent-review/scripts/debate.mjs'));
  write(entries.file, JSON.stringify(mergeHooks('codex', {}, entries)));
  const hooks = Object.values(entries.events).flat().map(({ command }, i) => ({
    key: `${entries.file}:${i}`, command, source: 'user', currentHash: `sha256:${i}`, trustStatus: i ? 'trusted' : 'untrusted',
  }));
  hooks.push({ key: 'other', command: 'echo other', source: 'user', trustStatus: 'untrusted' });
  addClis({ codex: `#!${process.execPath}
const fs = require('node:fs');
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (let end; (end = buffer.indexOf('\\n')) >= 0; buffer = buffer.slice(end + 1)) {
    const message = JSON.parse(buffer.slice(0, end));
    if (message.method === 'initialize') console.log(JSON.stringify({ id: message.id, result: {} }));
    else if (message.method === 'hooks/list') console.log(JSON.stringify({ id: message.id, result: { data: [{ hooks: ${JSON.stringify(hooks)} }] } }));
    else if (message.method !== 'initialized') fs.writeFileSync(${JSON.stringify(path.join(home, 'unexpected-call'))}, message.method);
  }
});
` });
  const result = doctor('--agent', 'codex');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /✓ hooks codex: definition marker found/);
  assert.ok(result.stdout.includes(`! codex hook trust: ${entries.file}:0 (untrusted); rerun the installer or run /hooks in Codex`), result.stdout);
  assert.equal(fs.existsSync(path.join(home, 'unexpected-call')), false, 'doctor must stay read-only');
});

test('readiness and pairing use the second plan seat override', async () => {
  const config = nativeCfg('claude', { lanes: { 'plan-debate-codex': { cli: 'codex', model: 'gpt-6-astra', effort: 'xhigh' } } });
  write(globalFile, JSON.stringify(config));
  const ready = await reviewerReadiness(repo, { seats: ['codex'] });
  assert.ok(ready.checks.some(check => check.lane === 'plan-debate-codex'));
  assert.ok(!ready.checks.some(check => check.lane === 'plan-debate'));
  assert.match(seatPairs(ready.lanes, ['codex'])[0], /plan reviewers claude and codex/);
  assert.ok((await reviewerReadiness(repo, { seats: ['claude'] })).checks.some(check => check.lane === 'plan-debate'));
});

test('optional judge diagnostics warn without changing mandatory readiness or installer gating', async () => {
  for (const entry of [null, { cli: 'opencode', model: 'provider/model', variant: 'high' }]) {
    const config = nativeCfg('claude', entry ? { lanes: { 'plan-judge': entry } } : {});
    write(globalFile, JSON.stringify(config));
    const ready = await reviewerReadiness(repo, { globalConfig: config });
    assert.equal(ready.ok, true); assert.equal(ready.optionalChecks[0].ok, false);
    assert.equal(ready.checks.some(c => c.lane === 'plan-judge'), false);
    const result = doctor('--agent', 'claude');
    assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /! optional lane plan-judge:/);
  }
  const config = nativeCfg('claude', { lanes: { 'plan-judge': { cli: 'opencode' } } });
  write(globalFile, JSON.stringify(config));
  assert.equal((await reviewerReadiness(repo)).ok, false, 'malformed optional entry still invalidates the config document');
});

test('doctor warns when the OpenCode plugin has the wrong shape or predates a gate, and when OpenCode itself does', () => {
  const plugin = path.join(home, '.config/opencode/plugins/debate.js');
  const [v1, v2] = [1, 2].map(major => opencodePlugin(cli, major));
  for (const [version, text, row] of [
    ['opencode v2.2.1', v2, null], ['opencode v2.10.0', v2, null],
    ['opencode v2.4.4', v1, /plugin shape: .*uses the OpenCode 1\.x plugin API but opencode 2\.x is installed/],
    ['1.17.13', v2, /plugin shape: .*uses the OpenCode 2\.x plugin API but opencode 1\.x is installed/],
    ['opencode v2.6.6', v2.replaceAll('session.idle', 'removed'), /plugin: .*predates the plan and code gates; .*setup hooks --agent opencode --write/],
    ['opencode v2.6.6', v2.replaceAll('promptText', 'other'), /plugin: .*cannot recognise reviewers your agent starts/],
    ['opencode v2.2.0', v2, /version: 2\.2\.0: Git commit\/push gate only on this version; plan and code gates need OpenCode 2\.2\.1 or later/],
    ['1.17.13', v1, /version: 1\.17\.13: Git commit\/push gate only/],
  ]) {
    addClis({ opencode: `#!/bin/sh\necho '${version}'\n` });
    write(plugin, text);
    const { stdout } = doctor('--agent', 'opencode'), warnings = stdout.match(/^! opencode .*$/gm) ?? [];
    assert.match(stdout, /✓ hooks opencode: definition marker found/);
    assert.equal(warnings.length, row ? 1 : 0, `${version}:\n${stdout}`);
    if (row) assert.match(warnings[0], row);
  }
});

test('doctor checks that each OpenCode lane model reaches an isolated reviewer keeping the configured plugins', () => {
  const provider = path.join(home, '.config/opencode/plugins/provider.js');
  write(provider, 'export default { id: "provider" };\n');
  addClis({ opencode: `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
if (process.argv.includes('--version')) { console.log(process.env.FAKE_VERSION); process.exit(0); }
if (process.argv[2] !== 'models' || !process.argv.includes('--standalone') || process.env.OPENCODE_DISABLE_PROJECT_CONFIG !== '1') process.exit(3);
console.log('openai/gpt-test');
if (fs.existsSync(path.join(process.env.OPENCODE_CONFIG_DIR, 'plugins', 'provider.js'))) console.log('plug/model-a');
` });
  const check = (settings, version = 'opencode v2.4.4') => {
    if (settings) write(globalFile, typeof settings === 'string' ? settings : JSON.stringify(nativeCfg('claude', settings)));
    process.env.FAKE_VERSION = version;
    return doctor('--agent', 'claude');
  };
  const lanes = { 'review-debate': { cli: 'opencode', model: 'plug/model-a' } };
  const literal = provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  let { stdout: out, status } = check({ lanes });
  assert.match(out, /✓ opencode isolation: reviewers run on a private server keeping no plugins/);
  assert.match(out, new RegExp(`✗ isolated plug/model-a: not available to an isolated reviewer\\..*${literal}`));

  out = check({ lanes, opencodeKeepPlugins: [provider] }).stdout;
  assert.match(out, new RegExp(`✓ opencode isolation: reviewers run on a private server keeping ${literal}`));
  assert.doesNotMatch(out, /isolated plug\/model-a/);
  assert.match(check(null, '1.17.13').stdout, /! opencode isolation: not isolated: opencode 1 has no private server/);

  ({ stdout: out, status } = check({
    lanes: { 'review-debate': { cli: 'opencode', model: 'plug/model-a#high' }, 'plan-judge': { cli: 'opencode', model: 'other/judge' } }, opencodeKeepPlugins: [provider],
  }));
  assert.doesNotMatch(out, /isolated plug\/model-a/);
  assert.match(out, /! isolated other\/judge: not available to an isolated reviewer/);
  assert.equal(status, 0, out);

  ({ stdout: out, status } = check({ lanes: { 'plan-judge': lanes['review-debate'] }, opencodeKeepPlugins: [path.join(home, 'deleted.js')] }));
  assert.match(out, /! opencode isolation: .*deleted\.js/);
  assert.equal(status, 0, out);

  const twin = path.join(home, 'twin', path.basename(provider));
  write(twin, fs.readFileSync(provider, 'utf8'));
  for (const [keep, error] of [[[provider, twin], /two kept plugins are called/], [[path.basename(provider)], /needs an absolute path/]]) {
    ({ stdout: out, status } = check({ lanes, opencodeKeepPlugins: keep }));
    assert.match(out, new RegExp(`✗ opencode isolation: .*${error.source}.*refuse to start`));
    assert.notEqual(status, 0, out);
  }

  assert.match(check('{ not json').stdout, /✗ lane configuration: .*config\.json: invalid JSON/);
});

test('doctor accepts an agy reviewer and warns where the repository would make agy refuse plan reviews', () => {
  addClis({ agy: NEVER_CALLED });
  write(globalFile, JSON.stringify({ version: 'cross-agent-review.config.v1', lead: { cli: 'claude' }, challenger: { cli: 'agy', effort: 'high' } }));
  let out = doctor('--agent', 'claude').stdout;
  assert.match(out, /✓ lane review-debate: agy \(CLI default model\) effort=high/);
  assert.match(out, /✓ agy isolation: reviewers use their own config/);
  write(path.join(repo, '.agents/hooks.json'), '{}');
  out = doctor('--agent', 'claude').stdout;
  assert.match(out, /! agy isolation: agy refuses plan and judge reviews here: it would run .*\.agents\/hooks\.json/);
});

test('doctor explains native reviewers: no CLI needed, but a fallback for GitHub PR reviews', () => {
  const lead = { cli: 'native', provider: 'cursor', model: 'composer' };
  const configure = (extra, options) => write(globalFile, JSON.stringify({ version: 'cross-agent-review.config.v1', lead, challenger: { cli: 'claude' }, ...extra, ...(options ? { options } : {}) }));
  configure({}, { nativeReviewers: true });
  let { stdout: out, status } = doctor('--agent', 'claude');
  assert.equal(status, 0, out);
  assert.match(out, /✓ lane review-main: native cursor composer/);
  assert.match(out, /✓ native reviewers: on: inside T3 Code.* your agent starts the reviewers itself/);
  assert.match(out, /! GitHub PR reviews: cannot run: review-main has only native reviewers/);
  configure({ lead: { ...lead, fallbacks: [{ cli: 'claude' }] } });
  out = doctor('--agent', 'claude').stdout;
  assert.doesNotMatch(out, /GitHub PR reviews|native reviewers:/);
  configure({ challenger: { ...lead, provider: 'amp' } });
  fs.rmSync(path.join(home, 'bin/claude'));
  ({ stdout: out, status } = doctor('--agent', 'claude'));
  assert.match(out, /! reviewer CLIs: none on PATH; your agent starts every reviewer itself/);
  assert.match(out, /plan reviewers amp and cursor/);
  assert.match(out, /review-main, review-debate have only native reviewers/);
  assert.equal(status, 0, out);
});

test('setup reviewers has nothing to add when the agent starts every reviewer, even without a reviewer CLI', () => {
  fs.rmSync(path.join(home, 'bin/claude'));
  const lead = { cli: 'native', provider: 'cursor', model: 'composer' };
  const reviewers = () => spawnSync(process.execPath, [cli, 'setup', 'reviewers'], { encoding: 'utf8' });
  write(globalFile, JSON.stringify({ version: 'cross-agent-review.config.v1', lead, challenger: { ...lead, provider: 'amp' } }));
  let r = reviewers();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /already configured; nothing to add/);
  // Reviewers that need a CLI cannot run here, whether they are configured or still to be added.
  for (const roles of [{ lead }, { lead: { cli: 'claude' }, challenger: { cli: 'codex' } }, { lead, challenger: { cli: 'codex' } }]) {
    write(globalFile, JSON.stringify({ version: 'cross-agent-review.config.v1', ...roles }));
    r = reviewers();
    assert.notEqual(r.status, 0, JSON.stringify(roles));
    assert.match(r.stdout + r.stderr, /no reviewer CLI found on PATH/);
  }
});

test('doctor does not take hooks that still run the folder of before 1.0 for working ones', () => {
  const settings = path.join(home, '.claude/settings.json');
  const command = folder => `node "${home}/.claude/skills/${folder}/scripts/debate.mjs" hook claude Stop`;
  write(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: command('cross-debate') }] }] } }));
  const old = doctor('--agent', 'claude').stdout;
  assert.match(old, /! hooks claude: .*still run cross-debate.*setup hooks --agent claude --write/);
  assert.doesNotMatch(old, /✓ hooks claude/);
  write(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: command('cross-agent-review') }] }] } }));
  assert.match(doctor('--agent', 'claude').stdout, /✓ hooks claude: definition marker found/);
});
