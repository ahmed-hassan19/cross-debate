// setup.mjs — `debate.mjs setup`: interactive manual setup, reviewer inspection/defaults,
// host hook installation, and install diagnostics (`setup doctor`).
// Nothing is written without an interactive terminal and explicit confirmation.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  CLI, SEATS, OPTIONAL_CODE_FINAL_LANE,
  onPath, reviewerInstalled, planLaneNames, usage, parseArgs, debateHome, probeWritable,
  loadLaneConfig, skillVersion, repositoryScope, opencodeMajor, opencodeVersion, opencodeHasSessionHooks, OPENCODE_SESSION_HOOKS_MIN, readSettings,
} from './lib/common.mjs';
import {
  CONFIG_VERSION, REVIEWER_CLIS, CLAUDE_EFFORT, ROLE_LANES, isSameReviewer, modeOf, rolesOf, withMode,
  globalConfigPath, activeConfigPath, parseConfigDocument, readConfigFile, materializeConfig, writeConfigAtomic, validateReviewerSpec,
} from './lib/config.mjs';
import { resolveReviewOverride, resolveFallbackChain, diagnostic } from './lib/recovery.mjs';
import { APPS, installedApps, pushToolMatcher } from './lib/apps.mjs';
import { agyEfforts, discoverModelCatalog, modelMenu } from './lib/model-catalog.mjs';
import { codexHookStatus } from './lib/codex-hooks.mjs';
import { agyWorkspaceLaunchers } from './lib/reviewers/agy.mjs';
import { judgeReadiness } from './lib/plan-judge.mjs';
import { createPrompt, terminalAsk, confirmSync, CANCEL } from './lib/prompt.mjs';

const HELP = `debate.mjs setup — configure reviewers and host hooks, then check the install

Usage:
  setup                                          interactive setup wizard (manual clones)
  setup reviewers [--opencode-model <p/m>] [--write]
  setup hooks --agent claude|codex|opencode|cursor|agy [--write]
  setup doctor [--agent claude|codex|opencode|cursor|agy|other] [--cwd <dir>]

Recommended installer: npx --yes cross-agent-review (Node 22+) in your own terminal.
Global reviewer config lives at ~/.config/cross-agent-review/config.json (or $XDG_CONFIG_HOME/cross-agent-review/config.json).
Edit config.json directly for advanced overrides (lanes, fallbacks, fallbackByCli, opencodeKeepPlugins or
workflow options), then run "setup doctor" to validate it.
--write shows the change and asks y/N in an interactive terminal, keeping a *.debate-bak backup.
doctor checks the agents this computer has unless --agent selects one. It never launches reviewers or verifies sign-in.
`;

/** Fully supported hosts first, then experimental ones; the installer, help and doctor list them in this order. */
export const AGENTS = ['claude', 'codex', 'opencode', 'cursor', 'agy'];
export const HOST_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  cursor: 'Cursor (experimental)',
  agy: 'Antigravity (experimental)',
};
/** Reviewer names, kept apart from the hosts the installer offers. */
export const REVIEWER_LABELS = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', agy: 'Antigravity' };
const HOOK_TIMEOUT = 15;
const anyOf = (values) => new Intl.ListFormat('en', { type: 'disjunction' }).format(values);

export const ROLES = [
  {
    key: 'lead', name: 'Lead reviewer', effort: 'high',
    cli: 'Your most capable, deep-thinking model works best here.',
    about: [
      'Goes through your code changes and pull requests first and writes down every',
      'problem it finds. On pull requests it also makes the final call after the',
      'Challenger has pushed back, unless there is a judge. On plans, it gives a',
      'second, independent opinion. With one reviewer, it is the only one.',
      'Best fit: your most capable model, one built for deep thinking (a frontier or',
      '"reasoning" model), with high effort. This role does the most work.',
    ],
  },
  {
    key: 'challenger', name: 'Challenger', effort: 'medium or high',
    cli: 'A different model family from the Lead works best here.',
    about: [
      'Plays the skeptic. It questions each of the Lead reviewer\'s findings, flags the',
      'weak ones, and points out problems the Lead missed. On plans, it gives the first',
      'independent opinion.',
      'Best fit: a capable model from a different family than the Lead, for example',
      'Codex if the Lead is Claude. A fresh perspective catches more than a bigger',
      'model. A lighter, faster model is fine if you want to save usage, but very small',
      'models tend to just agree.',
    ],
  },
  {
    key: 'judge', name: 'Judge', effort: 'high',
    cli: 'A third model works best here.',
    about: [
      'Optional. Settles what the other two disagree on, so that neither of them rules',
      'on its own finding.',
      'Best fit: a third model, about as capable as the Lead.',
    ],
  },
];

const MODE_OPTIONS = [
  { value: 'single', label: 'One reviewer', hint: 'uses the least quota' },
  { value: 'pair', label: 'Two reviewers', hint: 'recommended, each catches what the other misses' },
  { value: 'judge', label: 'Two reviewers and a judge', hint: 'a third model settles disagreements' },
];
export const MODE_LABELS = Object.fromEntries(MODE_OPTIONS.map(({ value, label }) => [value, label]));

export const ROLES_NOTE = [
  'Cross-Agent Review asks one or two AI reviewers to look over your work before your agent',
  'shows it to you. They run in the background, through CLIs you already have signed in.',
  ...ROLES.flatMap(role => ['', role.name, ...role.about.map(line => `  ${line}`)]),
  '',
  'Effort is how long a model thinks before it answers. Higher effort is more',
  'thorough but slower, and it uses more of your plan. Press Enter to keep the',
  'CLI\'s own default.',
  '',
  'Your agent then checks every claim against the actual code before acting on it.',
  'Agreement between reviewers is not treated as proof.',
].join('\n');

// ---------- shared ----------

export function hostHomes(env = process.env) {
  const home = env.HOME || os.homedir();
  return {
    claude: env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
    codex: env.CODEX_HOME || path.join(home, '.codex'),
    cursor: path.join(home, '.cursor'),
    opencode: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode'),
    agy: path.join(home, '.gemini', 'config'),
  };
}
const HOST_BINARIES = { claude: 'claude', codex: 'codex', cursor: 'cursor-agent', opencode: 'opencode', agy: 'agy' };
/** Agents this computer has: a settings folder or the program. */
export function installedHosts() {
  const homes = hostHomes();
  return AGENTS.filter(host => fs.existsSync(homes[host]) || onPath(HOST_BINARIES[host]));
}
/** Where a host finds the skill. Antigravity reads the shared ~/.agents/skills itself, so a link would list it twice. */
export function hostSkillDir(host) {
  return path.join(['agy', 'other'].includes(host) ? path.join(os.homedir(), '.agents') : hostHomes()[host], 'skills', 'cross-agent-review');
}
const claudeHome = () => hostHomes().claude;
const codexHome = () => hostHomes().codex;
const opencodeHome = () => hostHomes().opencode;

/** The entrypoint path as the user invoked it (a catalog symlink stays a symlink), else the module's own path. */
export function invokedCli(argv1 = process.argv[1]) {
  return argv1 && path.basename(argv1) === 'debate.mjs' ? path.resolve(argv1) : CLI;
}
function realCli(invoked) { try { return fs.realpathSync(invoked); } catch { return invoked; } }
function readJsonFile(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw usage(`${file} is not valid JSON: ${e.message}; fix it before merging`); }
}
function lineDiff(before, after) {
  const old = new Set(before.split('\n'));
  const next = new Set(after.split('\n'));
  return [...before.split('\n').filter(l => !next.has(l)).map(l => `- ${l}`), ...after.split('\n').filter(l => !old.has(l)).map(l => `+ ${l}`)].join('\n');
}
export function requireTty(what = '--write') {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw usage(`${what} needs an interactive terminal; run this command yourself (in Claude Code: type ! followed by the command)`);
}

