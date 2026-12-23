// Moving an installation from before 1.0, when the skill was called cross-debate, to cross-agent-review.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { install, prepareInstall, applyInstall } from '../bin/cross-agent-review.mjs';
import { hookEntries, mergeHooks, opencodePlugin } from '../skills/cross-agent-review/scripts/setup.mjs';
import { repositoryScope } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { readConfigFile } from '../skills/cross-agent-review/scripts/lib/config.mjs';

const originalEnv = { ...process.env };
const git = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
const HOSTS = ['claude', 'codex', 'cursor', 'opencode', 'agy'];
const oldConfig = {
  version: 'cross-debate.config.v1',
  lead: { cli: 'claude' }, challenger: { cli: 'codex' },
  lanes: { docs: { cli: 'claude', model: 'sonnet' }, 'review-final': { cli: 'native', provider: 'claude', model: 'opus' } },
  fallbackByCli: { codex: ['docs'] },
  options: { nativeReviewers: true, incrementalCodeReview: true },
};
let home, oldSkill, newSkill, legacyConfig, config;
const at = (...parts) => path.join(home, ...parts);
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const plan = (hosts = HOSTS) => prepareInstall({ hosts, config: readConfigFile()?.document ?? oldConfig, cwd: home });
const skillEntry = { claude: ['.claude/skills'], codex: ['.codex/skills'], cursor: ['.cursor/skills'], opencode: ['.config/opencode/skills'] };
const hookFile = {
  claude: '.claude/settings.json', codex: '.codex/hooks.json', cursor: '.cursor/hooks.json',
  opencode: '.config/opencode/plugins/debate.js', agy: '.gemini/config/hooks.json',
};

/** Every file and link under the home, except the installer's own backups. */
function tree(dir = home) {
  return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (file === at('state/install-backups')) return [];
    if (entry.isSymbolicLink()) return [[file, `-> ${fs.readlinkSync(file)}`]];
    return entry.isDirectory() ? Object.entries(tree(file)) : [[file, read(file)]];
  }));
}

/** What the 0.9 installer left: the shared folder, a link and hooks for each host, and the old settings file. */
function installOld(hosts = HOSTS) {
  fs.cpSync(path.resolve('skills/cross-agent-review'), oldSkill, { recursive: true });
  write(path.join(oldSkill, 'SKILL.md'), read(path.join(oldSkill, 'SKILL.md')).replace(/^name: .*$/m, 'name: cross-debate'));
  write(path.join(oldSkill, 'VERSION'), '0.9.1\n');
  write(legacyConfig, JSON.stringify(oldConfig));
  for (const host of hosts) {
    let cli = path.join(oldSkill, 'scripts/debate.mjs');
    if (skillEntry[host]) {
      const link = at(skillEntry[host][0], 'cross-debate');
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(oldSkill, link, 'dir');
      cli = path.join(link, 'scripts/debate.mjs');
    }
    if (host === 'opencode') { write(at(hookFile.opencode), opencodePlugin(cli, 2)); continue; }
    const doc = mergeHooks(host, exists(at(hookFile[host])) ? json(at(hookFile[host])) : {}, hookEntries(host, cli));
    if (host === 'agy') { doc['cross-debate'] = doc['cross-agent-review']; delete doc['cross-agent-review']; }
    write(at(hookFile[host]), JSON.stringify(doc));
  }
}
/** Files of the hosts that still run something from the old folder. */
const stillOld = () => Object.values(hookFile).filter(file => exists(at(file)) && read(at(file)).includes('skills/cross-debate/'));

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cross-agent-review-upgrade-')));
  for (const key of Object.keys(process.env)) if (/^(GIT_|DEBATE|DELEGATE_|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    HOME: home, CODEX_HOME: at('.codex'), CLAUDE_CONFIG_DIR: at('.claude'), XDG_CONFIG_HOME: at('.config'), DEBATE_HOME: at('state'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', PATH: at('bin'),
  });
  for (const cli of ['claude', 'codex']) { write(at('bin', cli), '#!/bin/sh\nexit 99\n'); fs.chmodSync(at('bin', cli), 0o755); }
  fs.symlinkSync(git, at('bin/git'));
  oldSkill = at('.agents/skills/cross-debate'); newSkill = at('.agents/skills/cross-agent-review');
  legacyConfig = at('.config/cross-debate/config.json'); config = at('.config/cross-agent-review/config.json');
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(home, { recursive: true, force: true });
});

