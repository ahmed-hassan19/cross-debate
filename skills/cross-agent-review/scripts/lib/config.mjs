// config.mjs — native global-only configuration for cross-agent-review (~/.config/cross-agent-review/config.json).
// Node built-ins only (Node 18+). No project overrides, no legacy delegate-skills coupling.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_VERSION = 'cross-agent-review.config.v1';
/** The same document as written before 1.0, when the package was called cross-debate. */
const LEGACY_CONFIG_VERSION = 'cross-debate.config.v1';
export const REVIEWER_CLIS = ['claude', 'codex', 'opencode', 'agy'];
export const CLAUDE_EFFORT = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'];
export const LANE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const MAX_FALLBACK_LANES = 5;

const SAFE_CLAUDE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]*$/;
const SAFE_SHELL_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const SAFE_OPENCODE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@~/#-]*$/;
const SAFE_NATIVE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@~/#[\]-]*$/;
const BARE_TOKEN = /^[a-z][a-z0-9-]*$/i;
/** Antigravity lists each model once per effort (gemini-4-carbon-high); the name without the suffix takes `effort`. */
export const AGY_MODEL_EFFORT = /-(low|medium|high|xhigh)$/;

export const CLI_REGISTRY = Object.freeze({
  claude: Object.freeze({ key: 'claude', binary: 'claude', supports: ['model', 'effort'] }),
  codex: Object.freeze({ key: 'codex', binary: 'codex', supports: ['model', 'effort'] }),
  opencode: Object.freeze({ key: 'opencode', binary: 'opencode', supports: ['model', 'variant'] }),
  agy: Object.freeze({ key: 'agy', binary: 'agy', supports: ['model', 'effort'] }),
  // No CLI: the agent starts this reviewer with whatever its app offers and hands the answer back (reviewers/native.mjs).
  native: Object.freeze({ key: 'native', binary: null, supports: ['provider', 'model', 'effort'] }),
});

const TOP_LEVEL_KEYS = new Set([
  'version',
  'mode',
  'lead',
  'challenger',
  'judge',
  'lanes',
  'fallbackLanes',
  'fallbackByCli',
  'opencodeKeepPlugins',
  'options',
]);

const OPTION_KEYS = new Set(['reviewContextIndex', 'planSessionReuse', 'incrementalCodeReview', 'webLookup', 'nativeReviewers']);

/** Who reviews: the Lead alone, the Lead and the Challenger, or both and a judge for what they disagree on. */
export const MODES = ['single', 'pair', 'judge'];
const namesJudge = doc => Boolean(doc?.judge || doc?.lanes?.['review-final']);
/** Without `mode`, naming a judge is enough to use it, as before 1.0. */
export const modeOf = doc => doc?.mode ?? (namesJudge(doc) ? 'judge' : 'pair');
export function withMode(doc, mode) {
  if (modeOf(doc) === mode) return doc;
  const { mode: _replaced, ...rest } = doc;
  return modeOf(rest) === mode ? rest : { ...rest, mode };
}