function confirmAndWrite(file, before, after, write = (f, text) => fs.writeFileSync(f, text), ask = null, summary = null) {
  if (!ask) { requireTty(); ask = terminalAsk; }
  if (before === after) { process.stdout.write(`${file}: already up to date\n`); return false; }
  process.stdout.write(`\n${file}\n${summary ?? lineDiff(before, after)}\n\n`);
  const ok = confirmSync(ask, 'Write this change?');
  if (ok === CANCEL) throw usage('input ended; stopped before writing anything further');
  if (!ok) { process.stdout.write('not written\n'); return false; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.debate-bak`);
  write(file, after);
  process.stdout.write(`wrote ${file}${fs.existsSync(`${file}.debate-bak`) ? ` (backup ${file}.debate-bak)` : ''}\n`);
  return true;
}

// ---------- reviewer selection (shared with bin/cross-agent-review.mjs) ----------

/** Build a native reviewer spec (`{ cli, model?, effort?|variant? }`). Same CLI preserves existing fallbacks. */
export function buildReviewer({ base = {}, cli, model = 'default', dial = null, value = 'none' }) {
  const spec = base?.cli === cli ? { ...base } : { cli };
  if (model === 'default') delete spec.model; else spec.model = model;
  if (dial) { if (value === 'none') delete spec[dial]; else spec[dial] = value; }
  return spec;
}

function specError(spec) {
  return validateReviewerSpec(spec, 'reviewer', 'config') ?? undefined;
}

function dialMessage(role, cli, efforts) {
  if (cli === 'opencode') return `${role.name} variant: a provider-specific name from your OpenCode config (Enter for the default)`;
  const levels = efforts ? anyOf(efforts) : cli === 'claude' ? anyOf(CLAUDE_EFFORT) : `for example ${anyOf(['low', 'medium', 'high', 'xhigh'])}`;
  return `${role.name} effort: ${levels} (${role.effort} recommended; Enter for the CLI default)`;
}

function defaultLabel(mode, available) {
  if (mode === 'single') return 'Pick one for me, with its default model';
  const askModel = `${available.slice(0, 2).includes('opencode') ? ' OpenCode will ask for a model.' : ''}${mode === 'judge' ? ' A third CLI judges, or you choose a judge next.' : ''}`;
  if (available.length === 1) return `Use ${available[0]} for both roles (works, but two model families catch more).${askModel}`;
  const [lead, challenger] = available;
  return `Use ${lead} + ${challenger} with their default models. ${REVIEWER_LABELS[lead]} leads, ${REVIEWER_LABELS[challenger]} challenges.${askModel}`;
}

function sameReviewerSpec(a, b) {
  return Boolean(a && b) && a.cli === b.cli && (a.model ?? null) === (b.model ?? null)
    && (a.effort ?? null) === (b.effort ?? null) && (a.variant ?? null) === (b.variant ?? null);
}

/** Merge chosen reviewers (the Lead, then the Challenger if there is one) into a config, keeping everything unrelated. */
export function applyReviewerPairs(current, { planPair, codePair, judge = null }) {
  const next = { ...structuredClone(current || {}), version: CONFIG_VERSION };
  const lanes = { ...next.lanes };
  codePair.forEach((code, i) => {
    const { key } = ROLES[i], [codeLane, planLane] = ROLE_LANES[key], plan = planPair[i];
    next[key] = code;
    delete lanes[codeLane];
    if (sameReviewerSpec(plan, code)) delete lanes[planLane]; else lanes[planLane] = plan;
    for (const name of Object.keys(lanes)) if (name.startsWith(`${planLane}-`)) lanes[name] = plan;
  });
  if (judge) { next.judge = judge; delete lanes[OPTIONAL_CODE_FINAL_LANE]; }
  if (Object.keys(lanes).length) next.lanes = lanes;
  else delete next.lanes;
  return next;
}

const usedLanes = (document) => {
  const { mode, lanes } = materializeConfig(document);
  return rolesOf(mode).flatMap(role => ROLE_LANES[role]).map(name => lanes[name]);
};
/** The agent starts every reviewer itself, so this setup needs no reviewer CLI. */
export const hasOnlyNativeReviewers = document => usedLanes(document).every(lane => lane?.implementer === 'native');

/** Ask through `ui`; leaving any question cancels the whole flow. */
const asker = ui => async (type, options) => {
  const answer = await ui[type](options);
  if (ui.isCancel(answer)) throw new Error('cancelled');
  return answer;
};

export const chooseMode = (ui, current) => asker(ui)('select', { message: 'How many reviewers should check your work?', options: MODE_OPTIONS, initialValue: modeOf(current) });

/** Ask for one reviewer. `taken` are the reviewers whose model it must not repeat. */
async function askReviewer(ask, { role, name, available, catalogs, initial, known, base, taken = [] }) {
  const cli = await ask('select', {
    message: `${name}: which CLI? ${role.cli}`,
    options: available.map(value => ({ value, label: REVIEWER_LABELS[value] })),
    initialValue: initial,
  });
  const isTaken = model => taken.some(other => isSameReviewer(other, buildReviewer({ cli, model })));
  const problemWith = model => specError(buildReviewer({ cli, model })) ?? (isTaken(model) ? 'One of the two reviewers already uses this model' : undefined);
  let model;
  if (cli === 'opencode') {
    model = await ask('text', {
      message: `${name} model: OpenCode provider/model`,
      validate: value => (!/^[^/\s]+\/\S+$/.test(value || '') ? 'Enter the provider/model ID from your OpenCode configuration' : problemWith(value)),
    });
  } else {
    if (!catalogs.has(cli)) catalogs.set(cli, await discoverModelCatalog(cli));
    model = await ask('select', {
      message: `${name} model${isTaken() ? `. Another reviewer uses ${REVIEWER_LABELS[cli]}'s default model, which could be one of these` : ''}`,
      options: modelMenu(cli, catalogs.get(cli), known?.implementer === cli ? known.model : null).filter(({ value }) => !isTaken(value)),
      initialValue: 'default',
    });
    if (model === 'other') model = await ask('text', { message: 'Enter another model ID', validate: value => problemWith(value || '') });
  }
  const dial = cli === 'opencode' ? 'variant' : 'effort';
  const efforts = cli === 'agy' ? agyEfforts(catalogs.get(cli) ?? [], model) : null;
  const value = efforts?.length !== 0 ? await ask('text', {
    message: dialMessage({ ...role, name }, cli, efforts),
    defaultValue: 'none',
    validate: v => (efforts && v && v !== 'none' && !efforts.includes(v) ? `${model} supports ${anyOf(efforts)}` : undefined) ?? specError(buildReviewer({ cli, model: model || 'default', dial, value: v || 'none' })),
  }) : 'none';
  return buildReviewer({ base, cli, model: model || 'default', dial, value: value || 'none' });
}

/** Fill the roles the mode still misses with the installed CLIs, asking only for what has no default. */
export async function defaultReviewers(ui, { available, current, mode = modeOf(current), agents }) {
  const wanted = withMode(current, mode);
  if (hasOnlyNativeReviewers(wanted)) return wanted;
  const ask = asker(ui);
  const agent = mode === 'single' && agents.length > 1 && available.length > 1 && !materializeConfig(current).lanes['review-main'] ? await ask('select', {
    message: 'Which agent do you code with most? Setup picks a different one as the reviewer.',
    options: agents.map(value => ({ value, label: HOST_LABELS[value] ?? 'Another agent' })), initialValue: agents[0],
  }) : agents[0];
  let { config, templates } = proposeDefaultConfig(available, current, { mode, agent });
  if (Object.keys(templates).length) {
    const opencodeModel = await ask('text', {
      message: 'Which model should OpenCode review with? Enter provider/model',
      validate: model => (specError({ cli: 'opencode', model: model || undefined }) ? 'Enter the provider/model ID from your OpenCode configuration' : undefined),
    });
    ({ config } = proposeDefaultConfig(available, current, { mode, agent, opencodeModel }));
  }
  if (mode !== 'judge' || materializeConfig(config).lanes[OPTIONAL_CODE_FINAL_LANE]) return config;
  return withMode({ ...config, judge: await askReviewer(ask, judgeQuestion(config, available)) }, mode);
}

function judgeQuestion(config, available, taken = usedLanes(config).filter(Boolean)) {
  const free = available.find(cli => !taken.some(other => (other.cli ?? other.implementer) === cli));
  return { role: ROLES[2], name: ROLES[2].name, available, catalogs: new Map(), initial: config.judge?.cli ?? free ?? available[0], known: materializeConfig(config).lanes[OPTIONAL_CODE_FINAL_LANE], base: config.judge, taken };
}

/** Shared interactive reviewer selection used by both `npx cross-agent-review` and `debate.mjs setup`. */
export async function chooseReviewers(ui, { available, current, agents = installedHosts() }) {
  const ask = asker(ui);
  const withNative = async (config) => {
    const apps = installedApps().map(app => app.label).join(' and ');
    if (!apps) return config;
    const nativeReviewers = await ask('confirm', {
      message: `In ${apps}, let your agent start the reviewers itself, so you can watch them? They then use your own settings and permissions instead of running isolated in the background.`,
      initialValue: config.options?.nativeReviewers === true,
    });
    return nativeReviewers || config.options?.nativeReviewers ? { ...config, options: { ...config.options, nativeReviewers } } : config;
  };
  if (!available.length && usedLanes(current).every(Boolean)) return structuredClone(current);
  const mode = await chooseMode(ui, current);
  const wanted = withMode(current, mode), used = usedLanes(wanted), isComplete = used.every(Boolean);
  const label = isComplete ? 'Keep my current reviewers' : used.some(Boolean) ? 'Keep my current reviewers and add what is missing' : defaultLabel(mode, available);
  const choice = await ask('select', {
    message: 'Who should review your work?',
    options: [
      { value: 'default', label, hint: 'recommended' },
      { value: 'custom', label: 'Choose reviewers and models for plans and code' },
    ],
  });
  if (choice === 'default') return withNative(isComplete ? structuredClone(wanted) : await defaultReviewers(ui, { available, current, mode, agents }));

  const { lanes } = materializeConfig(current), catalogs = new Map();
  const choosePair = async (stage, initial = []) => {
    const pair = [];
    for (const [i, role] of ROLES.slice(0, mode === 'single' ? 1 : 2).entries()) {
      pair.push(await askReviewer(ask, {
        role, name: `${stage === 'plan' ? 'Plan' : 'Code'} review · ${mode === 'single' ? 'Reviewer' : role.name}`, available, catalogs,
        initial: initial[i]?.cli ?? available[i % available.length], known: lanes[ROLE_LANES[role.key][stage === 'plan' ? 1 : 0]], base: stage === 'code' ? current?.[role.key] : {},
      }));
    }
    return pair;
  };
  const planPair = await choosePair('plan');
  const codePair = await ask('select', {
    message: 'Code reviews: use the same reviewers as plans?',
    options: [
      { value: 'same', label: 'Yes, same CLIs, models, and effort' },
      { value: 'separate', label: 'No, choose code reviewers separately', hint: 'for example, lighter models or lower effort' },
    ],
  }) === 'separate' ? await choosePair('code', planPair) : planPair;
  const judge = mode === 'judge' ? await askReviewer(ask, judgeQuestion(current, available, [...planPair, ...codePair])) : null;
  return withNative(withMode(applyReviewerPairs(current, { planPair, codePair, judge }), mode));
}

/** What is worth knowing about the reviewers in use: one that checks its own agent's work, or two that are the same model. */
export function reviewerWarnings({ mode, lanes }, agents) {
  const [lead, challenger, judge] = rolesOf(mode).map(role => lanes[ROLE_LANES[role][0]]);
  if (mode === 'single') {
    const own = agents.find(agent => agent === (lead?.provider ?? lead?.implementer));
    return own ? [`When you work in ${(HOST_LABELS[own] ?? 'another agent').replace(' (experimental)', '')}, it reviews its own work, in a separate session.`] : [];
  }
  return [
    ...(isSameReviewer(lead, challenger) ? ['Both reviewers use the same model. Two model families catch more.'] : []),
    ...(isSameReviewer(judge, lead) || isSameReviewer(judge, challenger) ? [`The judge uses the same model as the ${isSameReviewer(judge, lead) ? 'Lead' : 'Challenger'}. A third model judges more independently.`] : []),
  ];
}

// ---------- reviewers (non-interactive proposal) ----------

/**
 * Fill the roles that `mode` uses and nobody has yet, or that only have one of their two lanes. A single reviewer is
 * preferably not the CLI of `agent`, the agent whose work it checks. A judge is only proposed when a third CLI can
 * judge with its default model.
 */
export function proposeDefaultConfig(available, current = null, { mode = modeOf(current), agent = null, opencodeModel = null } = {}) {
  const order = REVIEWER_CLIS.filter(c => available.includes(c));
  const warnings = order.length === 1 && mode !== 'single' ? [`only ${order[0]} is available: supported single-CLI setup; identical model choices limit reviewer diversity`] : [];
  const next = { ...structuredClone(current || {}), version: CONFIG_VERSION };
  if (!order.length && !hasOnlyNativeReviewers(withMode(next, mode))) throw usage(`no reviewer CLI found on PATH (${REVIEWER_CLIS.join(', ')})`);
  const { lanes } = materializeConfig(next), templates = {};
  const existing = Object.fromEntries(rolesOf(mode).map(role => [role, ROLE_LANES[role].filter(name => lanes[name])]));
  const used = Object.values(existing).flat().map(name => lanes[name].provider ?? lanes[name].implementer);
  let added = false;
  for (const [role, names] of Object.entries(existing)) {
    if (names.length === ROLE_LANES[role].length) continue;
    if (names.length) { next[role] = structuredClone(next.lanes[names[0]]); added = true; continue; }
    const free = order.find(cli => !used.includes(cli) && !(mode === 'single' && cli === agent));
    const cli = free ?? (role === 'judge' ? null : order[0]);
    if (!cli || (role === 'judge' && cli === 'opencode')) continue;
    used.push(cli);
    if (cli === 'opencode' && !opencodeModel) { templates[role] = { cli, model: '<provider/model>' }; continue; }
    next[role] = cli === 'opencode' ? { cli, model: opencodeModel } : { cli };
    added = true;
  }
  return { config: withMode(next, mode), added, templates, warnings };
}

/** Per seat, which CLIs review its plans, flagging a secondary that repeats the primary reviewer's model or the seat's own CLI. */
export function seatPairs(lanes, seats, mode) {
  return seats.map(seat => {
    const [first, second] = planLaneNames(seat, { lanes, mode }).map(name => lanes[name]);
    if (mode === 'single') return `seat ${seat}: plan reviewer ${first?.provider ?? first?.implementer ?? 'missing'}${first?.implementer === seat ? " (the seat's own CLI; review runs in a separate session)" : ''}`;
    const primary = first?.implementer ?? null;
    const secondary = second?.implementer ?? null;
    const repeatsPrimary = secondary && secondary === primary && (second.model ?? null) === (first.model ?? null);
    let note = '';
    if (repeatsPrimary) note = ' (secondary repeats the primary reviewer: supported, with limited model diversity)';
    else if (secondary === seat) note = " (secondary is the seat's own CLI; review runs in a separate session)";
    return `seat ${seat}: plan reviewers ${first?.provider ?? primary ?? 'missing'} and ${second?.provider ?? secondary ?? 'missing'}${note}`;
  });
}

export async function reviewersCommand(flags, ask = null) {
  if (flags.opencodeModel && !/^[^/\s]+\/\S+$/.test(flags.opencodeModel)) throw usage('--opencode-model must be provider/model');
  const file = globalConfigPath();
  const current = readConfigFile()?.document ?? { version: CONFIG_VERSION };
  const available = REVIEWER_CLIS.filter(onPath);
  const proposal = proposeDefaultConfig(available, current, { opencodeModel: flags.opencodeModel });
  const parsed = parseConfigDocument(JSON.stringify(proposal.config), 'proposed config');
  if (!parsed.ok) throw usage(parsed.error);
  const out = process.stdout;
  out.write(`reviewer CLIs on PATH: ${available.join(', ') || 'none'}\nconfig: ${file}\n`);
  for (const w of proposal.warnings) out.write(`warning: ${w}\n`);
  if (Object.keys(proposal.templates).length) {
    out.write(`\nopencode reviewers need a model; rerun with --opencode-model <provider/model>. Template:\n${JSON.stringify(proposal.templates, null, 2)}\n`);
    throw usage('--opencode-model <provider/model> is required for the opencode reviewers above; nothing was written');
  }
  const { lanes: mergedLanes, mode } = materializeConfig(parsed.document);
  if (!proposal.added) out.write('reviewers are already configured; nothing to add\n');
  else out.write(`\nreviewers to configure:\n${JSON.stringify(parsed.document, null, 2)}\n`);
  for (const line of seatPairs(mergedLanes, available.filter(cli => AGENTS.includes(cli)), mode)) out.write(`${line}\n`);
  if (flags.write && proposal.added) {
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    confirmAndWrite(file, before, `${JSON.stringify(parsed.document, null, 2)}\n`, (f) => writeConfigAtomic(f, parsed.document), ask);
  } else if (proposal.added) {
    out.write('\ndry run: add --write in your own terminal to apply\n');
  }
  return 0;
}

// ---------- OpenCode isolation doctor helpers ----------

function keptPluginProblem(files) {
  const names = new Set();
  for (const file of files) {
    if (!path.isAbsolute(file)) return `a kept plugin needs an absolute path: ${file}`;
    if (!['.js', '.ts'].includes(path.extname(file))) return `a kept plugin must be a .js or .ts file (OpenCode loads no other): ${file}`;
    try { fs.accessSync(file, fs.constants.R_OK); if (!fs.statSync(file).isFile()) throw new Error(); } catch { return `a kept plugin is not a readable regular file: ${file}`; }
    const name = path.basename(file).toLowerCase();
    if (names.has(name)) return `two kept plugins are called ${path.basename(file)}`;
    names.add(name);
  }
  return null;
}

function isolatedOpencodeModels(keep) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-opencode-isolated-'));
  try {
    fs.mkdirSync(path.join(dir, 'config', 'plugins'), { recursive: true });
    for (const file of keep) fs.copyFileSync(file, path.join(dir, 'config', 'plugins', path.basename(file)));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^OPENCODE_(CONFIG|CONFIG_CONTENT|CONFIG_PROJECT_DISABLE|CONFIG_DIR|DISABLE_PROJECT_CONFIG|DISABLE_CLAUDE_CODE)$/i.test(key)));
    const r = spawnSync('opencode', ['models', '--standalone'], {
      cwd: dir, encoding: 'utf8', timeout: 120_000,
      env: { ...env, OPENCODE_CONFIG_DIR: path.join(dir, 'config'), OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1' },
    });
    if (r.error || r.status !== 0) return { error: `opencode models --standalone failed: ${(r.error?.message || r.stderr || `exit ${r.status}`).trim().split('\n').pop()}` };
    return { models: new Set(r.stdout.split('\n').map(line => line.trim()).filter(line => /^\S+\/\S+$/.test(line))) };
  } catch (e) {
    return { error: e.message };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function opencodeIsolationRows(checks, optionalChecks = []) {
  const opencodeModels = list => list.filter(c => c.ok && c.entry?.implementer === 'opencode' && c.entry.model).map(c => c.entry.model);
  const required = new Set(opencodeModels(checks));
  const models = [...new Set([...required, ...opencodeModels(optionalChecks)])];
  if (!models.length) return [];
  const major = opencodeMajor();
  const severity = required.size ? 'fail' : 'warn';
  if (major !== null && major < 2) return [['warn', 'opencode isolation', `not isolated: opencode ${major} has no private server, so reviewers load your OpenCode config, plugins and instructions`]];
  let keep;
  try { keep = readSettings().opencodeKeepPlugins ?? []; } catch (e) { return [[severity, 'opencode isolation', e.message]]; }
  const problem = keptPluginProblem(keep);
  if (problem) return [[severity, 'opencode isolation', `${problem}; reviewers will refuse to start. Update opencodeKeepPlugins in ${activeConfigPath()}`]];
  const listed = isolatedOpencodeModels(keep);
  if (listed.error) return [[severity, 'opencode isolation', listed.error]];
  const missing = models.filter(model => !listed.models.has(model.split('#')[0]));
  const rows = [['ok', 'opencode isolation', `reviewers run on a private server keeping ${keep.length ? keep.join(', ') : 'no plugins'}`]];
  if (missing.length) {
    let plugins = [];
    try { plugins = fs.readdirSync(path.join(opencodeHome(), 'plugins')).filter(name => /\.(js|ts)$/.test(name)).map(name => path.join(opencodeHome(), 'plugins', name)); } catch { plugins = []; }
    const hint = plugins.length ? ` If a plugin defines its provider, add it to opencodeKeepPlugins in ${activeConfigPath()}; your plugins: ${plugins.join(', ')}.` : ` Add the provider plugin path to opencodeKeepPlugins in ${activeConfigPath()}.`;
    for (const model of missing) rows.push([required.has(model) ? 'fail' : 'warn', `isolated ${model}`, `not available to an isolated reviewer.${hint}`]);
  }
  return rows;
}

/** Antigravity reviewers skip ~/.gemini, but agy always runs the repository's own hooks and MCP servers. */
function agyIsolationRows(cwd, checks) {
  if (!checks.some(check => check.ok && check.entry?.implementer === 'agy')) return [];
  const launchers = agyWorkspaceLaunchers(cwd);
  if (launchers.length) return [['warn', 'agy isolation', `agy refuses plan and judge reviews here: it would run ${launchers.join(', ')}`]];
  return [['ok', 'agy isolation', `reviewers use their own config in ${path.join(debateHome(), 'agy-home')}`]];
}

// ---------- hooks ----------

export const marker = (agent) => `debate.mjs" hook ${agent}`;
/** The skill's name before 1.0, which old installations still use for their folder, links and hook commands. */
export const LEGACY_NAME = 'cross-debate';
const LEGACY_CLI = `/skills/${LEGACY_NAME}/scripts/debate.mjs"`;
/** Whether a host's settings file still runs our hooks from the old folder. JSON escapes the quote, the OpenCode plugin does not. */
export const hasLegacyHooks = (agent, text) => text.replaceAll('\\"', '"').includes(`${LEGACY_CLI} hook ${agent}`);
function hookCommand(cli, agent, event) { return `node ${JSON.stringify(cli)} hook ${agent} ${event}`; }

/** Hook entries per agent: { file, events: { event: [{ matcher?, command }] }, allow? }. */
export function hookEntries(agent, cli) {
  if (/[$`"\\]/.test(cli)) throw usage(`the install path ${cli} contains $, \`, " or \\, which the shell expands inside the double-quoted commands agents run; rename or move the skill directory`);
  const cmd = (event) => hookCommand(cli, agent, event);
  // Its own group, last: the entries before it keep the text and position that Codex users already trusted.
  const pushMatcher = pushToolMatcher(agent);
  const appPush = pushMatcher ? [{ matcher: pushMatcher, command: cmd('PreToolUse') }] : [];
  if (agent === 'claude') {
    return {
      file: path.join(claudeHome(), 'settings.json'),
      events: {
        PreToolUse: [{ matcher: 'Bash', command: cmd('PreToolUse') }, { matcher: 'ExitPlanMode', command: cmd('PreToolUse') }, ...appPush],
        SessionStart: [{ command: cmd('SessionStart') }], UserPromptSubmit: [{ command: cmd('UserPromptSubmit') }], Stop: [{ command: cmd('Stop') }],
      },
      allow: [...new Set([cli, realCli(cli)])].map(p => `Bash(node ${JSON.stringify(p)}:*)`),
    };
  }
  if (agent === 'codex') {
    return {
      file: path.join(codexHome(), 'hooks.json'),
      events: {
        PreToolUse: [{ matcher: '^Bash$', command: cmd('PreToolUse') }, ...appPush],
        SessionStart: [{ command: cmd('SessionStart') }], UserPromptSubmit: [{ command: cmd('UserPromptSubmit') }], Stop: [{ command: cmd('Stop') }],
      },
    };
  }
  if (agent === 'cursor') return { file: path.join(os.homedir(), '.cursor', 'hooks.json'), events: { beforeShellExecution: [{ command: cmd('beforeShellExecution') }] } };
  if (agent === 'opencode') return { file: path.join(opencodeHome(), 'plugins', 'debate.js'), events: Object.fromEntries(['session.start', 'session.prompt', 'tool.execute.before', 'session.idle'].map(event => [event, [{ command: cmd(event) }]])) };
  if (agent === 'agy') {
    return {
      file: path.join(hostHomes().agy, 'hooks.json'),
      events: { SessionStart: [{ command: cmd('SessionStart') }], PreInvocation: [{ command: cmd('PreInvocation') }], PreToolUse: [{ matcher: 'run_command', command: cmd('PreToolUse') }], Stop: [{ command: cmd('Stop') }] },
    };
  }
  throw usage(`--agent must be one of ${AGENTS.join('|')}`);
}

/** Merge our entries into a host hook document, replacing earlier debate entries for that agent; no entries only removes them. Idempotent. */
export function mergeHooks(agent, doc, entries) {
  const out = JSON.parse(JSON.stringify(doc || {}));
  if (agent === 'agy') {
    if (hasLegacyHooks(agent, JSON.stringify(out[LEGACY_NAME] ?? null))) delete out[LEGACY_NAME];
    if (!Object.keys(entries.events).length) return out;
    // One named entry per tool; only tool events take a matcher group.
    out['cross-agent-review'] = Object.fromEntries(Object.entries(entries.events).map(([event, list]) => [event, list.map(({ matcher, command }) => {
      const hook = { type: 'command', command, timeout: HOOK_TIMEOUT };
      return matcher ? { matcher, hooks: [hook] } : hook;
    })]));
    return out;
  }
  const ours = (command) => typeof command === 'string' && command.includes(marker(agent));
  out.hooks = out.hooks && typeof out.hooks === 'object' ? out.hooks : {};
  if (agent === 'cursor') {
    out.version = out.version ?? 1;
    for (const [event, list] of Object.entries(out.hooks)) if (Array.isArray(list)) out.hooks[event] = list.filter(h => !ours(h.command));
    for (const [event, list] of Object.entries(entries.events)) {
      out.hooks[event] = [...(out.hooks[event] || []), ...list.map(({ command }) => ({ command }))];
    }
    return out;
  }
  for (const [event, groups] of Object.entries(out.hooks)) {
    if (!Array.isArray(groups)) continue;
    out.hooks[event] = groups.map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !ours(h.command)) })).filter(g => g.hooks.length);
  }
  for (const [event, list] of Object.entries(entries.events)) {
    out.hooks[event] = [...(out.hooks[event] || []), ...list.map(({ matcher, command }) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT }] }))];
  }
  if (Array.isArray(out.permissions?.allow)) out.permissions.allow = out.permissions.allow.filter(rule => typeof rule !== 'string' || !rule.includes(LEGACY_CLI));
  if (entries.allow) {
    out.permissions = out.permissions && typeof out.permissions === 'object' ? out.permissions : {};
    out.permissions.allow = [...new Set([...(out.permissions.allow || []), ...entries.allow])];
  }
  return out;
}

