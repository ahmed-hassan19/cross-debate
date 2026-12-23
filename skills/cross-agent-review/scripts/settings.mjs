// settings.mjs — `debate.mjs settings`: change reviewers and options on one screen, or question by question where the
// terminal cannot show it. Only a person at a terminal can run it.
import fs from 'node:fs';
import path from 'node:path';
import { changeRepositoryScope, onPath, parseArgs, repositoryScope, resolveCwdArg, usage } from './lib/common.mjs';
import { CONFIG_VERSION, REVIEWER_CLIS, activeConfigPath, globalConfigPath, readConfigFile, writeConfigAtomic } from './lib/config.mjs';
import { installedApps } from './lib/apps.mjs';
import { discoverModelCatalog } from './lib/model-catalog.mjs';
import { createPrompt } from './lib/prompt.mjs';
import { configChanged, createState, projectChanged, runScreen } from './lib/settings-screen.mjs';
import { chooseReviewers, requireTty } from './setup.mjs';

const HELP = `debate.mjs settings — choose reviewers, backup, online checks and whether this project is reviewed

Usage:
  settings [--cwd <dir>]     needs an interactive terminal

Everything it changes is in ~/.config/cross-agent-review/config.json, except the project switch (on and off).
`;

const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
/** Which settings file is in use and what it says, to notice a change made while the screen is open. */
export function openSettings() {
  const file = activeConfigPath();
  try { return { file, text: readText(file), config: readConfigFile(file)?.document ?? { version: CONFIG_VERSION } }; } catch (error) { throw usage(`${error.message}. Fix that file first.`); }
}

/** The project switch goes first: it can be refused, for example during a review, and then nothing is saved. */
export function saveSettings(state, opened, cwd) {
  if (activeConfigPath() !== opened.file || readText(opened.file) !== opened.text) throw usage('The settings file changed while this screen was open. Quit and open it again.');
  if (projectChanged(state)) changeRepositoryScope(cwd, state.reviewProject);
  if (!configChanged(state)) return;
  const file = globalConfigPath();
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.debate-bak`);
  writeConfigAtomic(file, state.config);
}

export const canShowScreen = (stdin = process.stdin, env = process.env) => typeof stdin.setRawMode === 'function' && env.TERM !== 'dumb';

/** What the screen starts from. Asking the CLIs for their models takes a moment, so it says so. */
export async function screenState(config, { project = null, proposal = false } = {}) {
  const clis = REVIEWER_CLIS.filter(onPath);
  process.stdout.write('Asking your reviewer CLIs which models they have...\n');
  const catalogs = Object.fromEntries(await Promise.all(clis.map(async cli => [cli, await discoverModelCatalog(cli)])));
  return createState({ config, clis, catalogs, apps: installedApps().map(app => app.label), project, proposal });
}

async function askQuestions(opened, cwd) {
  const ui = createPrompt();
  ui.intro('Cross-Agent Review settings');
  try {
    let config = await chooseReviewers(ui, { available: REVIEWER_CLIS.filter(onPath), current: opened.config });
    const isOnline = config.options?.webLookup !== false;
    const online = await ui.confirm({ message: 'Let reviewers check facts online?', initialValue: isOnline });
    if (ui.isCancel(online)) throw new Error('cancelled');
    if (online !== isOnline) config = { ...config, options: { ...config.options, webLookup: online } };
    saveSettings({ config, saved: opened.config, project: null }, opened, cwd);
  } catch (error) {
    if (error.message !== 'cancelled') throw error;
    ui.cancel('Cancelled. No settings changed.');
    return;
  }
  ui.outro(`Saved to ${globalConfigPath()}`);
  ui.note('Edit that file for a backup reviewer. Use the on and off commands to choose which projects are reviewed.');
}

export async function main(argv) {
  const { flags } = parseArgs(argv, { values: ['cwd'] });
  if (flags.help) { process.stdout.write(HELP); return 0; }
  requireTty('settings');
  const cwd = resolveCwdArg(flags.cwd ?? process.cwd()), opened = openSettings();
  if (!canShowScreen()) { await askQuestions(opened, cwd); return 0; }
  const { identity, enabled } = repositoryScope(cwd);
  const saved = runScreen(await screenState(opened.config, { project: identity && { path: identity.worktreeRoot, enabled } }), state => saveSettings(state, opened, cwd));
  if (!saved) process.stdout.write('No settings changed.\n');
  else if (!configChanged(saved) && !projectChanged(saved)) process.stdout.write('Nothing to save.\n');
  else {
    if (configChanged(saved)) process.stdout.write(`Saved to ${globalConfigPath()}\n`);
    if (projectChanged(saved)) process.stdout.write(`Reviews are ${saved.reviewProject ? 'on' : 'off'} for ${path.resolve(saved.project.path)}\n`);
  }
  return 0;
}
