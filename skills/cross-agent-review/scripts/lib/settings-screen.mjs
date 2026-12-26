// settings-screen.mjs — the settings as rows you move through with the arrow keys. `update` and `render` are pure;
// `runScreen` connects them to the terminal, and the caller decides what saving means.
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { AGY_MODEL_EFFORT, CLAUDE_EFFORT, MODES, ROLE_LANES, isSameReviewer, materializeConfig, modeOf, parseConfigDocument, rolesOf, validateReviewerSpec, withMode } from './config.mjs';
import { planBaseLanes, planLaneNames } from './common.mjs';
import { agyEfforts, modelMenu } from './model-catalog.mjs';
import { readKey, readLine, withRawMode } from './prompt.mjs';
import { HOST_LABELS, MODE_LABELS, REVIEWER_LABELS, proposeDefaultConfig, reviewerWarnings } from '../setup.mjs';

const ROLES = { lead: 'Lead', challenger: 'Challenger', judge: 'Judge' };
const DEFAULT = 'default';
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const NOT_ISOLATED = 'These reviewers use your own settings and permissions, and are not isolated.';
const JUDGE = 'The judge settles what the two reviewers disagree on. It has to be another model.';
const plain = name => name.replace(' (experimental)', '');
/** The end of a long path, so that the label it is in leaves room for the values. */
const short = file => (file.length > 24 ? `…${file.slice(-23)}` : file);
const tilde = file => (file.startsWith(`${os.homedir()}/`) ? `~${file.slice(os.homedir().length)}` : file);

/** `project` is { path, enabled } or null outside Git. A proposal is for the installer, which writes the result itself. */
export function createState({ config, clis, catalogs = {}, apps = [], agents = [], project = null, proposal = false }) {
  return { saved: config, config, clis, catalogs, apps, agents, filled: {}, project: proposal ? null : project, reviewProject: project?.enabled,
    followsOther: backupOf(config) === 'other',
    proposal, row: 0, typing: false, confirmQuit: false, message: '', done: null };
}
export const projectChanged = state => Boolean(state.project) && state.reviewProject !== state.project.enabled;
export const configChanged = state => !isDeepStrictEqual(state.config, state.saved);

// ---------- values ----------

/** Each CLI's backup is the other role's reviewer. Null when that is no backup, or cannot run in the background. */
function otherReviewer(config) {
  const { lead, challenger } = config;
  if (modeOf(config) === 'single' || !lead || !challenger || lead.cli === challenger.cli || [lead.cli, challenger.cli].includes('native')) return null;
  const spec = ({ fallbacks, ...rest }) => rest;
  return { [lead.cli]: [spec(challenger)], [challenger.cli]: [spec(lead)] };
}
function backupOf(config) {
  if (!Object.keys(config.fallbackByCli ?? {}).length) return 'none';
  return isDeepStrictEqual(config.fallbackByCli, otherReviewer(config)) ? 'other' : 'custom';
}
function withBackup({ fallbackByCli, ...config }, backup) {
  return backup ? { ...config, fallbackByCli: backup } : config;
}
function withReviewer(state, role, spec) {
  const config = { ...state.config, [role]: spec };
  // A backup that follows the other reviewer keeps following it, also after a pair that cannot have one; one written by
  // hand stays as it is.
  return { ...state, config: state.followsOther ? withBackup(config, otherReviewer(config)) : config };
}
/**
 * Another mode fills the roles it misses. A role that only an earlier mode filled in goes again unless somebody changed
 * it, so that going back leaves the file as it was.
 */
function withChosenMode(state, mode) {
  const before = Object.fromEntries(Object.entries(state.config).filter(([role, spec]) => !isDeepStrictEqual(spec, state.filled[role])));
  // Without a reviewer CLI there is nothing to propose; the role stays empty and blocks saving.
  const proposed = state.clis.length ? proposeDefaultConfig(state.clis, before, { mode, agent: state.agents[0] }).config : withMode(before, mode);
  const config = mode === state.saved.mode ? { ...proposed, mode } : proposed;
  const filled = Object.fromEntries(Object.entries(config).filter(([role]) => role in ROLES && !before[role]));
  return { ...state, filled, message: mode === 'judge' ? JUDGE : '', config: state.followsOther ? withBackup(config, otherReviewer(config)) : config };
}
/** Going back to what the file says leaves the file as it was, instead of spelling out the default. */
function withOption(state, key, value, byDefault) {
  const { [key]: _, ...options } = state.config.options ?? {};
  if (value !== byDefault || state.saved.options?.[key] !== undefined) options[key] = value;
  const { options: __, ...config } = state.config;
  return { ...state, config: Object.keys(options).length || state.saved.options ? { ...config, options } : config };
}

