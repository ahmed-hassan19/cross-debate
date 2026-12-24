import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createState, enterText, laneNotes, render, settingsRows, update } from '../skills/cross-agent-review/scripts/lib/settings-screen.mjs';
import { openSettings, saveSettings } from '../skills/cross-agent-review/scripts/settings.mjs';
import { canReadKeys } from '../skills/cross-agent-review/scripts/lib/prompt.mjs';
import { repositoryScope } from '../skills/cross-agent-review/scripts/lib/common.mjs';

const originalEnv = { ...process.env };
const version = 'cross-agent-review.config.v1';
const cli = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
const pair = { version, lead: { cli: 'claude', effort: 'high' }, challenger: { cli: 'codex' } };
const open = (config = pair, extra = {}) => createState({ config, clis: ['claude', 'codex', 'opencode'], ...extra });
const press = (state, ...keys) => keys.reduce(update, state);
const value = (state, id) => settingsRows(state).find(row => row.id === id)?.value;
/** Move to a row by its id, then press keys on it. */
const on = (state, id, ...keys) => press({ ...state, row: settingsRows(state).findIndex(row => row.id === id) }, ...keys);
const text = state => render(state, { color: false }).lines.join('\n');
let home, config;

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cross-agent-review-settings-')));
  for (const key of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), DEBATE_HOME: path.join(home, 'state'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
  config = path.join(home, '.config/cross-agent-review/config.json');
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(home, { recursive: true, force: true });
});
const writeConfig = (document, file = config) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(document)); };
const project = () => {
  const dir = path.join(home, 'shop');
  assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
  return dir;
};

test('the arrow keys move between rows and wrap, and change the value of one row', () => {
  const state = open();
  assert.equal(press(state, 'up').row, settingsRows(state).length - 1);
  assert.equal(press(state, 'up', 'down').row, 0);
  assert.deepEqual(on(state, 'lead.effort', 'right').config.lead, { cli: 'claude', effort: 'xhigh' });
  assert.deepEqual(on(state, 'lead.effort', 'left', 'left', 'left').config.lead, { cli: 'claude' }, 'CLI default is no setting at all');
  assert.equal(on(state, 'web', 'enter').config.options.webLookup, false, 'Enter changes a row that has nothing to type');
  assert.deepEqual(on(state, 'web', 'right', 'right').config, pair, 'and back leaves the settings as they were');
});

test('another CLI starts with its own defaults, and going back restores what was saved', () => {
  const saved = { ...pair, lead: { cli: 'claude', model: 'opus', effort: 'high', fallbacks: ['docs'] }, lanes: { docs: { cli: 'codex' } } };
  const changed = on(open(saved), 'lead.cli', 'right');
  assert.deepEqual(changed.config.lead, { cli: 'codex', fallbacks: ['docs'] });
  assert.deepEqual(press(changed, 'left').config, saved);
});

test('a reviewer that the agent starts itself stays selectable, and has no CLI default model', () => {
  const lead = { cli: 'native', provider: 'codex', model: 'gpt-5' };
  const state = open({ ...pair, lead });
  assert.match(text(state), /Reviewer .*started by your agent \(codex\)/);
  const other = on(state, 'lead.cli', 'right');
  assert.notEqual(other.config.lead.cli, 'native');
  assert.deepEqual(press(other, 'left').config.lead, lead);
  assert.deepEqual(on(state, 'lead.model', 'right').config.lead, lead, 'the arrows cannot remove its model');
});

test('typed values are checked before they are used', () => {
  const state = on(open(), 'challenger.cli', 'right');
  assert.equal(state.config.challenger.cli, 'opencode');
  assert.match(press(state, 's').message, /opencode requires model/);
  const typing = on(state, 'challenger.model', 'enter');
  assert.equal(typing.typing, true);
  const wrong = enterText(typing, 'no-provider');
  assert.match(wrong.message, /must be provider\/model/);
  assert.equal(wrong.config.challenger.model, undefined);
  const right = enterText(typing, ' acme/big-model ');
  assert.deepEqual(right.config.challenger, { cli: 'opencode', model: 'acme/big-model' });
  assert.equal(press(right, 's').done, 'save');
  assert.deepEqual(enterText(on(right, 'challenger.model', 'enter'), '').config, right.config, 'an empty line keeps the value');
});