/** OpenCode 2.x changed the plugin API; generate the 1.x shape only when opencode reports 1.x. */
export function opencodePlugin(cli, major = opencodeMajor()) {
  const header = `// Generated by: node ${JSON.stringify(cli)} setup hooks --agent opencode
// Runs:${hookCommand(cli, 'opencode', 'tool.execute.before')}
// Debate Git gate: blocks a shell call the hook denies. Fails open when the hook cannot run.
import { ${major === 1 ? '' : 'execFile, '}spawnSync } from 'node:child_process';
import path from 'node:path';

const CLI = ${JSON.stringify(cli)};

function gate(payload) {
  const r = spawnSync('node', [CLI, 'hook', 'opencode', 'tool.execute.before'], { input: JSON.stringify(payload), encoding: 'utf8', timeout: ${HOOK_TIMEOUT * 1000} });
  let decision = null;
  try { decision = JSON.parse(r.stdout); } catch { decision = null; }
  if (decision && decision.deny) throw new Error(decision.reason);
}
`;
  if (major === 1) return `${header}
// OpenCode 1.x plugin shape.
export const DebateGitGate = async ({ directory }) => ({
  'tool.execute.before': async (input, output) => {
    if (input.tool !== 'bash') return;
    gate({ sessionID: input.sessionID, directory, tool: input.tool, args: output.args });
  },
});
`;
  return `${header}
// OpenCode 2.x plugin shape. The shell hook sees the directory a command really runs in (a cd tool call or
// workdir moves it away from ctx.location) but not the session, so the tool hook queues the session by command.
// Each check can consume a push approval, so the gate runs once, in the shell hook. A shell with no queued tool
// call, or a command queued by more than one session, is gated as a session that owns nothing: candidate commits
// are denied and pushes still need an approval. An entry lives only until its tool call ends, so a later shell
// cannot inherit a call that never started one. A relative cwd resolves against the session's current directory,
// which plugins cannot read, so the hook denies Git mutations there. The payload names the tool bash, which every
// cross-debate version gates (0.5.6 and earlier ignore shell), so a plugin newer than its install still blocks.
const UNATTRIBUTED = 'opencode-unattributed';
const queued = new Map();

// Session hooks (OpenCode ${OPENCODE_SESSION_HOOKS_MIN} or later): reminder at each prompt, plan and code gates when the session
// goes idle. One server hosts many sessions, so these run asynchronously, and any failure passes.
const SOURCE = 'cross-agent-review';
const sessions = new Map();
const warn = (what, error) => process.stderr.write('cross-agent-review: ' + what + ': ' + (error?.message ?? error) + '\\n');
function stateOf(sessionID) {
  if (!sessions.has(sessionID)) sessions.set(sessionID, { started: false, prompts: 0, reminder: null, blocked: false, sent: null });
  return sessions.get(sessionID);
}
function decide(event, payload) {
  return new Promise((resolve) => {
    const child = execFile('node', [CLI, 'hook', 'opencode', event], { encoding: 'utf8', timeout: ${HOOK_TIMEOUT * 1000} }, (error, stdout) => {
      try { resolve(JSON.parse(stdout)); } catch { if (error) warn(event, error); resolve(null); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}
async function describe(ctx, sessionID) {
  const info = await ctx.session.get({ sessionID });
  return { sessionID, directory: info?.location?.directory ?? ctx.location?.directory, agent: info?.agent, parentID: info?.parentID };
}
async function onPrompt(ctx, event) {
  const state = stateOf(event.sessionID);
  // The gate's own message is not a user prompt: it must not advance the generation or re-arm the block.
  if (event.metadata?.source === SOURCE || (state.sent !== null && event.prompt?.text === state.sent)) return;
  Object.assign(state, { prompts: state.prompts + 1, blocked: false, sent: null });
  const payload = await describe(ctx, event.sessionID);
  if (payload.parentID) return; // subagents are never gated, so skip the hook processes
  if (!state.started) {
    state.started = true;
    await decide('session.start', payload);
  }
  state.reminder = (await decide('session.prompt', { ...payload, promptText: event.prompt?.text }))?.context ?? null;
}
function onContext(event) {
  const reminder = sessions.get(event.sessionID)?.reminder;
  if (reminder) event.system.push({ type: 'text', text: reminder });
}
async function onIdle(ctx, event) {
  const { sessionID } = event;
  // A subagent this session started wakes it again when it reports back, and this hook runs again then.
  if (event.background?.some(work => work.kind === 'subagent' && work.sessionID === sessionID)) return;
  const state = stateOf(sessionID), { prompts } = state;
  state.sent = null;
  const payload = await describe(ctx, sessionID);
  if (payload.parentID) return;
  const last = (await ctx.session.context({ sessionID })).findLast(message => message.type === 'assistant');
  if (!last || last.error || last.finish === 'error') return; // never restart a turn the user stopped or that failed
  const lastMessage = last.content.filter(part => part.type === 'text').map(part => part.text).join('\\n');
  const decision = await decide('session.idle', { ...payload, agent: last.agent, stopHookActive: state.blocked, lastMessage });
  if (!decision?.block || state.prompts !== prompts) return; // a prompt that arrived meanwhile gets its own idle check
  Object.assign(state, { blocked: true, sent: decision.reason });
  await ctx.session.synthetic({ sessionID, text: decision.reason, description: 'cross-agent-review: review required', metadata: { source: SOURCE } });
}

export default {
  id: 'debate-git-gate',
  async setup(ctx) {
    await ctx.tool.hook('execute.before', (event) => {
      if ((event.tool !== 'shell' && event.tool !== 'bash') || typeof event.input?.command !== 'string') return;
      if (!queued.has(event.input.command)) queued.set(event.input.command, []);
      queued.get(event.input.command).push(event.sessionID);
    });
    await ctx.tool.hook('execute.after', (event) => {
      const queue = queued.get(event.input?.command);
      const at = queue ? queue.indexOf(event.sessionID) : -1;
      if (at !== -1) queue.splice(at, 1);
      if (queue && queue.length === 0) queued.delete(event.input.command);
    });
    await ctx.shell.hook('create.before', (event) => {
      const queue = queued.get(event.command) ?? [];
      const sessionID = new Set(queue).size === 1 ? queue[0] : UNATTRIBUTED;
      queue.shift();
      if (queue.length === 0) queued.delete(event.command);
      const known = typeof event.cwd === 'string' && path.isAbsolute(event.cwd);
      gate({ sessionID, directory: known ? event.cwd : ctx.location?.directory, cwdUnknown: !known, tool: 'bash', args: { command: event.command } });
    });
    for (const [name, handler] of [['prompt', event => onPrompt(ctx, event)], ['context', onContext], ['experimental.idle', event => onIdle(ctx, event)]]) {
      try {
        await ctx.session.hook(name, async (event) => {
          try { await handler(event); } catch (error) { warn(name + ' hook passed', error); }
        });
      } catch (error) { warn(name + ' hook unavailable, Git gate only', error); }
    }
  },
};
`;
}
export const opencodePluginMajor = text => (/^export default \{/m.test(text) ? 2 : 1);
const OPENCODE_GIT_GATE_ONLY = `Git commit/push gate only on this version; plan and code gates need OpenCode ${OPENCODE_SESSION_HOOKS_MIN} or later`;

export function hooksCommand(flags, ask = null) {
  if (!AGENTS.includes(flags.agent)) throw usage(`--agent must be one of ${AGENTS.join('|')}`);
  const agent = flags.agent;
  const cli = invokedCli();
  const real = realCli(cli);
  const entries = hookEntries(agent, cli);
  const out = process.stdout;
  out.write(`agent: ${agent}${agent === 'cursor' ? ' (experimental: Git commit/push gate only)' : agent === 'agy' ? ' (experimental)' : agent === 'opencode' && opencodeHasSessionHooks() === false ? ` (${OPENCODE_GIT_GATE_ONLY})` : ''}\nentrypoint as invoked: ${cli}\n`);
  if (real !== cli) out.write(`realpath: ${real} (allowlists match literally; the hook commands use the invoked path)\n`);
  out.write(`file: ${entries.file}\n`);
  let before = '';
  let after;
  if (agent === 'opencode') {
    if (fs.existsSync(entries.file)) {
      before = fs.readFileSync(entries.file, 'utf8');
      if (!before.includes(marker(agent))) throw usage(`${entries.file} exists and was not generated by debate setup; move it aside first`);
    }
    after = opencodePlugin(cli);
  } else {
    const doc = readJsonFile(entries.file);
    before = doc ? `${JSON.stringify(doc, null, 2)}\n` : '';
    after = `${JSON.stringify(mergeHooks(agent, doc, entries), null, 2)}\n`;
  }
  if (!flags.write) out.write(`\nentries:\n${agent === 'opencode' ? after : JSON.stringify(mergeHooks(agent, {}, entries), null, 2)}\n`);
  if (entries.allow && !flags.write) out.write(`\npermission allowlist (settings.json permissions.allow):\n${entries.allow.map(a => `  ${a}`).join('\n')}\n`);
  if (agent === 'codex') {
    out.write(`\nAdd to ${path.join(codexHome(), 'config.toml')} yourself (setup hooks never edits TOML; use npx --yes cross-agent-review to merge automatically):\n[features]\nhooks = true\n\n[sandbox_workspace_write]\nwritable_roots = [${JSON.stringify(debateHome())}]\n`);
    out.write('Codex skips new or changed hook definitions until you trust them: start Codex, run /hooks and trust them.\n');
  }
  if (flags.write) confirmAndWrite(entries.file, before, after, undefined, ask);
  else out.write('\ndry run: add --write in your own terminal to merge, then restart the agent\n');
  return 0;
}

// ---------- doctor & readiness ----------

const codeLanes = mode => rolesOf(mode).map(role => ROLE_LANES[role][0]);
/** Code lanes that a GitHub PR review cannot use: it skips native reviewers, so each lane needs another one in its chain. */
function pullRequestGaps(cwd, config, settings) {
  return codeLanes(config.mode).filter(lane => config.lanes[lane]?.implementer === 'native'
    && resolveFallbackChain(cwd, lane, { config, settings }).every(({ implementer }) => implementer === 'native'));
}
/** Check the effective reviewers without writing settings or launching a reviewer. */
export async function reviewerReadiness(cwd, { globalConfig, seats = AGENTS } = {}) {
  let config;
  let settings;
  try {
    if (globalConfig !== undefined) {
      const parsed = parseConfigDocument(JSON.stringify(globalConfig), 'proposed reviewer settings');
      if (!parsed.ok) throw new Error(parsed.error);
      const materialized = materializeConfig(parsed.document);
      config = { version: CONFIG_VERSION, globalPath: globalConfigPath(), globalPresent: true, ...materialized };
      settings = materialized.settings;
    } else {
      config = loadLaneConfig(cwd);
      settings = config.settings ?? readSettings();
    }
  } catch (error) {
    return { ok: false, fallbackOk: false, mode: 'pair', lanes: {}, checks: [{ lane: 'configuration', ok: false, error: error.message }], fallbackChecks: [], optionalChecks: [] };
  }

  const names = new Set([
    ...seats.flatMap(seat => planLaneNames(seat, config)),
    ...codeLanes(config.mode),
  ]);
  const checks = [...names].map(lane => {
    const entry = config.lanes[lane];
    try {
      resolveReviewOverride(cwd, lane, { config });
      if (!reviewerInstalled(entry.implementer)) throw new Error(`reviewer lane ${lane}: ${entry.implementer} is not on PATH; install it or choose another reviewer`);
      return { lane, entry, ok: true };
    } catch (error) { return { lane, entry, ok: false, error: error.message }; }
  });

  const fallbackChecks = [];
  const checkFallbackTarget = (alt) => {
    if (typeof alt === 'string') {
      const entry = config.lanes[alt];
      resolveReviewOverride(cwd, alt, { config });
      if (!reviewerInstalled(entry.implementer)) throw new Error(`fallback lane ${alt}: ${entry.implementer} is not on PATH; install it or choose another reviewer`);
      return { label: alt, entry };
    }
    const entry = { implementer: alt.cli, source: 'global', ...(alt.provider ? { provider: alt.provider } : {}), ...(alt.model ? { model: alt.model } : {}), ...(alt.effort ? { effort: alt.effort } : {}), ...(alt.variant ? { variant: alt.variant } : {}) };
    if (!reviewerInstalled(entry.implementer)) throw new Error(`fallback reviewer ${entry.implementer}: ${entry.implementer} is not on PATH; install it or choose another reviewer`);
    return { label: [alt.cli, alt.model].filter(Boolean).join('/'), entry };
  };

  const recordFallbacks = (kind, map, warningFor = null) => {
    if (!map) return;
    for (const [primary, targets] of Object.entries(map)) {
      for (const alt of targets) {
        try {
          const { label, entry } = checkFallbackTarget(alt);
          const warning = warningFor ? warningFor(primary, entry) : null;
          fallbackChecks.push({ kind, primary, lane: label, entry, ok: true, ...(warning ? { warning } : {}) });
        } catch (error) {
          const fallbackLabel = typeof alt === 'string' ? alt : [alt?.cli, alt?.model].filter(Boolean).join('/');
          fallbackChecks.push({ kind, primary, lane: fallbackLabel, entry: typeof alt === 'string' ? config.lanes[alt] : null, ok: false, error: error.message });
        }
      }
    }
  };
  recordFallbacks('lane', settings?.fallbackLanes);
  recordFallbacks('cli', settings?.fallbackByCli, (cli, entry) => (
    entry.implementer === cli
      ? `uses the same CLI (${cli}); a CLI-wide usage limit will usually affect it unless it routes to an independent provider`
      : null
  ));

  const fallbackOk = fallbackChecks.every(check => check.ok);
  return {
    ok: checks.every(check => check.ok),
    fallbackOk,
    nativeReviewers: settings?.nativeReviewers === true,
    pullRequestGaps: fallbackOk ? pullRequestGaps(cwd, config, settings) : [],
    mode: config.mode,
    lanes: config.lanes,
    checks,
    fallbackChecks,
    optionalChecks: [judgeReadiness(cwd, config)],
  };
}

async function codexTrustRow(file) {
  const events = Object.keys(hookEntries('codex', invokedCli()).events);
  const status = await codexHookStatus({ owns: command => command.includes(marker('codex')), events });
  const what = 'codex hook trust';
  if (!status) return ['warn', what, 'unverified: Codex app-server unavailable'];
  if (!status.hooks.length) return ['warn', what, `defined in ${file} but not reported by Codex; check that Codex loads that file (run /hooks), then rerun the installer`];
  const untrusted = status.hooks.filter(hook => hook.trustStatus !== 'trusted').map(hook => `${hook.key} (${hook.trustStatus})`);
  if (!untrusted.length && !status.missing.length) return ['ok', what, `${status.hooks.length} hooks trusted`];
  const problems = [...untrusted, ...status.missing.map(event => `${event} (missing)`)];
  return ['warn', what, `${problems.join(', ')}; rerun the installer or run /hooks in Codex`];
}

export async function doctorCommand(flags) {
  if (flags.agent !== undefined && !SEATS.includes(flags.agent)) throw usage(`--agent must be one of ${SEATS.join('|')}`);
  const found = installedHosts();
  // Without an agent that has hooks, the reviewers are still checked, as any other agent would use them.
  const seats = flags.agent ? [flags.agent] : found.length ? found : ['other'];
  const cwd = path.resolve(flags.cwd || process.cwd());
  const rows = [];
  const add = (level, what, detail) => rows.push({ level, what, detail });
  add('ok', 'cross-agent-review', skillVersion());
  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 18 ? 'ok' : 'fail', 'node', `${process.versions.node}${major >= 18 ? '' : ' (need 18+)'}`);
  const gitv = spawnSync('git', ['--version'], { encoding: 'utf8' });
  add(gitv.status === 0 ? 'ok' : 'fail', 'git', gitv.status === 0 ? gitv.stdout.trim() : 'not found');
  const gh = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8' });
  add(gh.status === 0 ? 'ok' : 'warn', 'gh', gh.error ? 'not installed (needed for PR review and approve-delete)' : gh.status === 0 ? 'authenticated' : 'not authenticated (needed for PR review and approve-delete)');
  for (const name of [LEGACY_NAME, 'debate']) {
    const legacyDir = path.join(os.homedir(), '.agents', 'skills', name);
    if (fs.existsSync(legacyDir)) add('warn', 'legacy skill', `old ${legacyDir} directory found; ${name === LEGACY_NAME ? 'run npx --yes cross-agent-review in your own terminal to finish the move' : 'remove it if you no longer need the old skill name'}`);
  }
  const available = REVIEWER_CLIS.filter(onPath);
  const { ok: isReady, mode, lanes, checks, fallbackChecks = [], optionalChecks = [], nativeReviewers, pullRequestGaps: gaps = [] } = await reviewerReadiness(cwd, { seats });
  add('ok', 'config', `${activeConfigPath()} (${MODE_LABELS[mode].toLowerCase()})`);
  add(available.length ? 'ok' : isReady ? 'warn' : 'fail', 'reviewer CLIs', available.join(', ') || `none on PATH${isReady ? '; your agent starts every reviewer itself' : ''}`);
  const scope = repositoryScope(cwd);
  add(scope.warnings.length ? 'warn' : 'ok', 'automatic reviews', !scope.identity ? 'off: not a Git repository' : scope.warnings.length ? scope.warnings.join('; ') : scope.enabled ? `on: ${scope.configured === null ? 'Git default' : 'explicitly enabled'}${scope.effective ? '' : ' (session off)'}${scope.effective && !scope.gitGate ? ' (git gate off)' : ''}` : 'off: explicit project opt-out');
  const formatBinding = (entry) => (entry
    ? `${entry.implementer}${entry.provider ? ` ${entry.provider}` : ''} ${entry.model || '(CLI default model)'}${entry.effort ? ` effort=${entry.effort}` : ''}${entry.variant ? ` variant=${entry.variant}` : ''}`
    : '');
  for (const check of optionalChecks) add(check.ok ? 'ok' : 'warn', `optional lane ${check.lane}`, check.ok ? `${formatBinding(check.entry)} (sign-in/provider unverified)` : check.error);
  for (const { lane, entry, ok, error } of checks) {
    const binding = formatBinding(entry);
    add(ok ? 'ok' : 'fail', `lane ${lane}`, ok ? binding : [binding, error].filter(Boolean).join(': '));
  }
  for (const { kind, primary, lane, entry, ok, error, warning } of fallbackChecks) {
    const label = kind === 'cli' ? `fallback cli ${primary} -> ${lane}` : `fallback ${primary} -> ${lane}`;
    const binding = formatBinding(entry);
    if (!ok) add('fail', label, [binding, error].filter(Boolean).join(': '));
    else if (warning) add('warn', label, `${binding} (${warning})`);
    else add('ok', label, binding);
  }
  for (const row of opencodeIsolationRows(checks, [...optionalChecks, ...fallbackChecks])) add(...row);
  for (const row of agyIsolationRows(cwd, [...checks, ...optionalChecks, ...fallbackChecks])) add(...row);
  if (checks.some(check => !check.ok)) add('warn', 'repair reviewers', `run npx --yes cross-agent-review in your own terminal, or edit ${activeConfigPath()}`);
  if (fallbackChecks.some(check => !check.ok)) add('warn', 'repair fallbacks', `fix or remove invalid fallback entries in ${activeConfigPath()}`);
  if (nativeReviewers) add('ok', 'native reviewers', `on: inside ${APPS.map(app => app.label).join(' and ')} your agent starts the reviewers itself, with your own settings and permissions`);
  if (gaps.length) add('warn', 'GitHub PR reviews', `cannot run: ${gaps.join(', ')} ${gaps.length === 1 ? 'has' : 'have'} only native reviewers, and those reviews need isolated ones; add a claude, codex, opencode or agy fallback`);
  for (const line of seatPairs(lanes, seats, mode)) add(line.includes('limited model diversity') ? 'warn' : 'ok', 'plan pairing', line);
  for (const line of reviewerWarnings({ mode, lanes }, seats)) add('warn', 'code pairing', line);
  add('warn', 'reviewer sign-in', 'unverified; sign in using each configured CLI in your own terminal (doctor does not launch reviewers)');
  const writable = probeWritable(debateHome());
  add(writable ? 'fail' : 'ok', 'DEBATE_HOME', writable || debateHome());
  if (!flags.agent && !found.length) add('warn', 'hooks', `none installed: found no ${anyOf(AGENTS.map(host => HOST_LABELS[host].replace(' (experimental)', '')))}`);
  for (const agent of seats.filter(seat => AGENTS.includes(seat))) {
    const { file } = hookEntries(agent, invokedCli());
    let present = false, isLegacy = false;
    try {
      const text = fs.readFileSync(file, 'utf8');
      present = text.includes(marker(agent)) || text.includes(JSON.stringify(marker(agent)).slice(1, -1));
      isLegacy = hasLegacyHooks(agent, text);
    } catch { present = false; }
    const problem = isLegacy ? `the hooks in ${file} still run ${LEGACY_NAME}, the old name` : present ? null : `not installed (${file})`;
    add(problem ? 'warn' : 'ok', `hooks ${agent}`, problem ? `${problem}; in your terminal: node ${JSON.stringify(invokedCli())} setup hooks --agent ${agent} --write` : `definition marker found in ${file}; execution unverified`);
    if (agent === 'opencode' && present) {
      const text = fs.readFileSync(file, 'utf8');
      const installed = opencodeMajor(), shape = opencodePluginMajor(text);
      const reinstall = `in your terminal: node ${JSON.stringify(invokedCli())} setup hooks --agent opencode --write`;
      if (installed !== null && (installed >= 2 ? 2 : 1) !== shape) add('warn', 'opencode plugin shape', `${file} uses the OpenCode ${shape}.x plugin API but opencode ${installed}.x is installed, so the Git gate does not load; ${reinstall}`);
      else if (opencodeHasSessionHooks() === false) add('warn', 'opencode version', `${opencodeVersion().join('.')}: ${OPENCODE_GIT_GATE_ONLY}`);
      else if (shape === 2 && !text.includes("'session.idle'")) add('warn', 'opencode plugin', `${file} predates the plan and code gates; ${reinstall}`);
      else if (shape === 2 && !text.includes('promptText')) add('warn', 'opencode plugin', `${file} cannot recognise reviewers your agent starts, so they are told to cross-review themselves; ${reinstall}`);
    }
    const pushMatcher = pushToolMatcher(agent);
    if (present && pushMatcher && !fs.readFileSync(file, 'utf8').includes(pushMatcher)) add('warn', `hooks ${agent}`, `${file} predates the gate for ${pushMatcher}; in your terminal: node ${JSON.stringify(invokedCli())} setup hooks --agent ${agent} --write`);
    if (agent !== 'codex') continue;
    if (present) add(...await codexTrustRow(file));
    add('warn', 'Codex manual check', `doctor does not parse config.toml. In ${path.join(codexHome(), 'config.toml')}, ensure features.hooks = true and sandbox_workspace_write.writable_roots includes ${JSON.stringify(debateHome())}, preserving existing roots. Restart Codex.`);
  }
  for (const app of installedApps()) {
    add('ok', `app ${app.label}`, app.note);
    for (const { host, dir } of app.uncoveredHomes()) if (!flags.agent || seats.includes(host)) add('warn', `app ${app.label}`, `${HOST_LABELS[host]} sessions using ${dir} are not gated: cross-agent-review does not install hooks there`);
  }
  const mark = { ok: '✓', warn: '!', fail: '✗' };
  for (const r of rows) process.stdout.write(`${mark[r.level]} ${r.what}: ${r.detail}\n`);
  const count = (level) => rows.filter(r => r.level === level).length;
  process.stdout.write(`${count('ok')} ok, ${count('warn')} warnings, ${count('fail')} failures\n`);
  return rows.some(r => r.level === 'fail') ? 1 : 0;
}