// ---------- rows ----------

function reviewerRows(state, role) {
  const spec = state.config[role] ?? {}, started = state.saved[role];
  const { cli } = spec, catalog = state.catalogs[cli] ?? [];
  const nativeOnly = cli === 'native', typedOnly = nativeOnly || cli === 'opencode';
  const unique = values => [...new Set(values.filter(Boolean))];
  const known = started?.cli === cli ? started : {};
  const listed = cli === 'agy' ? agyEfforts(catalog, spec.model) : null;
  const unsupported = listed?.length ? `${spec.model} supports ${listed.join(', ')}.` : `${spec.model} has no effort setting.`;
  const change = (field, value) => {
    const next = { ...spec, [field]: value };
    if (value === DEFAULT) delete next[field];
    if (cli === 'agy' && field === 'model') {
      const efforts = agyEfforts(catalog, next.model);
      if (AGY_MODEL_EFFORT.test(next.model ?? '') || (efforts && !efforts.includes(next.effort))) delete next.effort;
    }
    return next;
  };
  const field = (name, label, options, unset) => ({
    id: `${role}.${name}`, label, options, value: spec[name] ?? DEFAULT, text: value => (value === DEFAULT ? unset : value),
    set: (current, value) => withReviewer(current, role, change(name, value)),
    typed: value => (name === 'effort' && listed && value !== DEFAULT && !listed.includes(value) ? unsupported : validateReviewerSpec(change(name, value), role, ROLES[role])),
  });
  const reviewer = {
    id: `${role}.cli`, label: 'Reviewer', value: cli, options: unique([...state.clis, started?.cli, cli]),
    text: value => (!value ? (role === 'judge' && state.config.lanes?.['review-final'] ? 'set in config.json' : 'not set') : value === 'native' ? `started by your agent (${(spec.cli === 'native' ? spec : started).provider})` : REVIEWER_LABELS[value]),
    // The model and effort belong to the CLI, so they go with it, and come back with the one the file has.
    set: (current, value) => withReviewer(current, role, value === started?.cli ? started : { cli: value, ...(spec.fallbacks ? { fallbacks: spec.fallbacks } : {}) }),
  };
  if (!cli) return [reviewer];
  const models = typedOnly ? [] : modelMenu(cli, catalog).map(option => option.value).filter(value => value !== 'other');
  const efforts = cli === 'opencode' ? [] : cli === 'claude' ? CLAUDE_EFFORT : listed ?? EFFORTS;
  const dial = cli === 'opencode' ? 'variant' : 'effort';
  return [
    reviewer,
    field('model', 'Model', unique([...models, known.model, spec.model]), typedOnly ? 'press Enter to type provider/model' : 'CLI default'),
    field(dial, cli === 'opencode' ? 'Variant' : 'Effort', unique([DEFAULT, ...efforts, listed ? null : known[dial], spec[dial]]), nativeOnly ? 'default' : 'CLI default'),
  ];
}

export function settingsRows(state) {
  const { config } = state, mode = modeOf(config);
  const toggle = (id, label, value, set) => ({ id, label, value, options: [true, false], text: on => (on ? 'on' : 'off'), set });
  const apps = state.apps.join(' and ');
  const backup = backupOf(config);
  return [
    { id: 'mode', group: 'Mode', label: 'Who reviews', value: mode, options: MODES, text: value => MODE_LABELS[value], set: withChosenMode },
    ...rolesOf(mode).flatMap(role => reviewerRows(state, role).map(row => ({ ...row, group: mode === 'single' ? 'Reviewer' : ROLES[role] }))),
    ...[
      {
        id: 'backup', label: 'Backup at usage limit', value: backup,
        options: ['none', ...(otherReviewer(config) ? ['other'] : []), ...(backupOf(state.saved) === 'custom' || backup === 'custom' ? ['custom'] : [])],
        text: value => ({ none: 'No backup', other: 'the other reviewer', custom: 'custom, set in config.json' })[value],
        set: (current, value) => ({ ...current, followsOther: value === 'other', config: withBackup(config, { none: null, other: otherReviewer(config), custom: state.saved.fallbackByCli }[value]) }),
      },
      toggle('web', 'Check facts online', config.options?.webLookup !== false, (current, on) => withOption(current, 'webLookup', on, true)),
      ...(apps ? [toggle('native', `Watch reviewers in ${apps}`, config.options?.nativeReviewers === true,
        (current, on) => ({ ...withOption(current, 'nativeReviewers', on, false), message: on ? NOT_ISOLATED : '' }))] : []),
      ...(state.project ? [toggle('project', `Review ${short(tilde(state.project.path))}`, state.reviewProject, (current, on) => ({ ...current, reviewProject: on }))] : []),
    ].map(row => ({ ...row, group: 'Everything else' })),
  ];
}