test('an upgrade moves every host, keeps settings and opt-outs, and leaves nothing that runs the old folder', () => {
  const other = { hooks: [{ type: 'command', command: 'other-tool' }] };
  write(at(hookFile.claude), JSON.stringify({ theme: 'dark', hooks: { Stop: [other] }, permissions: { allow: ['Bash(git status)'], deny: ['Read(secret)'] } }));
  write(at(hookFile.codex), JSON.stringify({ hooks: { Stop: [other] } }));
  write(at(hookFile.cursor), JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: 'other-tool' }] } }));
  write(at(hookFile.agy), JSON.stringify({ 'other-tool': { Stop: [{ type: 'command', command: 'other-tool' }] } }));
  installOld();
  const project = at('project');
  assert.equal(spawnSync(git, ['init', '-q', project]).status, 0);
  assert.equal(spawnSync(git, ['-C', project, 'config', '--local', 'debate.enabled', 'false']).status, 0);
  const oldSettings = read(legacyConfig);
  assert.equal(stillOld().length, HOSTS.length, 'the starting point runs the old folder everywhere');

  const upgrade = plan();
  assert.equal(upgrade.movesFromOldName, true);
  assert.equal(upgrade.changes.at(-1).file, oldSkill, 'the folder that open sessions still call goes last');
  applyInstall(upgrade);

  assert.deepEqual(stillOld(), []);
  assert.equal(exists(oldSkill), false);
  for (const [host, [dir]] of Object.entries(skillEntry)) {
    assert.equal(exists(at(dir, 'cross-debate')), false, host);
    assert.equal(fs.realpathSync(at(dir, 'cross-agent-review')), newSkill, host);
  }
  const claude = json(at(hookFile.claude));
  assert.equal(claude.theme, 'dark');
  assert.deepEqual(claude.permissions.deny, ['Read(secret)']);
  assert.ok(claude.permissions.allow.includes('Bash(git status)'));
  assert.ok(claude.permissions.allow.some(rule => rule.includes('skills/cross-agent-review/scripts/debate.mjs')));
  assert.deepEqual(claude.hooks.Stop[0], other);
  assert.deepEqual(json(at(hookFile.codex)).hooks.Stop[0], other);
  assert.deepEqual(json(at(hookFile.cursor)).hooks.afterFileEdit, [{ command: 'other-tool' }]);
  assert.deepEqual(Object.keys(json(at(hookFile.agy))).sort(), ['cross-agent-review', 'other-tool']);
  assert.deepEqual(json(config), { ...oldConfig, version: 'cross-agent-review.config.v1' });
  assert.equal(read(legacyConfig), oldSettings, 'the old settings stay as they were');
  assert.equal(repositoryScope(project).effective, false);

  const after = tree(), again = plan();
  assert.equal(again.movesFromOldName, false);
  applyInstall(again);
  assert.deepEqual(tree(), after, 'a second run changes nothing');
});

test('a failed upgrade puts the old installation back', () => {
  installOld();
  const before = tree(), upgrade = plan();
  write(at('blocker'), 'keep');
  upgrade.changes.push({ file: at('blocker/child'), kind: 'text', value: 'fail', before: '', previous: null });
  assert.throws(() => applyInstall(upgrade), /ENOTDIR/);
  assert.deepEqual(tree(), { ...before, [at('blocker')]: 'keep' });
});

test('hosts left out of the upgrade lose their old hooks and links, so none calls a missing folder', () => {
  installOld();
  applyInstall(plan(['claude']));
  assert.deepEqual(stillOld(), []);
  assert.equal(exists(at(hookFile.opencode)), false, 'the generated OpenCode plugin goes');
  for (const [host, [dir]] of Object.entries(skillEntry)) assert.equal(exists(at(dir, 'cross-debate')), false, host);
  for (const host of ['codex', 'cursor', 'agy']) assert.doesNotMatch(read(at(hookFile[host])), /debate\.mjs/, host);
  assert.equal(exists(at('.codex/skills/cross-agent-review')), false, 'and it is not installed there');
});

test('a host whose skills folder is the shared one, and an agent without hooks, upgrade too', () => {
  fs.mkdirSync(at('.agents/skills'), { recursive: true }); fs.mkdirSync(at('.claude'));
  fs.symlinkSync(at('.agents/skills'), at('.claude/skills'), 'dir');
  installOld([]);
  write(at(hookFile.claude), JSON.stringify(mergeHooks('claude', {}, hookEntries('claude', at('.claude/skills/cross-debate/scripts/debate.mjs')))));
  const upgrade = plan(['claude', 'other']);
  assert.equal(upgrade.changes.filter(change => change.kind === 'remove').length, 1);
  assert.deepEqual(upgrade.leftAlone, []);
  applyInstall(upgrade);
  assert.deepEqual(fs.readdirSync(at('.agents/skills')), ['cross-agent-review']);
  assert.deepEqual(stillOld(), []);
});

