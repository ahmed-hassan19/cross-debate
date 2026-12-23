import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { parse } from '@rainbowatcher/toml-edit-js';
import { install, prepareInstall, applyInstall, mergeCodex } from '../bin/cross-agent-review.mjs';
import { proposeDefaultConfig } from '../skills/cross-agent-review/scripts/setup.mjs';
import { shellQuote, resetOpencodeMajor } from '../skills/cross-agent-review/scripts/lib/common.mjs';

const originalEnv = { ...process.env };
const git = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
const [scriptTool, sttyTool, catTool] = ['script', 'stty', 'cat'].map(tool => spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim());
const nativeCfg = {
  version: 'cross-agent-review.config.v1',
  lead: { cli: 'claude' },
  challenger: { cli: 'codex' },
  lanes: { docs: { cli: 'claude', model: 'sonnet' } },
};
let home, target, config, settings, hooks, toml;
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const plan = (extra = {}) => prepareInstall({ hosts: ['claude', 'codex'], config: nativeCfg, cwd: home, ...extra });

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cross-agent-review-installer-')));
  for (const key of Object.keys(process.env)) if (/^(GIT_|DEBATE|DELEGATE_|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    XDG_CONFIG_HOME: path.join(home, '.config'), DEBATE_HOME: path.join(home, 'state'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', PATH: path.join(home, 'bin'),
  });
  for (const cli of ['claude', 'codex']) {
    write(path.join(home, 'bin', cli), '#!/bin/sh\ncase "$*" in app-server*|*--no-session-persistence*) ;; *) printf called > "$HOME/cli-called" ;; esac\nexit 99\n');
    fs.chmodSync(path.join(home, 'bin', cli), 0o755);
  }
  fs.symlinkSync(git, path.join(home, 'bin', 'git'));
  target = path.join(home, '.agents/skills/cross-agent-review');
  config = path.join(home, '.config/cross-agent-review/config.json');
  settings = path.join(home, '.claude/settings.json'); hooks = path.join(home, '.codex/hooks.json');
  toml = path.join(home, '.codex/config.toml');
});
afterEach(() => {
  assert.equal(fs.existsSync(path.join(home, 'cli-called')), false, 'installer must not call reviewer CLIs');
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(home, { recursive: true, force: true });
});

test('cancelling at the Apply prompt leaves the fresh home untouched', async () => {
  let cancelled = '', confirms = 0;
  const ui = {
    intro() {}, note() {}, outro() {}, log: { info() {} }, isCancel: () => false,
    multiselect: async () => ['claude', 'codex'], select: async () => 'default', confirm: async () => { confirms++; return false; },
    cancel: message => { cancelled = message; },
  };
  assert.equal(await install(ui, home), 0);
  assert.equal(confirms, 1, 'Apply is the only confirmation; there is no project enrollment prompt');
  assert.match(cancelled, /Cancelled/);
  assert.deepEqual(fs.readdirSync(home), ['bin']);
});

test('installer summary explains default-on usage and preserves an existing project opt-out', async () => {
  assert.equal(spawnSync(git, ['init', '-q', home]).status, 0);
  assert.equal(spawnSync(git, ['-C', home, 'config', '--local', 'debate.enabled', 'false']).status, 0);
  const notes = {};
  const ui = {
    intro() {}, outro() {}, log: { info() {} }, isCancel: () => false,
    note: (text, title) => { notes[title] = text; }, multiselect: async () => ['claude', 'codex'], select: async () => 'default',
    confirm: async () => true, cancel: message => assert.fail(message),
  };
  assert.equal(await install(ui, home), 0);
  assert.match(notes['Ready to install'], /Automatic reviews run in every Git project by default and consume reviewer-provider usage/);
  assert.match(notes['Ready to install'], /explicit opt-out/);
  assert.match(notes['Ready to install'], /You can turn reviews off for any project after installing/);
  const lines = notes.Next.split('\n');
  const enable = lines.findIndex(line => line.includes('scope enable --cwd'));
  const disable = lines.findIndex(line => line.includes('scope disable --cwd'));
  assert.ok(enable >= 0 && enable < disable, 'an opted-out project sees how to turn reviews back on first');
  assert.equal(spawnSync(git, ['-C', home, 'config', '--local', '--get', 'debate.enabled'], { encoding: 'utf8' }).stdout.trim(), 'false');
});

