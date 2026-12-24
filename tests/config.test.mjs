import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CONFIG_VERSION,
  parseConfigDocument,
  materializeConfig,
  loadGlobalConfig,
  writeConfigAtomic,
  globalConfigPath,
} from '../skills/cross-agent-review/scripts/lib/config.mjs';
import { makeTmp } from './helpers/repo.mjs';

test('parseConfigDocument validates cross-agent-review.config.v1 schema and rejects unknown keys, bad versions, and invalid models/dials', () => {
  const valid = parseConfigDocument(JSON.stringify({
    version: CONFIG_VERSION,
    lead: { cli: 'claude', model: 'claude-opus-4-6', effort: 'high', fallbacks: [{ cli: 'codex', model: 'gpt-5.4' }] },
    challenger: { cli: 'opencode', model: 'provider/model-1', variant: 'high' },
    lanes: {
      'plan-judge': { cli: 'codex', effort: 'medium' },
      'review-final': { cli: 'claude', effort: 'medium' },
    },
    fallbackLanes: { 'review-main': ['plan-judge'] },
    fallbackByCli: { claude: [{ cli: 'codex' }] },
    opencodeKeepPlugins: ['/abs/plugin.js'],
    options: { reviewContextIndex: true, planSessionReuse: false, incrementalCodeReview: true },
  }));
  assert.equal(valid.ok, true, valid.error);

  for (const [label, document, pattern] of [
    ['wrong version', { version: 'delegate-fleet.v1' }, /unsupported version/],
    ['unknown top-level key', { agents: {} }, /unknown field/],
    ['unknown cli', { lead: { cli: 'qoder' } }, /lead\.cli must be one of/],
    ['opencode missing model', { lead: { cli: 'opencode' } }, /opencode requires model/],
    ['opencode model without slash', { lead: { cli: 'opencode', model: 'plain' } }, /provider\/model/],
    ['unsupported dial on opencode', { lead: { cli: 'opencode', model: 'p/m', effort: 'high' } }, /unsupported field "effort"/],
    ['unsupported dial on claude', { lead: { cli: 'claude', variant: 'high' } }, /unsupported field "variant"/],
    ['bad claude effort', { lead: { cli: 'claude', effort: 'turbo' } }, /lead\.effort must be one of/],
    ['nested fallbacks', { lead: { cli: 'claude', fallbacks: [{ cli: 'codex', fallbacks: ['x'] }] } }, /cannot be nested/],
    ['too many fallbacks', { lead: { cli: 'claude', fallbacks: ['a', 'b', 'c', 'd', 'e', 'f'] } }, /at most 5/],
    ['unknown option key', { options: { extra: true } }, /unknown key/],
    ['non-boolean option', { options: { planSessionReuse: 'true' } }, /must be a boolean/],
    ['non-string plugin', { opencodeKeepPlugins: [123] }, /array of paths/],
  ]) {
    const parsed = parseConfigDocument(JSON.stringify({ version: CONFIG_VERSION, ...document }), label);
    assert.equal(parsed.ok, false, `expected failure for ${label}`);
    assert.match(parsed.error, pattern, label);
  }
  assert.match(parseConfigDocument('{ nope').error, /invalid JSON/);
});

test('agy reviewers take a model and effort, but not an effort that contradicts the model name', () => {
  const parse = lead => parseConfigDocument(JSON.stringify({ version: CONFIG_VERSION, lead }), 'test');
  for (const lead of [{ cli: 'agy' }, { cli: 'agy', model: 'gemini-4-carbon', effort: 'high' }, { cli: 'agy', model: 'gemini-4-carbon-high', effort: 'high' }]) assert.equal(parse(lead).ok, true, JSON.stringify(lead));
  assert.match(parse({ cli: 'agy', model: 'gemini-4-carbon-low', effort: 'high' }).error, /already sets effort low; use gemini-4-carbon with effort high/);
  assert.match(parse({ cli: 'agy', model: 'x', variant: 'high' }).error, /unsupported field "variant" for agy/);
  assert.match(parse({ cli: 'agy', model: '-x' }).error, /unsupported characters for agy/);
});

