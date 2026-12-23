#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { initSync, parse, edit } from '@rainbowatcher/toml-edit-js';
import {
  HOST_LABELS, ROLES as roles, ROLES_NOTE as rolesNote, hostHomes, hostSkillDir,
  hookEntries, mergeHooks, opencodePlugin, chooseReviewers, hasOnlyNativeReviewers, reviewerReadiness,
  LEGACY_NAME, hasLegacyHooks, marker, installedHosts,
} from '../skills/cross-agent-review/scripts/setup.mjs';
import { SKILL_DIR, debateHome, repositoryScope, writeAtomic, skillVersion, runningReview, shellQuote, onPath, opencodeHasSessionHooks, OPENCODE_SESSION_HOOKS_MIN } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { CONFIG_VERSION, REVIEWER_CLIS as reviewerCLIs, globalConfigPath, activeConfigPath, legacyConfigPath, parseConfigDocument } from '../skills/cross-agent-review/scripts/lib/config.mjs';
import { trustCodexHooks } from '../skills/cross-agent-review/scripts/lib/codex-hooks.mjs';
import { createPrompt } from '../skills/cross-agent-review/scripts/lib/prompt.mjs';

const installCommand = 'npx --yes cross-agent-review';
/** `other` only needs the skill in ~/.agents/skills, which every installation writes. */
const labels = { ...HOST_LABELS, other: 'Another agent that reads ~/.agents/skills (reviews on request, no hooks)' };
const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const stat = file => { try { return fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const installDir = () => path.join(os.homedir(), '.agents', 'skills', 'cross-agent-review');
const legacyInstallDir = () => path.join(os.homedir(), '.agents', 'skills', LEGACY_NAME);
function physicalPath(file) {
  try { return fs.realpathSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(physicalPath(path.dirname(file)), path.basename(file));
  }
}
const slot = file => path.join(physicalPath(path.dirname(file)), path.basename(file));

export function mergeCodex(text, home) {
  initSync();
  const doc = parse(text);
  for (const key of ['features', 'sandbox_workspace_write']) {
    if (doc[key] !== undefined && !object(doc[key])) throw new Error(`Codex ${key} must be a table`);
  }
  const roots = doc.sandbox_workspace_write?.writable_roots;
  if (roots !== undefined && (!Array.isArray(roots) || roots.some(root => typeof root !== 'string'))) {
    throw new Error('Codex writable_roots must be an array of paths');
  }
  if (doc.features?.hooks !== true) text = edit(text, 'features.hooks', true);
  try {
    if (roots === undefined) text = edit(text, 'sandbox_workspace_write.writable_roots', [home]);
    else if (!roots.includes(home)) text = edit(text, `sandbox_workspace_write.writable_roots.[${roots.length}]`, home);
  } catch {
    throw new Error('Cannot preserve this inline Codex writable_roots array. Convert sandbox_workspace_write to a [sandbox_workspace_write] table, then rerun. No settings changed.');
  }
  return text;
}

function validateHooks(doc, file) {
  if (!object(doc) || (doc.hooks !== undefined && !object(doc.hooks))) throw new Error(`${file}: expected a settings object with a hooks object`);
  for (const groups of Object.values(doc.hooks || {})) {
    if (!Array.isArray(groups) || groups.some(g => !object(g) || (g.hooks !== undefined && (!Array.isArray(g.hooks) || g.hooks.some(h => !object(h)))))) {
      throw new Error(`${file}: invalid hook entries; fix them before installing`);
    }
  }
  if (doc.permissions !== undefined && (!object(doc.permissions) || (doc.permissions.allow !== undefined && !Array.isArray(doc.permissions.allow)))) {
    throw new Error(`${file}: invalid permissions`);
  }
}
function ownedSkill(file) {
  return /^name: (?:cross-agent-review|cross-debate|debate)$/m.test(read(path.join(file, 'SKILL.md')))
    && fs.existsSync(path.join(file, 'scripts', 'debate.mjs'))
    && read(path.join(file, 'scripts', 'lib', 'common.mjs')).includes("'debate.run.v1'");
}

const isGeneratedPlugin = text => text.includes(marker('opencode'));

/**
 * What an installation from before 1.0 left on one host: the hook file that still runs the old folder, and the host's own
 * link or copy of the skill. A host that shares ~/.agents/skills has no entry of its own; that folder goes last, once.
 */
function legacyParts(host) {
  const { file } = hookEntries(host, path.join(installDir(), 'scripts', 'debate.mjs'));
  const entry = path.join(path.dirname(hostSkillDir(host)), LEGACY_NAME);
  const ownEntry = stat(entry) && slot(entry) !== slot(legacyInstallDir()) ? entry : null;
  return {
    hooks: hasLegacyHooks(host, read(file)) ? file : null,
    entry: ownEntry && ownedSkill(ownEntry) ? ownEntry : null,
    foreign: ownEntry && !ownedSkill(ownEntry) ? ownEntry : null,
  };
}
function refuseDuringReview() {
  const id = runningReview(debateHome());
  if (id) throw new Error(`Review ${id} is still running from the old installation. Wait for it to finish, then rerun the installer.`);
}

/** Build every file change before the single Apply prompt. No discovery command writes to agent homes. */
export function prepareInstall({ hosts, config, configBefore, cwd = process.cwd() }) {
  if (!hosts.length || hosts.some(host => !Object.hasOwn(labels, host))) throw new Error('Choose a supported host');
  const parsed = parseConfigDocument(json(config));
  if (!parsed.ok) throw new Error(parsed.error);
  const target = installDir();
  const homes = hostHomes();
  const changes = [];
  let codexCommands = null;
  let codexHooksChanged = false;
  const add = (file, kind, value) => {
    if (changes.some(change => slot(change.file) === slot(file))) return false;
    const previous = stat(file);
    const isOurs = () => (kind === 'remove' && previous.isFile() ? isGeneratedPlugin(read(file)) : ownedSkill(file));
    if (kind !== 'text' && previous && !isOurs()) throw new Error(`${file} already exists and is not a recognized cross-agent-review installation; move it aside first`);
    if (kind === 'text' && previous && !previous.isFile()) throw new Error(`${file} is not a regular file; resolve it before installing`);
    const before = kind === 'text' ? read(file) : null;
    if (kind === 'text' && before === value) return false;
    if (kind === 'link' && previous?.isSymbolicLink() && path.resolve(path.dirname(file), fs.readlinkSync(file)) === value) return false;
    changes.push({ file, kind, value, before, previous });
    return true;
  };
  if (configBefore !== undefined && read(activeConfigPath()) !== configBefore) throw new Error('Reviewer settings changed while the installer was open; rerun to review them.');
  add(target, 'copy', SKILL_DIR);
  add(globalConfigPath(), 'text', json(parsed.document));
  for (const host of hosts.filter(name => name !== 'other')) {
    const catalog = hostSkillDir(host);
    if (slot(catalog) !== slot(target)) add(catalog, 'link', target);
    const cli = path.join(catalog, 'scripts', 'debate.mjs');
    const entries = hookEntries(host, cli);
    if (entries.allow) entries.allow = [...new Set([cli, path.join(target, 'scripts', 'debate.mjs'), path.join(slot(target), 'scripts', 'debate.mjs')])]
      .map(file => `Bash(node ${JSON.stringify(file)}:*)`);
    const before = read(entries.file);
    if (host === 'opencode') {
      if (before && !isGeneratedPlugin(before)) throw new Error(`${entries.file} is not a generated cross-agent-review plugin`);
      add(entries.file, 'text', opencodePlugin(cli));
    } else {
      const doc = before ? JSON.parse(before) : {};
      validateHooks(doc, entries.file);
      const changed = add(entries.file, 'text', json(mergeHooks(host, doc, entries)));
      if (host === 'codex' && changed) codexHooksChanged = true;
    }
    if (host === 'codex') {
      codexCommands = Object.values(entries.events).flat().map(entry => entry.command);
      const file = path.join(homes.codex, 'config.toml');
      add(file, 'text', mergeCodex(read(file), debateHome()));
    }
  }
  // Everything from before 1.0 goes after the new files are in place, and the folder that old hooks run from goes last.
  const legacy = Object.keys(HOST_LABELS).map(host => ({ host, ...legacyParts(host) }));
  for (const { host, hooks } of legacy.filter(part => part.hooks && !hosts.includes(part.host))) {
    if (host === 'opencode') add(hooks, 'remove');
    else add(hooks, 'text', json(mergeHooks(host, JSON.parse(read(hooks)), { events: {} })));
  }
  for (const { entry } of legacy) if (entry) add(entry, 'remove');
  if (ownedSkill(legacyInstallDir())) add(legacyInstallDir(), 'remove');
  const movesFromOldName = changes.some(change => change.kind === 'remove');
  if (movesFromOldName) refuseDuringReview();
  return { changes, cwd, target, codexCommands, codexHooksChanged, movesFromOldName, leftAlone: legacy.flatMap(({ foreign }) => foreign ?? []),
    movedHosts: legacy.filter(({ hooks, entry }) => hooks || entry).map(({ host }) => host) };
}

/** Back up user settings/config (never the owned skill dir or symlink referents); restore files if applying fails. */
export function applyInstall(plan) {
  if (plan.movesFromOldName) refuseDuringReview();
  const backupRoot = path.join(debateHome(), 'install-backups', randomUUID());
  const applied = [];
  try {
    for (const change of plan.changes) {
      const { file, kind, value, previous, before } = change;
      const current = stat(file);
      if (current?.ino !== previous?.ino || current?.mtimeMs !== previous?.mtimeMs || (kind === 'text' && read(file) !== before)) {
        throw new Error(`${file} changed while the installer was open; rerun to review the new settings`);
      }
      const shouldBackup = Boolean(previous) && kind !== 'copy';
      const backup = shouldBackup ? path.join(backupRoot, String(applied.length)) : null;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (shouldBackup) {
        fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
        fs.cpSync(file, backup, { recursive: true, verbatimSymlinks: true });
      }
      applied.push({ file, backup, previous });
      if (kind === 'text') writeAtomic(file, value);
      else {
        fs.rmSync(file, { recursive: true, force: true });
        if (kind === 'copy') {
          fs.cpSync(value, file, { recursive: true, dereference: false });
          writeAtomic(path.join(file, 'VERSION'), `${version}\n`);
        } else if (kind === 'link') {
          fs.symlinkSync(value, file, 'dir');
        }
      }
    }
  } catch (error) {
    for (const { file, backup, previous } of applied.reverse()) {
      try {
        if (!backup && previous) continue;
        fs.rmSync(file, { recursive: true, force: true });
        if (previous?.isSymbolicLink() && backup) fs.symlinkSync(fs.readlinkSync(backup), file, 'dir');
        else if (previous && backup) fs.cpSync(backup, file, { recursive: true, verbatimSymlinks: true });
      } catch (restore) { error.message += `\nRestore ${file} from ${backup}: ${restore.message}`; }
    }
    throw error;
  }
  const backedUp = applied.filter(({ backup }) => Boolean(backup));
  if (backedUp.length && fs.existsSync(backupRoot)) {
    writeAtomic(path.join(backupRoot, 'manifest.json'), json(backedUp.map(({ file, backup }) => ({ file, backup }))));
    return backupRoot;
  }
  return null;
}

/** Codex writes trust outside applyInstall's backup window, so copy config.toml into the backup root first. */
export function backupCodexConfig(backupRoot) {
  const file = path.join(hostHomes().codex, 'config.toml');
  if (!stat(file)) return backupRoot;
  const root = backupRoot ?? path.join(debateHome(), 'install-backups', randomUUID());
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const backup = path.join(root, 'config.toml.pre-trust');
  fs.copyFileSync(file, backup);
  const manifest = path.join(root, 'manifest.json');
  writeAtomic(manifest, json([...(stat(manifest) ? JSON.parse(read(manifest)) : []), { file, backup }]));
  return root;
}

export async function install(ui = createPrompt(), cwd = process.cwd()) {
  const ask = async (type, options) => {
    const answer = await ui[type](options);
    if (ui.isCancel(answer)) throw new Error('cancelled');
    return answer;
  };
  ui.intro('cross-agent-review · Cross-agent review for plans, code, and pull requests');
  ui.note(rolesNote, 'Meet your two reviewers');
  try {
    if (!onPath('git')) throw new Error('Install Git, then rerun cross-agent-review.');
    const available = reviewerCLIs.filter(onPath);
    const detected = installedHosts();
    const hosts = await ask('multiselect', {
      message: 'Where do you work? Space to select, Enter to continue.', required: true,
      options: Object.entries(labels).map(([value, label]) => ({ value, label })), initialValues: detected,
    });
    const configBefore = read(activeConfigPath());
    const checked = parseConfigDocument(configBefore || json({ version: CONFIG_VERSION }));
    if (!checked.ok) throw new Error(checked.error);
    if (!available.length && !hasOnlyNativeReviewers(checked.document)) throw new Error('Install and sign in to Claude Code, Codex, OpenCode, or Antigravity (agy) first, then rerun cross-agent-review.');
    const config = await chooseReviewers(ui, { available, current: checked.document });
    const describe = lane => [lane.implementer, lane.provider, lane.model || 'CLI default model', lane.effort || lane.variant].filter(Boolean).join(' / ');
    const scope = repositoryScope(cwd);
    const readiness = await reviewerReadiness(cwd, { globalConfig: config, seats: hosts });
    if (!readiness.ok) throw new Error(readiness.checks.filter(check => !check.ok).map(check => check.error).join('\n'));
    const plan = prepareInstall({ hosts, config, configBefore, cwd });
    const lanes = readiness.lanes;
    const compact = file => file.startsWith(`${os.homedir()}/`) ? `~/${file.slice(os.homedir().length + 1)}` : file;
    const repeat = (a, b) => a.implementer === b.implementer && a.model === b.model;
    const sameModel = [
      ...(repeat(lanes['review-main'], lanes['review-debate']) ? ['code'] : []),
      ...hosts.filter(h => repeat(lanes[`plan-main-${h}`] || lanes['plan-main'], lanes[`plan-debate-${h}`] || lanes['plan-debate'])).map(h => `${labels[h]} plans`),
    ];
    const roleLine = role => {
      const code = lanes[role.code], planLane = lanes[role.plan];
      const same = ['implementer', 'model', 'effort', 'variant'].every(key => code[key] === planLane[key]);
      return `${role.name}:`.padEnd(15) + describe(code) + (same ? '' : ` (plans: ${describe(planLane)})`);
    };
    ui.note([
      `Hosts: ${hosts.map(h => labels[h]).join(', ')}`,
      ...roles.map(roleLine),
      ...hosts.flatMap(h => [
        ...(lanes[`plan-main-${h}`] ? [`${labels[h]} plans: first opinion from ${describe(lanes[`plan-main-${h}`])}`] : []),
        ...(lanes[`plan-debate-${h}`] ? [`${labels[h]} plans: second opinion from ${describe(lanes[`plan-debate-${h}`])}`] : []),
      ]),
      ...(sameModel.length ? [`The Lead reviewer and Challenger use the same model (${sameModel.join(', ')}), so they'll tend to make the same mistakes. Pick different families if you can.`] : []),
      ...(readiness.pullRequestGaps.length ? [`GitHub PR reviews will not run: ${readiness.pullRequestGaps.join(', ')} has only native reviewers. Add a fallback with a CLI to use them.`] : []),
      `Current directory: ${scope.identity ? `${compact(scope.identity.worktreeRoot)} (${scope.warnings.length ? scope.warnings.join('; ') : scope.enabled ? 'automatic reviews on' : 'explicit opt-out'})` : 'not a Git repository; no automatic reviews here'}`,
      'Automatic reviews run in every Git project by default and consume reviewer-provider usage.',
      'Updating activates existing Git projects unless they already have an explicit opt-out.',
      'You can turn reviews off for any project after installing.',
      '', 'Files to install or update:', ...plan.changes.map(change => `${compact(change.file)}${change.kind === 'remove' ? ' (remove, from cross-debate)' : ''}`),
      ...plan.leftAlone.map(file => `Left alone, because it is not a cross-debate installation: ${compact(file)}`),
      ...(plan.codexCommands ? ['', 'Codex: trust the cross-agent-review hooks added here (only those).'] : []),
      '', 'Existing settings are backed up. Reviewer sign-in is not checked.',
    ].join('\n'), 'Ready to install');
    if (!await ask('confirm', { message: 'Apply these changes?', initialValue: true })) throw new Error('cancelled');
    let backup = applyInstall(plan);
    let trusted = false;
    if (plan.codexCommands) {
      try {
        if (plan.codexHooksChanged) backup = backupCodexConfig(backup);
        ui.log.info('Trusting Codex hooks…');
        trusted = (await trustCodexHooks({ commands: plan.codexCommands }))?.ok === true;
      } catch (error) { ui.log.warn(`Could not trust Codex hooks: ${error.message}`); }
    }
    if (backup) ui.log.info(`Backups: ${backup}`);
    const gitGateOnly = hosts.filter(host => host === 'cursor' || (host === 'opencode' && opencodeHasSessionHooks() === false));
    const automaticHosts = hosts.filter(host => host !== 'other' && !gitGateOnly.includes(host));
    const effective = repositoryScope(cwd).effective;
    const scopeCommand = action => `  ${installCommand} scope ${action} --cwd ${shellQuote(scope.identity.worktreeRoot)}`;
    const disableHint = () => ['To turn them off for one project:', scopeCommand('disable')];
    const optOut = !scope.identity ? [] : [
      'Automatic reviews are on by default in Git projects; existing opt-outs stay in effect.',
      ...(scope.configured === false
        ? ['This project is opted out. To turn reviews back on here:', scopeCommand('enable'), ...disableHint()]
        : [...disableHint(), 'Turn them back on with "scope enable".']),
    ];
    ui.note([
      `Installed cross-agent-review ${version} for ${hosts.map(host => labels[host]).join(', ')}.`,
      `Current directory: ${scope.identity ? `Git repository; automatic reviews ${effective ? 'on' : 'off'}` : 'not a Git repository; no automatic reviews'}.`,
      ...(plan.movesFromOldName ? [
        `Moved from cross-debate. Restart ${plan.movedHosts.map(host => labels[host].replace(' (experimental)', '')).join(', ') || 'your agent'} now: sessions left open have no reviews or push checks until then.`,
        ...(stat(legacyConfigPath()) ? [`Your settings are now in ${compact(globalConfigPath())}. The old ${compact(legacyConfigPath())} is no longer used; you can delete it.`] : []),
      ] : ['Restart your agent to load cross-agent-review.']),
      ...(hosts.includes('codex') ? [trusted ? 'Codex hooks trusted.' : 'In Codex, run /hooks and trust the cross-agent-review hooks.'] : []),
      'Verify from your project directory:',
      ...hosts.map(host => `node ${shellQuote(path.join(hostSkillDir(host), 'scripts', 'debate.mjs'))} setup doctor --agent ${host} --cwd ${shellQuote(cwd)}`),
      ...(effective && automaticHosts.length ? [`In ${automaticHosts.map(host => labels[host]).join(' and ')}, enter plan mode and describe your task. Plan and code reviews run automatically.`] : []),
      ...optOut,
      ...(hosts.includes('other') ? ['In your other agent, ask for each review: cross-agent-review has no hooks there, so nothing runs or is blocked automatically.'] : []),
      'First review prompt: Use cross-agent-review to review a plan for adding a small regression test in this project.',
      ...gitGateOnly.map(host => `${labels[host]}: request reviews explicitly; hooks gate Git only${host === 'opencode' ? `. Plan and code gates need OpenCode ${OPENCODE_SESSION_HOOKS_MIN} or later` : ''}.`),
      'Expect reviewer findings, the agent\'s verified decisions, and a review outcome. Sign-in and native hook execution still need an interactive check.',
    ].join('\n'), 'Next');
    ui.outro('Installed. Your next agent session can use cross-agent-review.');
    return 0;
  } catch (error) {
    if (error.message === 'cancelled') { ui.cancel('Cancelled. No settings changed.'); return 0; }
    ui.cancel(error.message);
    return 1;
  }
}

async function main(argv) {
  const help = argv.includes('--help') || argv.includes('-h');
  if (['--version', '-v'].includes(argv[0])) {
    console.log(`cross-agent-review ${version}`);
    if (fs.existsSync(path.join(installDir(), 'SKILL.md'))) console.log(`Installed skill: ${skillVersion(installDir())}`);
    else if (ownedSkill(legacyInstallDir())) console.log(`Installed skill: cross-debate ${skillVersion(legacyInstallDir())}; run ${installCommand} to upgrade`);
    return 0;
  }
  if (['--help', '-h'].includes(argv[0]) || (argv[0] === 'install' && help)) {
    console.log(`cross-agent-review

Install or update:
  ${installCommand}

Other commands:
  ${installCommand} <command>

  settings                    Change reviewers and options on one screen
  on                          Turn automatic reviews on in this Git project
  off                         Turn them off here and in linked worktrees
  scope status                Show whether they are on
  check                       Check the installation
  review <PR URL> --dry-run    Run models without posting the PR review

Run installation in your own terminal. Node 22+ is required.`);
    return 0;
  }
  if (!argv.length || (argv.length === 1 && argv[0] === 'install')) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`Installation needs an interactive terminal. Run ${installCommand} yourself.`);
    return install();
  }
  let cli = path.join(installDir(), 'scripts', 'debate.mjs');
  if (!fs.existsSync(cli)) {
    const isOldCommand = ['plan', 'code', 'review', 'native', 'scope', 'stats', 'setup'].includes(argv[0]);
    const isCommand = isOldCommand || ['settings', 'on', 'off', 'check'].includes(argv[0]);
    const hasOldInstall = ownedSkill(legacyInstallDir());
    // Until the upgrade, the old installation still answers, so an opt-out it printed keeps working.
    if (help ? isCommand : isOldCommand && hasOldInstall) cli = path.join(help ? SKILL_DIR : legacyInstallDir(), 'scripts', 'debate.mjs');
    else throw new Error(hasOldInstall ? `Run ${installCommand} once to finish the move from cross-debate. Your settings are kept.` : `Install first: ${installCommand}`);
  }
  const result = spawnSync(process.execPath, [cli, ...argv], { stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}
if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