/** The lanes each role fills: its code review lane, then its plan lane. */
export const ROLE_LANES = { lead: ['review-main', 'plan-debate'], challenger: ['review-debate', 'plan-main'], judge: ['review-final'] };
export const rolesOf = mode => Object.keys(ROLE_LANES).slice(0, 1 + MODES.indexOf(mode));
/** Whether two reviewers are the same model behind the same CLI, whatever their effort. Takes config entries or lanes. */
export function isSameReviewer(a, b) {
  // Both can also carry the effort in the model name.
  const effort = { agy: AGY_MODEL_EFFORT, opencode: /#.*$/ };
  const key = ({ provider, cli, implementer, model = '' }) => `${provider ?? cli ?? implementer} ${model.replace(effort[cli ?? implementer] ?? '', '')}`;
  return Boolean(a && b) && key(a) === key(b);
}

function configPath(name) {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, name, 'config.json');
}
/** The file every command writes. */
export const globalConfigPath = () => configPath('cross-agent-review');
/** Where settings were before 1.0. Read only, so that going back to an older release still works. */
export const legacyConfigPath = () => configPath('cross-debate');
/** The file settings are read from: the old one counts only until the new one exists. */
export function activeConfigPath() {
  const [file, legacy] = [globalConfigPath(), legacyConfigPath()];
  return !fs.existsSync(file) && fs.existsSync(legacy) ? legacy : file;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateModel(cli, value, where, label) {
  if (typeof value !== 'string' || !value) return `${label}: ${where}.model must be a non-empty string`;
  if (cli === 'claude') {
    if (!SAFE_CLAUDE_MODEL.test(value)) {
      return `${label}: ${where}.model has unsupported characters for claude (allowed: letters, digits, . _ : @ / [ ] -)`;
    }
    return null;
  }
  if (cli === 'opencode') {
    if (!SAFE_OPENCODE_MODEL.test(value)) {
      return `${label}: ${where}.model has unsupported characters for opencode (allowed: letters, digits, . _ : @ ~ / # -)`;
    }
    const sep = value.indexOf('/');
    if (sep <= 0 || !/[^/]/.test(value.slice(sep + 1))) {
      return `${label}: ${where}.model must be provider/model (e.g. provider/model-id)`;
    }
    return null;
  }
  if (!(cli === 'native' ? SAFE_NATIVE_MODEL : SAFE_SHELL_MODEL).test(value)) {
    return `${label}: ${where}.model has unsupported characters for ${cli} (allowed: letters, digits, . _ : / -)`;
  }
  return null;
}

export function validateReviewerSpec(spec, where, label = 'config', { allowFallbacks = true } = {}) {
  if (!isPlainObject(spec)) return `${label}: ${where} must be an object`;
  const cli = spec.cli;
  if (typeof cli !== 'string' || !Object.hasOwn(CLI_REGISTRY, cli)) {
    return `${label}: ${where}.cli must be one of: ${Object.keys(CLI_REGISTRY).join(', ')}`;
  }
  const allowed = new Set(['cli', ...CLI_REGISTRY[cli].supports, ...(allowFallbacks ? ['fallbacks'] : [])]);
  for (const field of Object.keys(spec)) {
    if (!allowed.has(field)) {
      if (field === 'fallbacks' && !allowFallbacks) {
        return `${label}: ${where}.fallbacks cannot be nested inside a fallback entry`;
      }
      return `${label}: ${where} has unsupported field ${JSON.stringify(field)} for ${cli}`;
    }
  }
  if (cli === 'opencode' && (typeof spec.model !== 'string' || !spec.model)) {
    return `${label}: ${where}: opencode requires model (provider/model)`;
  }
  if (cli === 'native' && (typeof spec.provider !== 'string' || !BARE_TOKEN.test(spec.provider) || spec.provider === 'native' || !spec.model)) {
    return `${label}: ${where}: native requires provider (the agent that answers, e.g. codex) and model`;
  }
  if (spec.model !== undefined) {
    const err = validateModel(cli, spec.model, where, label);
    if (err) return err;
  }
  if (spec.effort !== undefined) {
    if (typeof spec.effort !== 'string' || !spec.effort) return `${label}: ${where}.effort must be a non-empty string`;
    if (cli === 'claude' && !CLAUDE_EFFORT.includes(spec.effort)) {
      return `${label}: ${where}.effort must be one of: ${CLAUDE_EFFORT.join(', ')}`;
    }
    if (['codex', 'agy', 'native'].includes(cli) && !BARE_TOKEN.test(spec.effort)) {
      return `${label}: ${where}.effort must be a bare token`;
    }
    const named = cli === 'agy' && spec.model?.match(AGY_MODEL_EFFORT);
    if (named && named[1] !== spec.effort) {
      return `${label}: ${where}.model already sets effort ${named[1]}; use ${spec.model.replace(AGY_MODEL_EFFORT, '')} with effort ${spec.effort}, or drop effort`;
    }
  }
  if (spec.variant !== undefined) {
    if (typeof spec.variant !== 'string' || !SAFE_SHELL_MODEL.test(spec.variant)) {
      return `${label}: ${where}.variant has unsupported characters (allowed: letters, digits, . _ : / -)`;
    }
  }
  if (spec.fallbacks !== undefined) {
    const err = validateFallbackList(spec.fallbacks, `${where}.fallbacks`, label);
    if (err) return err;
  }
  return null;
}

function validateFallbackList(list, where, label) {
  if (!Array.isArray(list)) return `${label}: ${where} must be an array`;
  if (list.length > MAX_FALLBACK_LANES) return `${label}: ${where} may list at most ${MAX_FALLBACK_LANES} fallbacks`;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (typeof item === 'string') {
      if (!LANE_NAME_RE.test(item)) return `${label}: ${where}[${i}] has invalid lane name ${JSON.stringify(item)}`;
    } else if (isPlainObject(item)) {
      const err = validateReviewerSpec(item, `${where}[${i}]`, label, { allowFallbacks: false });
      if (err) return err;
    } else {
      return `${label}: ${where}[${i}] must be a lane name or reviewer object`;
    }
  }
  return null;
}