/** Which reviews do not use the reviewers above, because `lanes` names others for them. */
export function laneNotes(config) {
  if (!config.lanes) return [];
  const { mode, lanes } = materializeConfig(config);
  const { lanes: rows } = materializeConfig({ ...config, mode, lanes: undefined });
  const describe = lane => (lane ? [lane.provider ?? REVIEWER_LABELS[lane.implementer], lane.model].filter(Boolean).join(' ') : 'nobody');
  const note = (what, names, from) => (names.some((name, i) => !isDeepStrictEqual(lanes[name], rows[from[i]]))
    ? [`${what} use ${names.map(name => describe(lanes[name])).join(' and ')}, set in config.json`] : []);
  const plans = planBaseLanes(mode), code = ['review-main', 'review-debate'].slice(0, plans.length);
  const disputes = mode !== 'judge' ? [] : isDeepStrictEqual(lanes['review-final'], lanes['plan-judge']) ? [['Disputes', 'review-final']] : [['Code disputes', 'review-final'], ['Plan disputes', 'plan-judge']];
  return [
    ...note('Code reviews', code, code),
    ...note('Plans', plans, plans),
    ...disputes.flatMap(([what, lane]) => note(what, [lane], [lane])),
    ...Object.entries(HOST_LABELS).flatMap(([host, label]) => {
      const names = planLaneNames(host, { lanes, mode });
      return isDeepStrictEqual(names, plans) ? [] : note(`Plans on ${plain(label)}`, names, plans);
    }),
  ];
}

/** Why the settings cannot be saved yet, or null. */
function problem({ config }) {
  const { mode, lanes } = materializeConfig(config);
  const missing = rolesOf(mode).find(role => ROLE_LANES[role].some(lane => !lanes[lane]));
  if (missing) return mode === 'single' ? 'Choose a reviewer first.' : `Choose a reviewer for ${ROLES[missing]} first.`;
  const parsed = parseConfigDocument(JSON.stringify(config), 'settings');
  if (!parsed.ok) return parsed.error.replace(/^settings: /, '');
  // One written by hand under `lanes` only gets a warning, so that other settings can still be saved.
  const repeated = mode === 'judge' && !config.lanes?.['review-final'] && ['lead', 'challenger'].find(role => isSameReviewer(lanes[ROLE_LANES[role][0]], lanes['review-final']));
  return repeated ? `Choose another model for the Judge: the ${ROLES[repeated]} already uses this one.` : null;
}

// ---------- keys ----------

export function update(state, key) {
  if (key === 'cancel') return { ...state, done: 'quit' };
  if (state.confirmQuit) return key === 'y' ? { ...state, done: 'quit' } : { ...state, confirmQuit: false, message: '' };
  const next = { ...state, message: '' };
  const rows = settingsRows(state), row = rows[state.row];
  const step = by => {
    if (row.options.length < 2 && row.options[0] === row.value) return { ...next, message: row.typed ? 'Press Enter to type another value.' : 'There is no other choice here.' };
    const at = row.options.indexOf(row.value);
    const changed = row.set(next, row.options[at < 0 ? 0 : (at + by + row.options.length) % row.options.length]);
    return backupOf(state.config) === 'other' && backupOf(changed.config) === 'none' && row.id !== 'backup'
      ? { ...changed, message: 'Backup is off now: the other reviewer can no longer step in.' } : changed;
  };
  if (key === 'up' || key === 'down') return { ...next, row: (state.row + (key === 'up' ? -1 : 1) + rows.length) % rows.length };
  if (key === 'left') return step(-1);
  if (key === 'right') return step(1);
  if (key === 'enter') return row.typed ? { ...next, typing: true } : step(1);
  if (key === 's') { const message = problem(state); return message ? { ...next, message } : { ...next, done: 'save' }; }
  if (key === 'q') {
    return configChanged(state) || projectChanged(state) ? { ...next, confirmQuit: true, message: 'Leave without saving? y/n' } : { ...next, done: 'quit' };
  }
  return state;
}