test('install merges settings and comments; repeat installation preserves hooks and Git default without leaving delegate files', () => {
  const unrelated = { hooks: [{ type: 'command', command: 'other-tool' }] };
  write(settings, JSON.stringify({ theme: 'dark', hooks: { Stop: [unrelated] }, permissions: { allow: ['Bash(git status)'], deny: ['Read(secret)'] } }));
  write(hooks, JSON.stringify({ hooks: { Stop: [unrelated] } }));
  write(config, JSON.stringify(nativeCfg));
  write(toml, '# user config\nmodel = "chosen"\n[features]\nother = true\nhooks = false # hook preference\n[sandbox_workspace_write]\nwritable_roots = ["/work"] # existing roots\n');
  assert.equal(spawnSync(git, ['init', '-q', home]).status, 0);
  applyInstall(plan());
  const version = JSON.parse(read(path.resolve('package.json'))).version;
  assert.equal(read(path.join(target, 'VERSION')).trim(), version);
  const installedVersion = spawnSync(process.execPath, [path.join(target, 'scripts/debate.mjs'), '--version'], { encoding: 'utf8' });
  assert.equal(installedVersion.status, 0, installedVersion.stderr);
  assert.equal(installedVersion.stdout.trim(), `cross-agent-review ${version}`);
  assert.equal(json(settings).theme, 'dark');
  assert.deepEqual(json(settings).permissions.deny, ['Read(secret)']);
  assert.ok(json(settings).permissions.allow.includes('Bash(git status)'));
  for (const file of [settings, hooks]) assert.deepEqual(json(file).hooks.Stop[0], unrelated);
  assert.deepEqual(json(config).lanes.docs, nativeCfg.lanes.docs);
  assert.equal(fs.existsSync(path.join(home, '.config/delegate-skills/config.json')), false);
  const parsed = parse(read(toml));
  assert.equal(parsed.model, 'chosen'); assert.deepEqual(parsed.features, { other: true, hooks: true });
  assert.deepEqual(parsed.sandbox_workspace_write.writable_roots, ['/work', process.env.DEBATE_HOME]);
  for (const comment of ['# user config', '# hook preference', '# existing roots']) assert.ok(read(toml).includes(comment));
  const first = [settings, hooks, toml].map(read);
  const again = plan(); applyInstall(again);
  assert.deepEqual([settings, hooks, toml].map(read), first);
  assert.equal(spawnSync(git, ['-C', home, 'config', '--local', '--get', 'debate.enabled'], { encoding: 'utf8' }).status, 1);
});

test('command help works before installation without changing settings or calling reviewers', () => {
  const entrypoint = path.resolve('bin/cross-agent-review.mjs');
  for (const command of ['install', 'plan', 'code', 'review', 'scope', 'stats', 'setup']) {
    for (const flag of ['--help', '-h']) {
      const result = spawnSync(process.execPath, [entrypoint, command, flag], { encoding: 'utf8', timeout: 5000 });
      assert.equal(result.status, 0, `${command} ${flag}: ${result.stderr}`);
      assert.ok(result.stdout.trim(), `${command} ${flag} must show help`);
    }
  }
  assert.deepEqual(fs.readdirSync(home), ['bin']);
  const command = spawnSync(process.execPath, [entrypoint, 'scope', 'status'], { encoding: 'utf8' });
  assert.equal(command.status, 1);
  assert.match(command.stderr, /Install first/);
});

test('version works before installation and distinguishes an older installed skill', () => {
  const args = [path.resolve('bin/cross-agent-review.mjs'), '--version'];
  const fresh = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /^cross-agent-review \d+\.\d+\.\d+\n$/);
  write(path.join(target, 'SKILL.md'), 'name: cross-agent-review');
  write(path.join(target, 'VERSION'), '0.0.1\n');
  const older = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(older.status, 0, older.stderr);
  assert.match(older.stdout, /Installed skill: 0\.0\.1/);
});

for (const format of ['JSON', 'TOML']) test(`malformed ${format} is rejected before installation writes`, () => {
  const file = format === 'JSON' ? settings : toml;
  write(file, format === 'JSON' ? '{bad json' : '[features\nhooks = true');
  const before = read(file);
  assert.throws(() => plan());
  assert.equal(read(file), before); assert.equal(fs.existsSync(target), false); assert.equal(fs.existsSync(config), false);
});

