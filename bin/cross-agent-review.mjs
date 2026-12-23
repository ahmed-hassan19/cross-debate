#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { initSync, parse, edit } from '@rainbowatcher/toml-edit-js';
import {
  HOST_LABELS, REVIEWER_LABELS, ROLES_NOTE as rolesNote, hostHomes, hostSkillDir,
  hookEntries, mergeHooks, opencodePlugin, chooseReviewers, proposeDefaultConfig, hasOnlyNativeReviewers, reviewerReadiness,
  LEGACY_NAME, hasLegacyHooks, marker, installedHosts,
} from '../skills/cross-agent-review/scripts/setup.mjs';
import { SKILL_DIR, debateHome, repositoryScope, writeAtomic, skillVersion, runningReview, automationOff, onPath, opencodeHasSessionHooks, OPENCODE_SESSION_HOOKS_MIN } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { CONFIG_VERSION, REVIEWER_CLIS as reviewerCLIs, globalConfigPath, activeConfigPath, legacyConfigPath, parseConfigDocument, validateReviewerSpec } from '../skills/cross-agent-review/scripts/lib/config.mjs';
import { trustCodexHooks } from '../skills/cross-agent-review/scripts/lib/codex-hooks.mjs';
import { createPrompt } from '../skills/cross-agent-review/scripts/lib/prompt.mjs';
import { laneNotes, runScreen } from '../skills/cross-agent-review/scripts/lib/settings-screen.mjs';
import { screenState } from '../skills/cross-agent-review/scripts/settings.mjs';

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

function parseHooks(text, file) {
  try { return JSON.parse(text); } catch (error) { throw new Error(`${file} is not valid JSON (${error.message})`); }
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
  const addHost = host => {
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
      const doc = before ? parseHooks(before, entries.file) : {};
      validateHooks(doc, entries.file);
      const changed = add(entries.file, 'text', json(mergeHooks(host, doc, entries)));
      if (host === 'codex' && changed) codexHooksChanged = true;
    }
    if (host === 'codex') {
      codexCommands = Object.values(entries.events).flat().map(entry => entry.command);
      const file = path.join(homes.codex, 'config.toml');
      add(file, 'text', mergeCodex(read(file), debateHome()));
    }
  };
  for (const host of hosts.filter(name => name !== 'other')) {
    try { addHost(host); } catch (error) { throw Object.assign(new Error(`${plainLabel(host)}: ${error.message}`), { host }); }
  }
  // Everything from before 1.0 goes after the new files are in place, and the folder that old hooks run from goes last.
  const legacy = Object.keys(HOST_LABELS).map(host => ({ host, ...legacyParts(host) }));
  for (const { host, hooks } of legacy.filter(part => part.hooks && !hosts.includes(part.host))) {
    if (host === 'opencode') add(hooks, 'remove');
    else add(hooks, 'text', json(mergeHooks(host, parseHooks(read(hooks), hooks), { events: {} })));
  }
  for (const { entry } of legacy) if (entry) add(entry, 'remove');
  if (ownedSkill(legacyInstallDir())) add(legacyInstallDir(), 'remove');
  const movesFromOldName = changes.some(change => change.kind === 'remove') || legacy.some(({ hooks }) => hooks);
  if (movesFromOldName) refuseDuringReview();
  return { changes, cwd, target, configBefore, codexCommands, codexHooksChanged, movesFromOldName, leftAlone: legacy.flatMap(({ foreign }) => foreign ?? []),
    movedHosts: legacy.filter(({ hooks, entry }) => hooks || entry).map(({ host }) => host) };
}