/** Take a value typed for the current row; an empty line keeps the old one. */
export function enterText(state, text) {
  const next = { ...state, typing: false }, row = settingsRows(state)[state.row], value = (text ?? '').trim();
  if (!value) return next;
  const error = row.typed(value);
  return error ? { ...next, message: error.replace(/^[^:]*: /, '') } : row.set(next, value);
}

// ---------- drawing ----------

/** Break text into lines of at most `width` characters, between words where possible. */
const wrap = (text, width) => (text.match(new RegExp(`.{1,${width}}(?:\\s+|$)|.{1,${width}}`, 'gu')) ?? []).map(line => line.trimEnd());

/** The screen as lines, the index of the line the current row is on, and how many lines at the end must stay visible. */
export function render(state, { color = true, columns = 80 } = {}) {
  const wrapped = (text, first = '  ') => wrap(text, Math.max(20, columns - 1 - first.length)).map((line, i) => `${i ? ' '.repeat(first.length) : first}${line}`);
  const style = code => text => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const bold = style(1), dim = style(2), heading = style('1;33'), highlight = style('30;46');
  const rows = settingsRows(state), width = Math.max(...rows.map(row => row.label.length)) + 3;
  const lines = [bold('Cross-Agent Review settings')];
  let active = 0;
  rows.forEach((row, i) => {
    if (row.group !== rows[i - 1]?.group) {
      if (row.group === 'Everything else') lines.push(...laneNotes(state.config).flatMap(note => wrapped(note)).map(dim), ...reviewerWarnings(materializeConfig(state.config), state.agents).flatMap(text => wrapped(text, '  ! ')));
      lines.push('', heading(row.group));
    }
    const isActive = i === state.row, value = row.text(row.value);
    if (isActive) active = lines.length;
    const label = row.label.padEnd(width);
    lines.push(isActive ? highlight(`› ${label}${row.options.length > 1 ? `‹ ${value} ›` : `  ${value}`}`) : `  ${label}  ${value}`);
  });
  const message = state.message ? wrapped(state.message) : [''];
  lines.push('', ...message, dim(`↑↓ choose · ←→ change · Enter type a value · s ${state.proposal ? 'use these' : 'save'} · q ${state.proposal ? 'cancel' : 'quit'}`));
  return { lines, active, footer: message.length + 1 };
}

/** Cut a styled line to the terminal's width, so that one line stays one line when the screen is redrawn. */
function fit(line, columns) {
  let left = columns - 1;
  return line.replace(/(\x1b\[[\d;]+m)|([^\x1b])/gu, (_, code, char) => code ?? (left-- > 0 ? char : ''));
}

/**
 * Show the screen until the user saves or leaves. `save(state)` returns nothing, or throws to keep the screen open with
 * the reason. Returns the final state, or null when nothing was saved.
 */
export function runScreen(initial, save = () => {}, out = process.stdout) {
  let state = initial, drawn = 0;
  const draw = () => {
    const { lines, active, footer } = render(state, { columns: out.columns || 80 });
    const body = lines.slice(0, -footer), room = Math.max(3, (out.rows || 40) - 1 - footer);
    const from = Math.max(0, Math.min(active - (room >> 1), body.length - room));
    const shown = [...body.slice(from, from + room), ...lines.slice(-footer)].map(line => `${fit(line, out.columns || 80)}\x1b[K\n`);
    out.write(`${drawn ? `\x1b[${drawn}A` : ''}\r${shown.join('')}\x1b[J`);
    drawn = shown.length;
  };
  return withRawMode((paused) => {
    for (;;) {
      draw();
      if (state.typing) {
        const { label, group } = settingsRows(state)[state.row];
        state = enterText(state, paused(() => { out.write(`${group} ${label.toLowerCase()} (Enter keeps the current one): `); return readLine(); }));
        drawn += 1;
        continue;
      }
      state = update(state, readKey());
      if (state.done === 'quit') return null;
      if (state.done !== 'save') continue;
      try { save(state); return state; } catch (error) { state = { ...state, done: null, message: error.message }; }
    }
  });
}