test('a shared catalog parent stays linked and is installed only once', () => {
  const shared = path.dirname(target); const claudeSkills = path.join(home, '.claude/skills');
  fs.mkdirSync(shared, { recursive: true }); fs.mkdirSync(path.dirname(claudeSkills), { recursive: true });
  fs.symlinkSync(shared, claudeSkills);
  applyInstall(plan()); applyInstall(plan());
  assert.equal(fs.readlinkSync(claudeSkills), shared);
  assert.equal(fs.lstatSync(target).isDirectory(), true);
  assert.equal(fs.realpathSync(path.join(claudeSkills, 'cross-agent-review')), target);
});

test('reviewer settings changed during the wizard are not overwritten', async () => {
  write(config, JSON.stringify(nativeCfg)); let failure = ''; const changed = JSON.stringify({ version: 'cross-agent-review.config.v1' });
  const ui = {
    intro() {}, note() {}, isCancel: () => false, multiselect: async () => ['claude'],
    select: async () => { write(config, changed); return 'default'; },
    confirm: async () => assert.fail('changed settings must be rejected before Apply'),
    cancel: message => { failure = message; },
  };
  assert.equal(await install(ui, home), 1); assert.match(failure, /Reviewer settings changed/);
  assert.equal(read(config), changed); assert.equal(fs.existsSync(target), false);
});

test('the summary shows a Lead reviewer plan lane that differs from its code lane', async () => {
  const global = structuredClone(nativeCfg);
  global.lanes['plan-debate'] = { cli: 'claude', model: 'opus', effort: 'high' };
  write(config, JSON.stringify(global));
  const notes = {};
  const ui = {
    intro() {}, outro() {}, log: { info() {} }, isCancel: () => false,
    note: (text, title) => { notes[title] = text; }, multiselect: async () => ['claude'], select: async () => 'default',
    confirm: async () => false, cancel() {},
  };
  assert.equal(await install(ui, home), 0);
  assert.match(notes['Ready to install'], /^Lead reviewer: claude \/ CLI default model \(plans: claude \/ opus \/ high\)$/m);
  assert.match(notes['Ready to install'], /^Challenger: {4}codex \/ CLI default model$/m);
  assert.doesNotMatch(notes['Ready to install'], /→|same model/);
});

for (const [name, setup, expected] of [
  ['a fresh install with two CLIs', () => {}, /^Use claude \+ codex with their default models\. Claude Code leads, Codex challenges\.$/],
  ['a fresh install with one CLI', () => fs.rmSync(path.join(home, 'bin/claude')), /^Use codex for both roles \(works, but two model families catch more\)\.$/],
  ['existing reviewer settings', () => write(config, JSON.stringify(nativeCfg)), /^Keep my current reviewers$/],
]) test(`the default reviewer option describes ${name}`, async () => {
  setup();
  let label;
  const ui = {
    intro() {}, note() {}, outro() {}, log: { info() {} }, isCancel: () => false, multiselect: async () => ['claude'],
    select: async ({ options }) => { label = options[0].label; return 'default'; }, confirm: async () => false, cancel() {},
  };
  assert.equal(await install(ui, home), 0);
  assert.match(label, expected);
});

test('custom prompts name each role, give tier advice, and recommend no OpenCode variant level', async () => {
  write(path.join(home, 'bin/opencode'), '#!/bin/sh\nprintf called > "$HOME/cli-called"\nexit 99\n');
  fs.chmodSync(path.join(home, 'bin/opencode'), 0o755);
  const selections = ['custom', 'claude', 'default', 'opencode', 'same'];
  const answers = ['high', 'provider/model', ''];
  const selects = [], texts = [];
  const ui = {
    intro() {}, note() {}, outro() {}, log: { info() {} }, isCancel: () => false,
    multiselect: async () => ['claude'], confirm: async () => true, cancel: message => assert.fail(message),
    select: async ({ message }) => { selects.push(message); return selections.shift(); },
    text: async options => { texts.push(options.message); const value = answers.shift(); assert.equal(options.validate(value), undefined); return value; },
  };
  assert.equal(await install(ui, home), 0);
  assert.deepEqual(selects.slice(1), [
    'Plan review · Lead reviewer: which CLI? Your most capable, deep-thinking model works best here.',
    'Plan review · Lead reviewer model',
    'Plan review · Challenger: which CLI? A different model family from the Lead works best here.',
    'Code reviews: use the same reviewers as plans?',
  ]);
  assert.deepEqual(texts, [
    'Plan review · Lead reviewer effort: low, medium, high, xhigh, max, or ultracode (high recommended; Enter for the CLI default)',
    'Plan review · Challenger model: OpenCode provider/model',
    'Plan review · Challenger variant: a provider-specific name from your OpenCode config (Enter for the default)',
  ]);
  assert.deepEqual(json(config).lead, { cli: 'claude', effort: 'high' });
  assert.deepEqual(json(config).challenger, { cli: 'opencode', model: 'provider/model' });
});