/** Back up user settings/config (never the owned skill dir or symlink referents); restore files if applying fails. */
export function applyInstall(plan) {
  if (plan.configBefore !== undefined && read(activeConfigPath()) !== plan.configBefore) throw new Error('Reviewer settings changed while the installer was open; rerun to review them.');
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

const plainLabel = host => (host === 'other' ? 'another agent' : HOST_LABELS[host].replace(' (experimental)', ''));
const list = names => new Intl.ListFormat('en').format(names);
const compact = file => (file.startsWith(`${os.homedir()}/`) ? `~/${file.slice(os.homedir().length + 1)}` : file);
const reviewerName = lane => lane.provider ?? REVIEWER_LABELS[lane.implementer];
const describe = lane => [lane.implementer === 'native' ? `${lane.provider}, started by your agent` : reviewerName(lane), lane.model ?? 'its default model',
  ...(lane.effort || lane.variant ? [`${lane.effort || lane.variant} effort`] : [])].join(', ');

/** Agents to install for without asking: those that already have our hooks, or on a first installation all of them. */
function defaultHosts() {
  const hooked = Object.keys(HOST_LABELS).filter(host => {
    const text = read(hookEntries(host, path.join(installDir(), 'scripts', 'debate.mjs')).file);
    return text.replaceAll('\\"', '"').includes(marker(host));
  });
  // A CLI that is only used as a reviewer gets no hooks from an update.
  return hooked.length || ownedSkill(installDir()) || ownedSkill(legacyInstallDir()) ? hooked : installedHosts();
}

/** The reviewers already chosen, or the first two CLIs with their default models. OpenCode has no default model, so it asks. */
async function defaultReviewers(ui, available, current) {
  if (hasOnlyNativeReviewers(current)) return current;
  const proposal = proposeDefaultConfig(available, current);
  if (!Object.keys(proposal.templates).length) return proposal.config;
  const opencodeModel = await ui.text({
    message: 'Which model should OpenCode review with? Enter provider/model',
    validate: model => (validateReviewerSpec({ cli: 'opencode', model: model || undefined }, 'opencode') ? 'Enter the provider/model ID from your OpenCode configuration' : undefined),
  });
  if (ui.isCancel(opencodeModel)) throw new Error('cancelled');
  return proposeDefaultConfig(available, current, { opencodeModel }).config;
}

/** What is about to be installed, in a few lines. */
function summary({ hosts, config, readiness, plan, hostError, before }) {
  const { lanes } = readiness;
  const both = [lanes['review-main'], lanes['review-debate']];
  const isAutomatic = hosts.some(host => host !== 'other' && !isGitGateOnly(host));
  const used = [...both, ...readiness.checks.map(check => check.entry)].filter(Boolean);
  const unavailable = readiness.checks.filter(check => !check.ok);
  const unavailableOverrides = unavailable.map(check => check.lane).filter(lane => Object.hasOwn(config.lanes ?? {}, lane));
  const kept = before.keeps(config) ? 'reviewers, other settings' : before.exists ? 'other settings' : null;
  return [
    `Your agents   ${hosts.map(host => labels[host]).join(', ')}`,
    ...both.map((lane, i) => `${['Lead', 'Challenger'][i].padEnd(14)}${lane ? describe(lane) : 'not set'}`),
    ...laneNotes(config).map(note => `              ${note}`),
    '',
    ...(plan?.movesFromOldName ? [`This moves cross-debate to its new name. Your ${kept ? `${kept} and review history are` : 'review history is'} kept.`]
      : before.keeps(config) ? ['Your current reviewers and other settings are kept.'] : []),
    ...(before.exists && before.file === globalConfigPath() && stat(legacyConfigPath()) && plan?.movesFromOldName
      ? [`Reviewers come from ${compact(before.file)}. The older ${compact(legacyConfigPath())} is not used.`] : []),
    ...(isAutomatic
      ? [`Reviews will run in every Git project and use your ${list([...new Set(used.map(reviewerName))])} quota.`, `Stop them in one project with: ${installCommand} off`]
      : ['Reviews run when you ask for one.']),
    ...(both.every(Boolean) && both[0].implementer === both[1].implementer && both[0].model === both[1].model && both[0].provider === both[1].provider
      ? ['Both reviewers use the same model, so they will tend to miss the same things. Press c to pick another.'] : []),
    ...(readiness.pullRequestGaps.length ? [`GitHub PR reviews will not run: ${readiness.pullRequestGaps.join(', ')} has only native reviewers. Add a fallback with a CLI to use them.`] : []),
    ...(readiness.ok && !hostError ? [] : ['', 'This has to be fixed first:', ...(hostError ? [`  ${hostError}`, '  Or press c to leave that agent out.'] : []), ...unavailable.map(check => `  ${check.error}`),
      ...(unavailableOverrides.length ? [`  To change ${list(unavailableOverrides)}, edit "lanes" in ${compact(before.file)} and rerun.`] : [])]),
  ].join('\n');
}
function details({ plan, scope }) {
  return [
    rolesNote, '',
    `This directory: ${scope.identity ? `${compact(scope.identity.worktreeRoot)} (${scope.warnings.length ? scope.warnings.join('; ') : scope.enabled ? 'reviews on' : 'turned off, and stays off'})` : 'not a Git project, so no automatic reviews here'}`,
    'Git projects where you have not turned reviews off get them.',
    '', 'Files to install or update:', ...plan.changes.map(change => `${compact(change.file)}${change.kind === 'remove' ? ' (remove, from cross-debate)' : ''}`),
    ...plan.leftAlone.map(file => `Left alone, because it is not a cross-debate installation: ${compact(file)}`),
    ...(plan.codexCommands ? ['Codex is told to trust the hooks added here, and only those.'] : []),
    'Existing settings are backed up. Whether the reviewer CLIs are signed in is not checked.',
  ].join('\n');
}
const isGitGateOnly = host => host === 'cursor' || (host === 'opencode' && opencodeHasSessionHooks() === false);

function closingNote({ hosts, plan, trusted, cwd, before }) {
  const automatic = hosts.filter(host => host !== 'other' && !isGitGateOnly(host));
  const isOptedOut = repositoryScope(cwd).configured === false, isOff = automationOff(debateHome());
  const restart = [...new Set([...hosts, ...plan.movedHosts])];
  return [
    `Installed for ${list(hosts.map(plainLabel))}.`,
    `Restart ${list(restart.map(plainLabel))} ${plan.movesFromOldName ? 'now: sessions left open have no reviews or push checks until then' : 'to load it'}.`,
    ...(before.file === legacyConfigPath() ? [`Your settings are now in ${compact(globalConfigPath())}. The old ${compact(legacyConfigPath())} is no longer used; you can delete it.`] : []),
    ...(hosts.includes('codex') ? [trusted ? 'Codex hooks trusted.' : 'In Codex, run /hooks and trust the cross-agent-review hooks.'] : []),
    '',
    ...(isOff ? [`Automatic reviews are paused everywhere, by DEBATE=off or ${compact(path.join(debateHome(), 'off'))}.`] : automatic.length ? [`Try it: in ${new Intl.ListFormat('en', { type: 'disjunction' }).format(automatic.map(plainLabel))}, enter plan mode in a Git project and describe a task. The review runs by itself.`] : []),
    ...hosts.filter(isGitGateOnly).map(host => `${plainLabel(host)}: ask for each review; hooks gate Git only${host === 'opencode' ? `. Plan and code gates need OpenCode ${OPENCODE_SESSION_HOOKS_MIN} or later` : ''}.`),
    ...(hosts.includes('other') ? ['In your other agent, ask for each review: cross-agent-review has no hooks there, so nothing runs or is blocked automatically.'] : []),
    ...(isOptedOut ? ['', `Reviews are off in this project. To turn them on: ${installCommand} on`] : []),
    '',
    `${installCommand} check${hosts.includes('other') ? ' --agent other' : ''}`.padEnd(50) + 'check the installation',
    `${installCommand} settings`.padEnd(50) + 'change reviewers',
    `${installCommand} off`.padEnd(50) + 'no automatic reviews in the current project',
  ].join('\n');
}

export async function install(ui = createPrompt(), cwd = process.cwd()) {
  ui.intro(`Cross-Agent Review ${version}`);
  try {
    if (!onPath('git')) throw new Error('Install Git, then rerun cross-agent-review.');
    const available = reviewerCLIs.filter(onPath);
    const configBefore = read(activeConfigPath());
    const checked = parseConfigDocument(configBefore || json({ version: CONFIG_VERSION }));
    if (!checked.ok) throw new Error(checked.error);
    const before = { file: activeConfigPath(), exists: Boolean(configBefore), keeps: config => Boolean(configBefore) && isDeepStrictEqual(config, checked.document) };
    if (!available.length && !hasOnlyNativeReviewers(checked.document)) throw new Error('Install and sign in to Claude Code, Codex, OpenCode, or Antigravity (agy) first, then rerun cross-agent-review.');
    const scope = repositoryScope(cwd);
    const chooseHosts = initialValues => ui.multiselect({
      message: 'Which agents do you work with?', required: true,
      options: Object.entries(labels).map(([value, label]) => ({ value, label })), initialValues,
    });
    let hosts = defaultHosts();
    if (!hosts.length) hosts = await chooseHosts([]);
    if (ui.isCancel(hosts)) throw new Error('cancelled');
    let config = await defaultReviewers(ui, available, checked.document);
    let plan;
    for (let key = null; key !== 'enter';) {
      const readiness = await reviewerReadiness(cwd, { globalConfig: config, seats: hosts });
      let hostError = null;
      plan = null;
      try { plan = prepareInstall({ hosts, config, configBefore, cwd }); } catch (error) { if (!error.host) throw error; hostError = error.message; }
      ui.note(key === 'd' ? details({ plan, scope }) : summary({ hosts, config, readiness, plan, hostError, before }), key === 'd' ? 'Details' : '');
      const isReady = readiness.ok && Boolean(plan);
      const keys = [...(isReady ? ['enter'] : []), 'c', ...(plan ? ['d'] : [])];
      const enter = before.keeps(config) ? 'keep my current reviewers' : 'yes';
      key = await ui.key({ message: `${isReady ? `Install?  Enter ${enter} · ` : ''}c change · ${plan ? 'd details · ' : ''}q quit`, keys });
      if (ui.isCancel(key)) throw new Error('cancelled');
      if (key !== 'c') continue;
      // Leaving either step keeps what was there, and comes back to the question.
      const chosen = await chooseHosts(hosts);
      if (ui.isCancel(chosen)) continue;
      hosts = chosen;
      config = await changeReviewers(ui, available, config);
    }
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
    ui.note(closingNote({ hosts, plan, trusted, cwd, before }), 'Next');
    return 0;
  } catch (error) {
    if (error.message === 'cancelled') { ui.cancel('Cancelled. No settings changed.'); return 0; }
    ui.cancel(error.message);
    return 1;
  }
}

/** The settings screen, or questions where the terminal cannot show it. Leaving either changes nothing. */
async function changeReviewers(ui, available, config) {
  if (ui.readsKeys) return runScreen(await screenState(config, { proposal: true }))?.config ?? config;
  try { return await chooseReviewers(ui, { available, current: config }); }
  catch (error) { if (error.message === 'cancelled') return config; throw error; }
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