test('an Antigravity model drops an effort it does not have', () => {
  const state = open({ ...pair, lead: { cli: 'agy', model: 'gemini-a', effort: 'high' } }, { clis: ['agy'], catalogs: { agy: ['gemini-a-low', 'gemini-a-high', 'gemini-b-low', 'gemini-c'] } });
  assert.deepEqual(settingsRows(state).find(row => row.id === 'lead.effort').options, ['default', 'low', 'high']);
  assert.deepEqual(enterText(on(state, 'lead.model', 'enter'), 'gemini-b').config.lead, { cli: 'agy', model: 'gemini-b' });
  assert.deepEqual(enterText(on(state, 'lead.model', 'enter'), 'gemini-a-low').config.lead, { cli: 'agy', model: 'gemini-a-low' }, 'the name already sets one');
});

test('the backup follows the other reviewer, and goes away when it cannot help', () => {
  const state = on(open(), 'backup', 'right');
  assert.deepEqual(state.config.fallbackByCli, { claude: [{ cli: 'codex' }], codex: [{ cli: 'claude', effort: 'high' }] });
  assert.deepEqual(on(state, 'lead.effort', 'right').config.fallbackByCli.codex, [{ cli: 'claude', effort: 'xhigh' }]);
  const same = on(state, 'lead.cli', 'right');
  assert.equal(same.config.fallbackByCli, undefined);
  assert.match(same.message, /Backup is off now/);
  assert.match(text(same), /Both reviewers use the same model/);
  assert.deepEqual(settingsRows(same).find(row => row.id === 'backup').options, ['none']);
});

test('a backup that follows the other reviewer survives passing through a pair that cannot have one', () => {
  const saved = on(open(), 'backup', 'right').config;
  const away = on(open(saved), 'lead.cli', 'right');
  assert.equal(away.config.fallbackByCli, undefined);
  assert.deepEqual(press(away, 'left').config, saved, 'there and back changes nothing');
  assert.deepEqual(press(away, 'right').config.fallbackByCli, { opencode: [{ cli: 'codex' }], codex: [{ cli: 'opencode' }] }, 'a later pair gets it again');
  const off = on(open(saved), 'backup', 'right');
  assert.equal(on(off, 'lead.cli', 'right', 'left').config.fallbackByCli, undefined, 'a backup turned off by hand stays off');
});

test('an Antigravity reviewer cannot get an effort its model does not list', () => {
  const lead = { cli: 'agy', model: 'gemini-a', effort: 'high' };
  const state = open({ ...pair, lead }, { clis: ['agy', 'codex'], catalogs: { agy: ['gemini-a-low', 'gemini-a-high', 'gemini-b-low', 'gemini-c'] } });
  const efforts = current => settingsRows(current).find(row => row.id === 'lead.effort');
  const withModel = model => enterText(on(state, 'lead.model', 'enter'), model);
  assert.deepEqual(efforts(withModel('gemini-b')).options, ['default', 'low']);
  const typed = enterText(on(withModel('gemini-b'), 'lead.effort', 'enter'), 'high');
  assert.equal(typed.config.lead.effort, undefined);
  assert.match(typed.message, /gemini-b supports low/);
  assert.match(enterText(on(withModel('gemini-c'), 'lead.effort', 'enter'), 'high').message, /gemini-c has no effort setting/);
  assert.equal(enterText(on(withModel('gemini-b'), 'lead.effort', 'enter'), 'low').config.lead.effort, 'low');
});

test('settings the screen does not offer are kept and explained', () => {
  const saved = {
    ...pair, fallbackByCli: { codex: ['spare'], opencode: ['spare'] }, fallbackLanes: { 'review-main': ['spare'] }, opencodeKeepPlugins: ['/p.js'],
    lanes: { spare: { cli: 'claude' }, 'plan-main-claude': { cli: 'codex', model: 'big' }, 'plan-debate-claude': { cli: 'claude', effort: 'high' } },
    options: { planSessionReuse: false },
  };
  const state = open(saved);
  assert.equal(value(state, 'backup'), 'custom');
  assert.deepEqual(laneNotes(saved), ['Plans on Claude Code use Codex big and Claude Code, set in config.json']);
  assert.match(text(state), /Plans on Claude Code use/);
  const { lead, ...rest } = on(state, 'lead.effort', 'right').config;
  assert.deepEqual({ lead: saved.lead, ...rest }, saved, 'changing a reviewer leaves a custom backup alone');
  const none = on(state, 'backup', 'right');
  assert.equal(none.config.fallbackByCli, undefined);
  assert.deepEqual(press(none, 'left').config, saved, 'the custom backup can be chosen again');
  assert.deepEqual(laneNotes({ ...pair, lanes: { 'review-main': pair.lead } }), [], 'a lane that says the same is no exception');
});