test('Antigravity installs as an experimental host without a second skill link, and as a reviewer only fills in when fewer than two others are installed', async () => {
  write(path.join(home, 'bin/agy'), '#!/bin/sh\nprintf "gemini-x-low\\tX (Low)\\ngemini-x-high\\tX (High)\\ngemini-y\\tY\\n"\n');
  fs.chmodSync(path.join(home, 'bin/agy'), 0o755);
  let hosts, clis, efforts;
  const wizard = choice => ({
    intro() {}, note() {}, outro() {}, log: { info() {} }, isCancel: () => false, confirm: async () => true, cancel() {},
    multiselect: async ({ options }) => { hosts = options.map(option => option.label); return ['agy']; },
    select: async ({ message, options }) => {
      if (message.includes('which CLI')) { clis = options; return 'agy'; }
      if (message.endsWith('reviewer model')) return 'gemini-x';
      if (message.endsWith('Challenger model')) return 'gemini-y';
      return choice === 'custom' && message.startsWith('Who should') ? 'custom' : options[0].value;
    },
    text: async options => { efforts.push(options.message); assert.equal(options.validate('xhigh'), 'gemini-x supports low or high'); assert.equal(options.validate('high'), undefined); return 'high'; },
  });
  efforts = [];
  assert.deepEqual(proposeDefaultConfig(['claude', 'codex', 'agy']).config.challenger, { cli: 'codex' });
  assert.deepEqual(proposeDefaultConfig(['claude', 'agy']).config.challenger, { cli: 'agy' });
  assert.equal(await install(wizard('custom'), home), 0);
  assert.ok(hosts.includes('Antigravity (experimental)'));
  assert.match(json(path.join(home, '.gemini/config/hooks.json'))['cross-agent-review'].Stop[0].command, /\.agents\/skills\/cross-agent-review\/scripts\/debate\.mjs" hook agy Stop$/);
  assert.equal(fs.existsSync(path.join(home, '.gemini/config/skills')), false);
  assert.deepEqual(clis.map(option => option.label), ['Claude Code', 'Codex', 'Antigravity']);
  assert.deepEqual(json(config).lead, { cli: 'agy', model: 'gemini-x', effort: 'high' });
  assert.deepEqual(json(config).challenger, { cli: 'agy', model: 'gemini-y' });
  assert.equal(efforts.length, 1, 'gemini-y takes no effort, so none is asked');
});

test('custom reviewers validate model input and persist models and reasoning effort', async () => {
  const selections = ['custom', 'codex', 'other', 'claude', 'other', 'same'];
  const answers = ['example-codex', 'high', 'example-claude', 'medium'];
  const texts = [];
  const ui = {
    intro() {}, note() {}, outro() {}, log: { info() {} }, isCancel: () => false,
    multiselect: async () => ['codex'], select: async () => selections.shift(), confirm: async () => true,
    text: async options => {
      texts.push(options.message);
      if (options.message.includes('model')) assert.ok(options.validate('invalid model with spaces'));
      const value = answers.shift(); assert.equal(options.validate(value), undefined); return value;
    }, cancel: message => assert.fail(message),
  };
  assert.equal(await install(ui, home), 0);
  assert.deepEqual(json(config).lead, { cli: 'codex', model: 'example-codex', effort: 'high' });
  assert.deepEqual(json(config).challenger, { cli: 'claude', model: 'example-claude', effort: 'medium' });
  assert.ok(texts.includes('Plan review · Lead reviewer effort: for example low, medium, high, or xhigh (high recommended; Enter for the CLI default)'));
  assert.ok(texts.includes('Plan review · Challenger effort: low, medium, high, xhigh, max, or ultracode (medium or high recommended; Enter for the CLI default)'));
});

test('custom code reviewers can differ from plan reviewers and preserve existing options', async () => {
  write(config, JSON.stringify({ version: 'cross-agent-review.config.v1', options: { reviewContextIndex: false } }));
  const selections = ['custom', 'codex', 'other', 'claude', 'other', 'separate', 'codex', 'other', 'claude', 'other'];
  const answers = ['plan-codex', 'high', 'plan-claude', 'high', 'code-codex', 'low', 'code-claude', 'medium'];
  const initials = [];
  const ui = {
    intro() {}, note() {}, outro() {}, log: { info() {} }, isCancel: () => false,
    multiselect: async () => ['codex'], confirm: async () => true, cancel: message => assert.fail(message),
    select: async ({ message, initialValue }) => { if (message.startsWith('Code review ·') && message.includes('which CLI')) initials.push(initialValue); return selections.shift(); },
    text: async () => answers.shift(),
  };
  assert.equal(await install(ui, home), 0);
  const saved = json(config);
  assert.deepEqual(initials, ['codex', 'claude'], 'code CLI prompts default to the plan choices');
  assert.deepEqual(saved.lead, { cli: 'codex', model: 'code-codex', effort: 'low' });
  assert.deepEqual(saved.challenger, { cli: 'claude', model: 'code-claude', effort: 'medium' });
  assert.deepEqual(saved.lanes['plan-debate'], { cli: 'codex', model: 'plan-codex', effort: 'high' });
  assert.deepEqual(saved.lanes['plan-main'], { cli: 'claude', model: 'plan-claude', effort: 'high' });
  assert.deepEqual(saved.options, { reviewContextIndex: false });
});

for (const host of ['claude', 'codex', 'cursor', 'opencode', 'agy']) test(`${host} wizard explains scope and usage before Apply and provides a runnable handoff`, async () => {
  assert.equal(spawnSync(git, ['init', '-q', home]).status, 0);
  const notes = [];
  const ui = {
    intro() {}, outro() {}, log: { info() {} }, isCancel: () => false,
    multiselect: async () => [host], select: async () => 'default', note: (text, title) => notes.push({ text, title }),
    confirm: async () => { assert.match(notes.at(-1).text, /Automatic reviews run in every Git project by default and consume reviewer-provider usage/); return true; },
    cancel: message => assert.fail(message),
  };
  assert.equal(await install(ui, home), 0);
  const intro = notes.find(note => note.title === 'Meet your two reviewers').text;
  for (const phrase of ['Lead reviewer', 'Challenger', 'deep thinking']) assert.ok(intro.includes(phrase), phrase);
  assert.doesNotMatch(intro, /Reviewer 1/);
  const next = notes.find(note => note.title === 'Next').text;
  assert.ok(next.includes(`Installed cross-agent-review ${json(path.resolve('package.json')).version} for `));
  assert.match(next, /Current directory: Git repository; automatic reviews on/);
  assert.match(next, /First review prompt: Use cross-agent-review/);
  assert.match(next, /Restart your agent/);
  if (host === 'codex') assert.match(next, /In Codex, run \/hooks and trust the cross-agent-review hooks/, 'the stub codex has no app-server, so trust falls back');
  if (host === 'cursor') assert.match(next, /Cursor \(experimental\): request reviews explicitly; hooks gate Git only\./);
  else assert.match(next, /enter plan mode and describe your task\. Plan and code reviews run automatically/);
  const hostHome = host === 'opencode' ? path.join(home, '.config/opencode') : path.join(home, host === 'agy' ? '.agents' : `.${host}`);
  const installed = path.join(hostHome, 'skills/cross-agent-review/scripts/debate.mjs');
  assert.ok(next.includes(`node ${shellQuote(installed)} setup doctor --agent ${host}`));
  const result = spawnSync(process.execPath, [installed, 'setup', 'doctor', '--agent', host, '--cwd', home], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`✓ hooks ${host}: definition marker found`));
  if (host === 'codex') assert.match(result.stdout, /! codex hook trust: unverified: Codex app-server unavailable/);
});