// ---------- interactive setup wizard (manual clones) ----------

export async function runSetup(ui = createPrompt()) {
  const available = REVIEWER_CLIS.filter(onPath);
  const detected = installedHosts();
  ui.intro('cross-agent-review setup');
  try {
    const file = globalConfigPath();
    const current = readConfigFile()?.document ?? { version: CONFIG_VERSION };
    if (!available.length && !hasOnlyNativeReviewers(current)) throw new Error(`no reviewer CLI found (${REVIEWER_CLIS.join(', ')}); install one and rerun setup`);
    const nextConfig = await chooseReviewers(ui, { available, current });
    const after = `${JSON.stringify(nextConfig, null, 2)}\n`;
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (before !== after) {
      ui.note(`Config file: ${file}\n${after}`, 'Reviewer settings');
      const ok = await ui.confirm({ message: 'Write reviewer config?', initialValue: true });
      if (ui.isCancel(ok)) throw new Error('cancelled');
      if (ok) writeConfigAtomic(file, nextConfig);
    }
    for (const agent of detected) {
      const ok = await ui.confirm({ message: `Install hooks for ${HOST_LABELS[agent]}?`, initialValue: true });
      if (ui.isCancel(ok)) throw new Error('cancelled');
      if (!ok) continue;
      try { hooksCommand({ agent, write: true }, () => 'y'); } catch (e) { ui.log.warn(`hooks for ${agent} skipped: ${e.message}`); }
    }
    return await doctorCommand({});
  } catch (error) {
    if (error.message === 'cancelled') { ui.cancel('Cancelled. No settings changed.'); return 0; }
    ui.cancel(error.message);
    return 1;
  }
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return 0; }
  const { flags } = parseArgs(rest, { booleans: ['write'], values: ['agent', 'opencodeModel', 'cwd'] });
  if (flags.help) { process.stdout.write(HELP); return 0; }
  if (!cmd || cmd === 'init') { requireTty('setup'); return runSetup(); }
  if (cmd === 'reviewers' || cmd === 'lanes') return reviewersCommand(flags);
  if (cmd === 'hooks') return hooksCommand(flags);
  if (cmd === 'doctor') return doctorCommand(flags);
  throw usage(`unknown setup command ${cmd}`);
}