export function validateFallbackLanes(map, label = 'config') {
  if (map === undefined) return;
  if (!isPlainObject(map)) throw new Error(`${label}: fallbackLanes must be an object mapping lane names to fallback arrays`);
  for (const [lane, list] of Object.entries(map)) {
    if (!LANE_NAME_RE.test(lane)) throw new Error(`${label}: fallbackLanes has invalid lane name ${JSON.stringify(lane)}`);
    const err = validateFallbackList(list, `fallbackLanes.${lane}`, label);
    if (err) throw new Error(err);
  }
}

export function validateFallbackByCli(map, label = 'config') {
  if (map === undefined) return;
  if (!isPlainObject(map)) throw new Error(`${label}: fallbackByCli must be an object mapping CLI keys to fallback arrays`);
  for (const [cli, list] of Object.entries(map)) {
    if (!Object.hasOwn(CLI_REGISTRY, cli)) {
      throw new Error(`${label}: fallbackByCli has invalid CLI ${JSON.stringify(cli)} (expected one of: ${Object.keys(CLI_REGISTRY).join(', ')})`);
    }
    const err = validateFallbackList(list, `fallbackByCli.${cli}`, label);
    if (err) throw new Error(err);
  }
}

export function parseConfigDocument(raw, label = 'config') {
  let doc;
  try { doc = JSON.parse(raw); } catch (error) { return { ok: false, error: `${label}: invalid JSON (${error.message})` }; }
  if (!isPlainObject(doc)) return { ok: false, error: `${label}: expected a JSON object` };
  if (doc.version !== CONFIG_VERSION && doc.version !== LEGACY_CONFIG_VERSION) {
    return { ok: false, error: `${label}: unsupported version ${JSON.stringify(doc.version)} (expected ${CONFIG_VERSION})` };
  }
  for (const key of Object.keys(doc)) {
    if (!TOP_LEVEL_KEYS.has(key)) return { ok: false, error: `${label}: unknown field ${JSON.stringify(key)}` };
  }
  if (doc.mode !== undefined && !MODES.includes(doc.mode)) return { ok: false, error: `${label}: mode must be one of: ${MODES.join(', ')}` };
  for (const role of ['lead', 'challenger', 'judge']) {
    if (doc[role] === undefined) continue;
    const err = validateReviewerSpec(doc[role], role, label);
    if (err) return { ok: false, error: err };
  }
  if (doc.lanes !== undefined) {
    if (!isPlainObject(doc.lanes)) return { ok: false, error: `${label}: lanes must be an object` };
    for (const [name, spec] of Object.entries(doc.lanes)) {
      if (!LANE_NAME_RE.test(name)) return { ok: false, error: `${label}: invalid lane name ${JSON.stringify(name)}` };
      const err = validateReviewerSpec(spec, `lanes.${name}`, label);
      if (err) return { ok: false, error: err };
    }
  }
  if (doc.mode === 'judge' && !namesJudge(doc)) return { ok: false, error: `${label}: mode "judge" needs a judge (or lanes.review-final)` };
  try {
    validateFallbackLanes(doc.fallbackLanes, label);
    validateFallbackByCli(doc.fallbackByCli, label);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  if (doc.opencodeKeepPlugins !== undefined) {
    if (!Array.isArray(doc.opencodeKeepPlugins) || !doc.opencodeKeepPlugins.every(p => typeof p === 'string')) {
      return { ok: false, error: `${label}: opencodeKeepPlugins must be an array of paths` };
    }
  }
  if (doc.options !== undefined) {
    if (!isPlainObject(doc.options)) return { ok: false, error: `${label}: options must be an object` };
    for (const [k, v] of Object.entries(doc.options)) {
      if (!OPTION_KEYS.has(k)) return { ok: false, error: `${label}: options has unknown key ${JSON.stringify(k)}` };
      if (typeof v !== 'boolean') return { ok: false, error: `${label}: options.${k} must be a boolean` };
    }
  }
  return { ok: true, document: { ...doc, version: CONFIG_VERSION } };
}

/** Convert a native reviewer spec (`{ cli, model?, effort?, variant? }`) into the internal lane entry shape. */
export function toLaneEntry(spec) {
  const entry = { implementer: spec.cli, source: 'global' };
  if (spec.provider !== undefined) entry.provider = spec.provider;
  if (spec.model !== undefined) entry.model = spec.model;
  if (spec.effort !== undefined) entry.effort = spec.effort;
  if (spec.variant !== undefined) entry.variant = spec.variant;
  return entry;
}

/** Materialize the mode, effective lanes and settings from a parsed cross-agent-review.config.v1 document. */
export function materializeConfig(doc) {
  const mode = modeOf(doc);
  const lanes = Object.create(null);
  const fallbackLanes = Object.create(null);

  const assignDerived = (laneName, spec) => {
    if (!spec) return;
    lanes[laneName] = toLaneEntry(spec);
    if (spec.fallbacks !== undefined) fallbackLanes[laneName] = spec.fallbacks;
  };
  // Also the lanes of roles that the mode does not use: a backup may name them.
  for (const [role, names] of Object.entries(ROLE_LANES)) for (const lane of names) assignDerived(lane, doc?.[role]);

  if (doc?.lanes) {
    for (const [name, spec] of Object.entries(doc.lanes)) {
      lanes[name] = toLaneEntry(spec);
      if (spec.fallbacks !== undefined) fallbackLanes[name] = spec.fallbacks;
    }
  }
  if (mode === 'judge') lanes['plan-judge'] ??= doc.judge ? toLaneEntry(doc.judge) : { ...lanes['review-final'] };
  if (doc?.fallbackLanes) {
    for (const [name, list] of Object.entries(doc.fallbackLanes)) {
      fallbackLanes[name] = list;
    }
  }

  const settings = {
    ...(doc?.opencodeKeepPlugins !== undefined ? { opencodeKeepPlugins: [...doc.opencodeKeepPlugins] } : {}),
    ...(Object.keys(fallbackLanes).length ? { fallbackLanes: { ...fallbackLanes } } : {}),
    ...(doc?.fallbackByCli && Object.keys(doc.fallbackByCli).length ? { fallbackByCli: { ...doc.fallbackByCli } } : {}),
    ...(doc?.options?.reviewContextIndex !== undefined ? { reviewContextIndex: doc.options.reviewContextIndex } : {}),
    ...(doc?.options?.planSessionReuse !== undefined ? { planSessionReuse: doc.options.planSessionReuse } : {}),
    ...(doc?.options?.incrementalCodeReview !== undefined ? { incrementalCodeReview: doc.options.incrementalCodeReview } : {}),
    ...(doc?.options?.webLookup !== undefined ? { webLookup: doc.options.webLookup } : {}),
    ...(doc?.options?.nativeReviewers !== undefined ? { nativeReviewers: doc.options.nativeReviewers } : {}),
  };

  return { mode, lanes: { ...lanes }, settings };
}

export function readConfigFile(file = activeConfigPath()) {
  if (!file || !fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = parseConfigDocument(raw, file);
  if (!parsed.ok) throw new Error(parsed.error);
  return { path: file, document: parsed.document };
}

export function loadGlobalConfig(file = activeConfigPath()) {
  const loaded = readConfigFile(file);
  const { mode, lanes, settings } = materializeConfig(loaded?.document ?? null);
  return {
    version: CONFIG_VERSION,
    globalPath: file,
    globalPresent: Boolean(loaded),
    document: loaded?.document ?? null,
    mode,
    lanes,
    settings,
  };
}

export function writeConfigAtomic(targetPath, document) {
  const parsed = parseConfigDocument(JSON.stringify(document), 'write payload');
  if (!parsed.ok) throw new Error(parsed.error);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = path.join(path.dirname(targetPath), `.config.${process.pid}.${Date.now()}.tmp`);
  const raw = `${JSON.stringify(parsed.document, null, 2)}\n`;
  try {
    fs.writeFileSync(tmp, raw, 'utf8');
    fs.renameSync(tmp, targetPath);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort */ }
    throw error;
  }
}