test('another agent gets the shared skill without hooks, and is told to ask for reviews', async () => {
  const notes = {};
  const ui = {
    intro() {}, outro() {}, log: { info() {} }, isCancel: () => false, note: (text, title) => { notes[title] = text; },
    multiselect: async ({ options, initialValues }) => {
      assert.ok(!initialValues.includes('other'), 'it cannot be detected');
      assert.match(options.at(-1).label, /reads ~\/\.agents\/skills/);
      return ['other'];
    },
    select: async () => 'default', confirm: async () => true, cancel: message => assert.fail(message),
  };
  assert.equal(await install(ui, home), 0);
  assert.ok(fs.existsSync(path.join(target, 'SKILL.md')));
  for (const file of [settings, hooks, toml]) assert.equal(fs.existsSync(file), false, file);
  assert.match(notes.Next, /ask for each review/);
  assert.doesNotMatch(notes.Next, /enter plan mode/);
  // The printed check looks at this agent's own plan reviewers, and asks for no hooks.
  const [, args] = notes.Next.match(/debate\.mjs'? (setup doctor .*)$/m);
  const doctor = () => spawnSync('/bin/sh', ['-c', `"${process.execPath}" "${path.join(target, 'scripts/debate.mjs')}" ${args}`], { encoding: 'utf8' });
  let result = doctor();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /plan pairing: seat other: plan reviewers/);
  assert.doesNotMatch(result.stdout, /hooks \w+:|Codex manual check|seat claude/);
  write(config, JSON.stringify({ ...json(config), lanes: { 'plan-main-other': { cli: 'opencode', model: 'a/b' } } }));
  result = doctor();
  assert.equal(result.status, 1);
  assert.match(result.stdout, /✗ lane plan-main-other: .*opencode is not on PATH/);
});