test('rows that do not apply are not shown, and starting reviewers in an app comes with a warning', () => {
  const ids = state => settingsRows(state).map(row => row.id);
  assert.ok(!ids(open()).includes('native') && !ids(open()).includes('project'));
  const state = on(open(pair, { apps: ['T3 Code'], project: { path: '/x', enabled: true } }), 'native', 'right');
  assert.ok(ids(state).includes('project'));
  assert.match(state.message, /not isolated/);
  assert.equal(state.config.options.nativeReviewers, true);
  assert.ok(!ids(open(pair, { project: { path: '/x', enabled: true }, proposal: true })).includes('project'), 'the installer does not ask about a project');
});

test('the judge is off until it is turned on or has its own reviewer', () => {
  const judge = state => settingsRows(state).find(row => row.id === 'judge').value;
  assert.equal(judge(open()), false);
  const turnedOn = on(open(), 'judge', 'right');
  assert.equal(turnedOn.config.options.codeReviewJudge, true);
  assert.match(turnedOn.message, /disagree/);
  const named = { ...pair, lanes: { 'review-final': { cli: 'codex' } } };
  assert.equal(judge(open(named)), true);
  assert.equal(on(open(named), 'judge', 'right').config.options.codeReviewJudge, false);
});

test('keys that the screen does not use never swallow the ones after them', () => {
  const prompt = pathToFileURL(path.resolve('skills/cross-agent-review/scripts/lib/prompt.mjs'));
  const read = `import { readKey } from '${prompt}'; const keys = []; do keys.push(readKey()); while (keys.at(-1) !== 'cancel'); console.log(JSON.stringify(keys));`;
  const keys = input => JSON.parse(spawnSync(process.execPath, ['--input-type=module', '-e', read], { encoding: 'utf8', input, timeout: 20000 }).stdout);
  assert.deepEqual(keys('\x1b[A\x1bOB\rq\x03'), ['up', 'down', 'enter', 'q', 'cancel']);
  // F1 on most terminals, Home, F5, F1 on the Linux console, a modified arrow, Escape.
  for (const ignored of ['\x1bOP', '\x1bOH', '\x1b[15~', '\x1b[[A', '\x1b[1;5C', '\x1b']) assert.equal(keys(`${ignored}s\x03s`).filter(key => key !== 'A').join(), 's,cancel', JSON.stringify(ignored));
  assert.equal(keys('\x1b[\x03s').at(-1), 'cancel', 'Ctrl-C ends a sequence that never finished');
  assert.ok(!keys('\x1b[\x03s').includes('s'));
});

test('a long project path or message still fits an 80 column terminal', () => {
  const state = open(pair, { project: { path: `/work/${'a-long-folder-name/'.repeat(5)}shop`, enabled: true } });
  const { lines } = render(state, { color: false });
  for (const wanted of ['Claude Code', '‹ Claude Code ›', 'Codex']) assert.ok(lines.some(line => line.slice(0, 79).includes(wanted)), wanted);
  assert.match(lines.find(line => /Review …/.test(line)).slice(0, 79), /Review ….*shop\s+on$/);
  const reason = `cannot disable with active candidates: 3a1df18f-dc91-4add-98ef-8be5f0179d47 in /work/${'x'.repeat(90)}; finish or explicitly waive them first`;
  const refused = render({ ...state, message: reason }, { color: false, columns: 80 });
  assert.ok(refused.lines.every(line => line.length < 80), 'nothing is cut');
  const footer = refused.lines.slice(-refused.footer).map(line => line.trim());
  assert.match(footer.join(' '), /finish or explicitly waive them first/);
  assert.match(footer.at(-1), /q quit/);
});

test('leaving asks first only when something changed, and Ctrl-C always leaves', () => {
  assert.equal(press(open(), 'q').done, 'quit');
  const changed = on(open(), 'web', 'right');
  const asked = press(changed, 'q');
  assert.equal(asked.done, null);
  assert.equal(press(asked, 'y').done, 'quit');
  assert.deepEqual(press(asked, 'n'), { ...changed, message: '' });
  assert.equal(press(changed, 'cancel').done, 'quit');
});

test('without a reviewer for each role there is nothing to save', () => {
  const state = open({ version });
  assert.match(press(state, 's').message, /Choose a reviewer for Lead first/);
  assert.equal(on(state, 'lead.cli', 'right').config.lead.cli, 'claude');
  assert.equal(press(open({ version, lanes: Object.fromEntries(['review-main', 'review-debate', 'plan-main', 'plan-debate'].map(lane => [lane, { cli: 'codex' }])) }), 's').done, 'save');
});