test('Antigravity counts as an old installation by its hooks, and a foreign entry with our old name stays', () => {
  installOld(['agy']);
  const doc = json(at(hookFile.agy));
  assert.equal(plan(['claude']).changes.some(change => change.file === at(hookFile.agy)), true);
  write(at(hookFile.agy), JSON.stringify({ 'cross-debate': { Stop: [{ type: 'command', command: 'someone-elses-tool' }] } }));
  applyInstall(plan(['agy']));
  assert.deepEqual(Object.keys(json(at(hookFile.agy))).sort(), ['cross-agent-review', 'cross-debate']);
  assert.ok(doc['cross-debate']);
});

test('a folder called cross-debate that is not ours is left alone and named', () => {
  installOld(['claude']);
  write(at('.codex/skills/cross-debate/SKILL.md'), 'name: debate-club\n');
  const upgrade = plan(['claude', 'codex']);
  assert.deepEqual(upgrade.leftAlone, [at('.codex/skills/cross-debate')]);
  applyInstall(upgrade);
  assert.equal(read(at('.codex/skills/cross-debate/SKILL.md')), 'name: debate-club\n');
});

test('the upgrade waits for a running review, and ignores finished, dead and very old ones', () => {
  installOld(['claude']);
  const run = (id, attempt, judge) => write(at('state/runs', id, 'run.json'), JSON.stringify({ rounds: [{ attempts: attempt ? [attempt] : [], ...(judge ? { judge: { attempts: [judge] } } : {}) }] }));
  const now = new Date().toISOString();
  run('done', { status: 'completed', pid: process.pid, startedAt: now });
  run('dead', { status: 'running', pid: 2 ** 30, startedAt: now });
  run('old', { status: 'running', pid: process.pid, startedAt: '2026-01-01T00:00:00.000Z' });
  write(at('state/runs/broken/run.json'), '{');
  const upgrade = plan(['claude']);
  const before = tree();
  run('live', null, { status: 'running', pid: process.pid, startedAt: now });
  assert.throws(() => plan(['claude']), /Review live is still running/);
  assert.throws(() => applyInstall(upgrade), /Review live is still running/, 'also when it started while the installer was open');
  fs.rmSync(at('state/runs/live'), { recursive: true });
  assert.deepEqual(tree(), before);
});

test('the installer names what it removes, which agents to restart, and where the settings went', async () => {
  installOld(['claude', 'cursor']);
  const notes = {}, keys = ['c', 'd', 'enter'];
  let offered;
  const ui = {
    intro() {}, log: { info() {} }, isCancel: () => false, note: (text, title) => { notes[title] = text; }, key: async () => keys.shift(),
    multiselect: async ({ initialValues }) => { offered = initialValues; return ['claude']; }, select: async () => 'default', cancel: message => assert.fail(message),
  };
  assert.equal(await install(ui, home), 0);
  assert.deepEqual(offered, ['claude', 'cursor'], 'an upgrade starts from the agents that had it');
  assert.match(notes[''], /This moves cross-debate to its new name\. Your reviewers, other settings and review history are kept\./);
  assert.match(notes.Details, /~\/\.agents\/skills\/cross-debate \(remove, from cross-debate\)/);
  assert.match(notes.Next, /Installed for Claude Code\.\nRestart Claude Code and Cursor now: sessions left open have no reviews/, 'also one it was only removed from');
  assert.match(notes.Next, /settings are now in ~\/\.config\/cross-agent-review\/config\.json\. The old ~\/\.config\/cross-debate\/config\.json is no longer used/);
  assert.deepEqual(json(config).lanes, oldConfig.lanes);
});

/** Runs the installer with these keys, and returns the notes and questions it showed. */
async function upgradeWith({ keys = ['enter'], hosts } = {}) {
  const notes = {}, questions = [];
  let cancelled = null;
  const ui = {
    intro() {}, log: { info() {}, warn() {} }, isCancel: value => value === 'cancel', note: (text, title) => { notes[title] = text; },
    key: async question => { questions.push(question); return keys.shift(); }, cancel: message => { cancelled = message; },
    multiselect: async ({ initialValues }) => hosts ?? initialValues, select: async () => 'default', confirm: async () => false,
  };
  assert.equal(await install(ui, home), 0);
  return { notes, questions, cancelled };
}