test('the OpenCode wizard promises automatic reviews on 2.x builds with session hooks and the Git gate only on older ones', async () => {
  assert.equal(spawnSync(git, ['init', '-q', home]).status, 0);
  for (const [version, gitGateOnly] of [['1.17.13', true], ['2.2.0', true], ['2.2.1', false]]) {
    write(path.join(home, 'bin/opencode'), `#!/bin/sh\necho '${version}'\n`);
    fs.chmodSync(path.join(home, 'bin/opencode'), 0o755);
    resetOpencodeMajor();
    const notes = {};
    const ui = {
      intro() {}, outro() {}, log: { info() {} }, isCancel: () => false, note: (text, title) => { notes[title] = text; },
      multiselect: async () => ['opencode'], select: async () => 'default', confirm: async () => true, cancel: message => assert.fail(message),
    };
    assert.equal(await install(ui, home), 0);
    assert.match(notes['Ready to install'], /Hosts: OpenCode\n/);
    assert.equal(/OpenCode: request reviews explicitly; hooks gate Git only\. Plan and code gates need OpenCode 2\.2\.1 or later\./.test(notes.Next), gitGateOnly, version);
    assert.equal(/In OpenCode, enter plan mode/.test(notes.Next), !gitGateOnly, version);
  }
  resetOpencodeMajor();
});

test('fresh-home Codex install copies config.toml into a new backup root before trusting hooks', async () => {
  const notes = {}, infos = [];
  const ui = {
    intro() {}, outro() {}, log: { info: message => infos.push(message) }, isCancel: () => false,
    note: (text, title) => { notes[title] = text; }, multiselect: async () => ['codex'], select: async () => 'default',
    confirm: async () => true, cancel: message => assert.fail(message),
  };
  assert.equal(await install(ui, home), 0);
  assert.match(notes['Ready to install'], /Codex: trust the cross-agent-review hooks added here \(only those\)/);
  assert.ok(infos.includes('Trusting Codex hooks…'));
  const root = infos.find(message => message.startsWith('Backups: ')).slice('Backups: '.length);
  const backup = path.join(root, 'config.toml.pre-trust');
  assert.equal(read(backup), read(toml));
  assert.deepEqual(json(path.join(root, 'manifest.json')), [{ file: toml, backup }]);
});

test('handoff reports disabled automation and safely quotes a shell-sensitive project path', async () => {
  const repo = path.join(home, "project 'quoted' $(false) `false`");
  assert.equal(spawnSync(git, ['init', '-q', repo]).status, 0);
  write(path.join(home, 'state/off'), '');
  fs.symlinkSync(process.execPath, path.join(home, 'bin/node'));
  const notes = [];
  const ui = {
    intro() {}, outro() {}, log: { info() {} }, isCancel: () => false,
    multiselect: async () => ['claude'], select: async () => 'default', confirm: async () => true,
    note: (text, title) => notes.push({ text, title }), cancel: message => assert.fail(message),
  };
  assert.equal(await install(ui, repo), 0);
  const next = notes.find(note => note.title === 'Next').text;
  assert.match(next, /Git repository; automatic reviews off/);
  assert.doesNotMatch(next, /reviews run automatically/);
  const command = next.split('\n').find(line => line.startsWith('node '));
  const result = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /automatic reviews: on: Git default \(session off\)/);
  assert.match(next, /Automatic reviews are on by default in Git projects; existing opt-outs stay in effect/);
  const optOut = next.split('\n').find(line => line.trim().startsWith('npx ') && line.includes('scope disable --cwd'));
  assert.ok(optOut.endsWith(`--cwd ${shellQuote(repo)}`));
  const runnable = optOut.trim().replace('npx --yes cross-agent-review', `node ${shellQuote(path.resolve('bin/cross-agent-review.mjs'))}`);
  const disabled = spawnSync('/bin/sh', ['-c', runnable], { encoding: 'utf8' });
  assert.equal(disabled.status, 0, disabled.stderr);
  const state = JSON.parse(disabled.stdout);
  assert.equal(state.enabled, false); assert.equal(state.configured, false);
});