test('saving writes the new file, keeps a backup, and refuses when the file changed meanwhile', () => {
  const legacy = path.join(home, '.config/cross-debate/config.json');
  writeConfig({ ...pair, version: 'cross-debate.config.v1' }, legacy);
  const before = fs.readFileSync(legacy, 'utf8');
  let opened = openSettings();
  saveSettings(on(open(opened.config), 'web', 'right'), opened, home);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).options.webLookup, false);
  assert.equal(fs.readFileSync(legacy, 'utf8'), before);
  const first = fs.readFileSync(config, 'utf8');
  opened = openSettings();
  const state = on(open(opened.config), 'lead.effort', 'right');
  saveSettings(state, opened, home);
  assert.equal(fs.readFileSync(`${config}.debate-bak`, 'utf8'), first);
  const saved = fs.readFileSync(config, 'utf8');
  assert.throws(() => saveSettings(state, opened, home), /changed while this screen was open/);
  assert.equal(fs.readFileSync(config, 'utf8'), saved);
});

test('the project row changes only the project, and a refusal saves nothing', () => {
  writeConfig(pair);
  const cwd = project(), before = fs.readFileSync(config, 'utf8');
  const state = open(openSettings().config, { project: { path: cwd, enabled: true } });
  saveSettings(on(state, 'web', 'right', 'right'), openSettings(), cwd);
  assert.equal(repositoryScope(cwd).configured, null, 'an untouched project row does not reach the project');
  saveSettings(on(state, 'project', 'right'), openSettings(), cwd);
  assert.equal(repositoryScope(cwd).enabled, false);
  assert.equal(fs.readFileSync(config, 'utf8'), before);
  const gone = path.join(home, 'not-a-repository');
  fs.mkdirSync(gone);
  assert.throws(() => saveSettings(on(on(state, 'project', 'right'), 'web', 'right'), openSettings(), gone), /requires a Git worktree/);
  assert.equal(fs.readFileSync(config, 'utf8'), before);
});

test('settings needs a terminal, and falls back to questions where keys cannot be read', () => {
  const result = spawnSync(process.execPath, [cli, 'settings'], { encoding: 'utf8', cwd: home, input: 's' });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /settings needs an interactive terminal/);
  assert.equal(canReadKeys({ setRawMode() {} }, { TERM: 'xterm' }), true);
  assert.equal(canReadKeys({ setRawMode() {} }, { TERM: 'dumb' }), false);
  assert.equal(canReadKeys({}, { TERM: 'xterm' }), false);
});

test('a settings file that cannot be read is reported by name, not as a crash', () => {
  fs.mkdirSync(path.dirname(config), { recursive: true });
  for (const broken of ['{ "lead": ', JSON.stringify({ ...pair, leed: {} })]) {
    fs.writeFileSync(config, broken);
    assert.throws(openSettings, error => error.usage === true && error.message.includes(config));
  }
});

test('on, off and check are short for the longer commands', () => {
  const cwd = project();
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd });
  assert.equal(JSON.parse(run('off').stdout).enabled, false);
  assert.equal(repositoryScope(cwd).enabled, false);
  assert.equal(JSON.parse(run('on', '--cwd', cwd).stdout).enabled, true);
  assert.equal(run('check').stdout, run('setup', 'doctor').stdout);
});

test('doctor looks at the agents this computer has, and at the reviewers even when it has none', () => {
  const git = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(path.join(home, 'bin'));
  fs.symlinkSync(git, path.join(home, 'bin/git'));
  writeConfig({ ...pair, lead: { cli: 'claude' } });
  const run = () => spawnSync(process.execPath, [cli, 'check'], { encoding: 'utf8', cwd: home, env: { ...process.env, PATH: path.join(home, 'bin') } });
  const none = run();
  assert.equal(none.status, 1);
  assert.match(none.stdout, /! hooks: none installed: found no Claude Code, Codex, OpenCode, Cursor, or Antigravity/);
  assert.match(none.stdout, /✗ lane plan-main: codex/);
  fs.mkdirSync(path.join(home, '.claude'));
  const one = run();
  assert.match(one.stdout, /! hooks claude: not installed/);
  assert.doesNotMatch(one.stdout, /hooks (codex|cursor|opencode|agy)|seat codex/);
});