test('Enter offers to keep the current reviewers, and keeps every reviewer setting', async () => {
  installOld(['claude']);
  const { notes, questions } = await upgradeWith();
  assert.equal(questions[0].message, 'Install?  Enter keep my current reviewers · c change · d details · q quit');
  assert.match(notes[''], /new name\. Your reviewers, other settings and review history are kept\./);
  assert.deepEqual({ ...json(config), version: null }, { ...oldConfig, version: null });

  const again = await upgradeWith({ keys: ['cancel'] });
  assert.match(again.questions[0].message, /Enter keep my current reviewers/, 'a later update offers it too');
  assert.match(again.notes[''], /^Your current reviewers and other settings are kept\.$/m);
});

test('an upgrade without a settings file does not claim to keep reviewers', async () => {
  installOld(['claude']);
  fs.rmSync(legacyConfig);
  const { notes, questions } = await upgradeWith();
  assert.equal(questions[0].message, 'Install?  Enter yes · c change · d details · q quit');
  assert.match(notes[''], /new name\. Your review history is kept\./);
});

test('the installer counts plan reviewers in the quota line, and says where to change a lane it cannot run', async () => {
  installOld(['claude']);
  write(legacyConfig, JSON.stringify({ version: oldConfig.version, lead: { cli: 'claude' }, challenger: { cli: 'claude' }, lanes: { 'plan-main-claude': { cli: 'codex' } } }));
  assert.match((await upgradeWith({ keys: ['cancel'] })).notes[''], /use your Claude Code and Codex quota/);

  write(legacyConfig, JSON.stringify({ version: oldConfig.version, lead: { cli: 'claude' }, challenger: { cli: 'codex' }, lanes: { 'plan-main-claude': { cli: 'agy' } } }));
  const { notes, questions } = await upgradeWith({ keys: ['cancel'] });
  assert.deepEqual(questions[0].keys, ['c', 'd']);
  assert.match(notes[''], /plan-main-claude: agy is not on PATH.*\n {2}To change plan-main-claude, edit "lanes" in ~\/\.config\/cross-debate\/config\.json and rerun\./);
});

test('with settings under both names, the installer says which file it uses', async () => {
  installOld(['claude']);
  write(config, JSON.stringify({ version: 'cross-agent-review.config.v1', lead: { cli: 'codex' }, challenger: { cli: 'claude' } }));
  const { notes } = await upgradeWith();
  assert.match(notes[''], /^Reviewers come from ~\/\.config\/cross-agent-review\/config\.json\. The older ~\/\.config\/cross-debate\/config\.json is not used\.$/m);
  assert.doesNotMatch(notes.Next, /Your settings are now in/);
  assert.deepEqual(json(config).lead, { cli: 'codex' });
});

test('an old installation whose folder is already gone still counts as an upgrade', async () => {
  installOld(['claude']);
  fs.rmSync(oldSkill, { recursive: true });
  fs.rmSync(at('.claude/skills/cross-debate'));
  const { notes } = await upgradeWith({ keys: ['c', 'enter'], hosts: ['claude', 'codex'] });
  assert.match(notes.Next, /Restart Claude Code and Codex now: sessions left open have no reviews/, 'the agent added now needs it too');
  assert.match(notes.Next, /settings are now in ~\/\.config\/cross-agent-review\/config\.json/);
});

test('settings changed in the old file while the installer is open are not lost', async () => {
  installOld(['claude']);
  const changed = JSON.stringify({ ...oldConfig, lead: { cli: 'codex' } });
  let failure = '';
  const ui = {
    intro() {}, note() {}, isCancel: () => false, key: async () => { write(legacyConfig, changed); return 'enter'; }, cancel: message => { failure = message; },
  };
  assert.equal(await install(ui, home), 1);
  assert.match(failure, /Reviewer settings changed/);
  assert.equal(read(legacyConfig), changed);
  assert.equal(exists(config), false);
});

test('before the upgrade, old commands still work and anything else explains the one step left', () => {
  installOld(['claude']);
  const cli = (...args) => spawnSync(process.execPath, [path.resolve('bin/cross-agent-review.mjs'), ...args], { encoding: 'utf8', cwd: home });
  assert.match(cli('--version').stdout, /Installed skill: cross-debate 0\.9\.1; run npx --yes cross-agent-review to upgrade/);
  write(path.join(oldSkill, 'scripts/debate.mjs'), 'console.log("old", process.argv.slice(2).join(" ")); process.exitCode = 3;');
  const scope = cli('scope', 'status', '--json');
  assert.equal(scope.stdout, 'old scope status --json\n');
  assert.equal(scope.status, 3);
  const unknown = cli('settings');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Run npx --yes cross-agent-review once to finish the move from cross-debate\. Your settings are kept\./);
});