test('Codex merge handles dotted keys and inline features, rejecting unsupported inline roots', () => {
  for (const text of ['features.hooks = false\nsandbox_workspace_write.writable_roots = ["/work"]\n',
    'features = { hooks = false, other = true }\n[sandbox_workspace_write]\nwritable_roots = ["/work"]\n']) {
    const merged = mergeCodex(text, '/state'); const result = parse(merged);
    assert.equal(result.features.hooks, true);
    assert.deepEqual(result.sandbox_workspace_write.writable_roots, ['/work', '/state']);
    assert.equal(mergeCodex(merged, '/state'), merged);
  }
  assert.throws(() => mergeCodex('sandbox_workspace_write = { writable_roots = ["/work"] }\n', '/state'), /Cannot preserve this inline/);
  assert.throws(() => mergeCodex('[sandbox_workspace_write]\nwritable_roots = [42]\n', '/state'), /array of paths/);
});

test('an apply failure restores original settings and removes newly installed paths', () => {
  const original = '{"theme":"dark"}\n'; write(settings, original); write(config, JSON.stringify(nativeCfg));
  const beforeConfig = read(config); const pending = plan(); const blocker = path.join(home, 'not-a-directory');
  write(blocker, 'keep');
  pending.changes.push({ file: path.join(blocker, 'child'), kind: 'text', value: 'fail', before: '', previous: null });
  assert.throws(() => applyInstall(pending), /ENOTDIR/);
  assert.equal(read(settings), original); assert.equal(read(config), beforeConfig); assert.equal(read(blocker), 'keep');
  for (const file of [target, hooks, toml, path.join(home, '.claude/skills/cross-agent-review')]) assert.equal(fs.existsSync(file), false);
});

test('native prompt UI supports select, multiselect, text validation, confirm, and cancel', async () => {
  const { createPrompt } = await import('../skills/cross-agent-review/scripts/lib/prompt.mjs');
  const queue = ['1,2', '2', 'bad value', 'good', 'y', 'q'];
  const ui = createPrompt({ read: () => queue.shift() ?? null, write: () => {}, tty: false });
  assert.deepEqual(await ui.multiselect({ message: 'Hosts', options: [{ value: 'claude', label: 'Claude' }, { value: 'codex', label: 'Codex' }], required: true }), ['claude', 'codex']);
  assert.equal(await ui.select({ message: 'Mode', options: [{ value: 'default', label: 'Default' }, { value: 'custom', label: 'Custom' }] }), 'custom');
  assert.equal(await ui.text({ message: 'Model', validate: v => (v.includes(' ') ? 'no spaces' : undefined) }), 'good');
  assert.equal(await ui.confirm({ message: 'Apply?', initialValue: false }), true);
  assert.equal(ui.isCancel(await ui.select({ message: 'Abort', options: [{ value: 'a', label: 'A' }] })), true);
});

test('the installer offers to let the agent start reviewers only when an app that can is installed', async () => {
  let asked = [], notes = {};
  const wizard = nativeAnswer => ({
    intro() {}, outro() {}, log: { info() {} }, isCancel: () => false, note: (text, title) => { notes[title] = text; },
    multiselect: async () => ['claude'], select: async () => 'default', cancel: message => assert.fail(message),
    confirm: async ({ message }) => { asked.push(message); return message.startsWith('In ') ? nativeAnswer : true; },
  });
  assert.equal(await install(wizard(true), home), 0);
  assert.deepEqual(asked, ['Apply these changes?']);
  assert.equal(json(config).options, undefined);
  fs.mkdirSync(path.join(home, '.t3'));
  asked = [];
  assert.equal(await install(wizard(false), home), 0);
  assert.match(asked[0], /^In T3 Code, let your agent start the reviewers itself.*own settings and permissions instead of running isolated/);
  assert.equal(json(config).options, undefined, 'declining writes nothing');
  assert.equal(await install(wizard(true), home), 0);
  assert.deepEqual(json(config).options, { nativeReviewers: true });
  assert.equal(await install(wizard(false), home), 0);
  assert.deepEqual(json(config).options, { nativeReviewers: false }, 'and it can be turned off again');
});