test('materializeConfig expands lead/challenger into effective lanes, honors explicit lane overrides, and merges inline fallbacks', () => {
  const { lanes, settings } = materializeConfig({
    version: CONFIG_VERSION,
    lead: { cli: 'claude', model: 'opus', effort: 'high', fallbacks: [{ cli: 'codex', model: 'gpt-5.4' }] },
    challenger: { cli: 'codex', model: 'gpt-5.4', effort: 'xhigh' },
    lanes: {
      'plan-main': { cli: 'opencode', model: 'p/m', variant: 'fast', fallbacks: ['backup'] },
      backup: { cli: 'claude' },
    },
    fallbackLanes: { 'review-main': ['backup'] },
    fallbackByCli: { codex: [{ cli: 'claude', effort: 'high' }] },
    opencodeKeepPlugins: ['/p/a.js'],
    options: { reviewContextIndex: false, planSessionReuse: true, incrementalCodeReview: false },
  });

  assert.deepEqual(lanes['review-main'], { implementer: 'claude', source: 'global', model: 'opus', effort: 'high' });
  assert.deepEqual(lanes['plan-debate'], { implementer: 'claude', source: 'global', model: 'opus', effort: 'high' });
  assert.deepEqual(lanes['review-debate'], { implementer: 'codex', source: 'global', model: 'gpt-5.4', effort: 'xhigh' });
  assert.deepEqual(lanes['plan-main'], { implementer: 'opencode', source: 'global', model: 'p/m', variant: 'fast' });
  assert.deepEqual(settings.fallbackLanes['plan-debate'], [{ cli: 'codex', model: 'gpt-5.4' }]);
  assert.deepEqual(settings.fallbackLanes['review-main'], ['backup']);
  assert.deepEqual(settings.fallbackLanes['plan-main'], ['backup']);
  assert.deepEqual(settings.fallbackByCli, { codex: [{ cli: 'claude', effort: 'high' }] });
  assert.deepEqual(settings.opencodeKeepPlugins, ['/p/a.js']);
  assert.equal(settings.reviewContextIndex, false);
  assert.equal(settings.planSessionReuse, true);
  assert.equal(settings.incrementalCodeReview, false);
});

test('settings come from XDG_CONFIG_HOME: empty without a file, then the file of before 1.0 until the new one exists', t => {
  const dir = makeTmp('debate-config-unit-'), saved = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.XDG_CONFIG_HOME = dir;
  const [legacy, file] = ['cross-debate', 'cross-agent-review'].map(name => path.join(dir, name, 'config.json'));
  const reviewers = () => { const { globalPresent, lanes } = loadGlobalConfig(); return [globalPresent, lanes['review-main'].implementer, lanes['review-debate'].implementer]; };
  assert.equal(globalConfigPath(), file);
  const empty = loadGlobalConfig();
  assert.deepEqual([empty.globalPresent, empty.lanes, empty.settings], [false, {}, {}]);

  fs.mkdirSync(path.dirname(legacy));
  fs.writeFileSync(legacy, JSON.stringify({ version: 'cross-debate.config.v1', lead: { cli: 'claude' }, challenger: { cli: 'codex' } }));
  assert.deepEqual(reviewers(), [true, 'claude', 'codex']);
  assert.equal(loadGlobalConfig().document.version, CONFIG_VERSION);
  writeConfigAtomic(file, { version: CONFIG_VERSION, lead: { cli: 'codex' }, challenger: { cli: 'claude' } });
  assert.deepEqual(reviewers(), [true, 'codex', 'claude']);
  fs.writeFileSync(legacy, '{');
  assert.deepEqual(reviewers(), [true, 'codex', 'claude'], 'a broken old file no longer matters');
  fs.rmSync(file);
  assert.throws(() => loadGlobalConfig(), error => error.message.includes(legacy), 'the message names the file that was read');
});