test('a setup whose reviewers are all started by the agent installs without any reviewer CLI and says what it cannot do', async () => {
  for (const cli of ['claude', 'codex']) fs.rmSync(path.join(home, 'bin', cli));
  const lead = { cli: 'native', provider: 'cursor', model: 'composer' };
  let cancelled = null;
  const notes = {};
  const ui = {
    intro() {}, outro() {}, log: { info() {} }, isCancel: () => false, note: (text, title) => { notes[title] = text; },
    multiselect: async () => ['claude'], select: async () => assert.fail('nothing to choose from'), confirm: async () => true, cancel: message => { cancelled = message; },
  };
  assert.equal(await install(ui, home), 1);
  assert.match(cancelled, /Install and sign in to/);
  write(config, JSON.stringify({ version: 'cross-agent-review.config.v1', lead, challenger: { ...lead, provider: 'amp', model: 'smart' } }));
  assert.equal(await install(ui, home), 0);
  assert.match(notes['Ready to install'], /Lead reviewer: +native \/ cursor \/ composer/);
  assert.match(notes['Ready to install'], /GitHub PR reviews will not run: review-main, review-debate/);
  assert.deepEqual(json(config).lead, lead);
});

/** Run a command in a real terminal with the system's `script`, sending the next keys each time its output shows a cue. */
function inTerminal(command, steps) {
  // Through cat, because Node's own pipes are sockets, which the macOS version refuses as its input.
  const inside = shellQuote(command);
  const pipeline = `${catTool} | ${scriptTool} ${process.platform === 'darwin' ? `-q /dev/null /bin/sh -c ${inside}` : `-qec ${inside} /dev/null`}`;
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', pipeline], { detached: true, cwd: home, env: { ...process.env, TERM: 'xterm' } });
    let output = '', from = 0;
    const timer = setTimeout(() => { process.kill(-child.pid, 'SIGKILL'); reject(new Error(`no answer to ${JSON.stringify(steps[0])}:\n${output}`)); }, 20_000);
    child.stdout.on('data', data => {
      output += data;
      while (steps.length && output.indexOf(steps[0][0], from) >= 0) {
        from = output.length;
        child.stdin.write(steps.shift()[1]);
      }
      if (/exit \d/.test(output)) child.stdin.end();
    });
    child.on('error', reject);
    child.on('close', () => { clearTimeout(timer); resolve(output); });
  });
}

test('the settings screen opens in a terminal, saves, and gives the terminal back', { skip: !scriptTool && 'needs the script command' }, async () => {
  write(config, JSON.stringify(nativeCfg));
  const entry = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
  const [down, right, footer] = ['\x1b[B', '\x1b[C', 'q quit'];
  const output = await inTerminal(`"${process.execPath}" "${entry}" settings; echo "exit $?"; ${sttyTool} -a`, [
    [footer, down], [footer, '\r'], ['Lead model (Enter keeps', 'opus\n'], [footer, down], [footer, right + right], [footer, 's'],
  ]);
  assert.match(output, /Saved to .*config\.json\r?\nexit 0/);
  assert.deepEqual(json(config).lead, { cli: 'claude', model: 'opus', effort: 'medium' });
  assert.deepEqual(json(config).lanes, nativeCfg.lanes);
  const modes = output.slice(output.indexOf('exit 0'));
  for (const mode of ['icanon', 'echo', 'isig']) assert.match(modes, new RegExp(`(?<![-\\w])${mode}\\b`), `${mode} must be back on`);
  // Ctrl-C arrives as a key while the screen is open, and must not leave the terminal silent either.
  const cancelled = await inTerminal(`"${process.execPath}" "${entry}" settings; echo "exit $?"; ${sttyTool} -a`, [[footer, right], [footer, '\x03']]);
  assert.match(cancelled, /No settings changed\.\r?\nexit 0/);
  assert.match(cancelled.slice(cancelled.indexOf('exit 0')), /(?<![-\w])echo\b/);
  assert.equal(json(config).lead.cli, 'claude');
});
