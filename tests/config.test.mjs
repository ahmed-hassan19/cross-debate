import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONFIG_VERSION,
  parseConfigDocument,
  materializeConfig,
  loadGlobalConfig,
  writeConfigAtomic,
  globalConfigPath,
} from '../skills/cross-agent-review/scripts/lib/config.mjs';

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

  for (const [label, raw, pattern] of [
    ['bad json', '{ nope', /invalid JSON/],
    ['wrong version', JSON.stringify({ version: 'delegate-fleet.v1' }), /unsupported version/],
    ['unknown top-level key', JSON.stringify({ version: CONFIG_VERSION, agents: {} }), /unknown field/],
    ['unknown cli', JSON.stringify({ version: CONFIG_VERSION, lead: { cli: 'qoder' } }), /lead\.cli must be one of/],
    ['opencode missing model', JSON.stringify({ version: CONFIG_VERSION, lead: { cli: 'opencode' } }), /opencode requires model/],
    ['opencode model without slash', JSON.stringify({ version: CONFIG_VERSION, lead: { cli: 'opencode', model: 'plain' } }), /provider\/model/],
    ['unsupported dial on opencode', JSON.stringify({ version: CONFIG_VERSION, lead: { cli: 'opencode', model: 'p/m', effort: 'high' } }), /unsupported field "effort"/],
    ['unsupported dial on claude', JSON.stringify({ version: CONFIG_VERSION, lead: { cli: 'claude', variant: 'high' } }), /unsupported field "variant"/],
    ['bad claude effort', JSON.stringify({ version: CONFIG_VERSION, lead: { cli: 'claude', effort: 'turbo' } }), /lead\.effort must be one of/],
    ['nested fallbacks', JSON.stringify({ version: CONFIG_VERSION, lead: { cli: 'claude', fallbacks: [{ cli: 'codex', fallbacks: ['x'] }] } }), /cannot be nested/],
    ['too many fallbacks', JSON.stringify({ version: CONFIG_VERSION, lead: { cli: 'claude', fallbacks: ['a', 'b', 'c', 'd', 'e', 'f'] } }), /at most 5/],
    ['unknown option key', JSON.stringify({ version: CONFIG_VERSION, options: { extra: true } }), /unknown key/],
    ['non-boolean option', JSON.stringify({ version: CONFIG_VERSION, options: { planSessionReuse: 'true' } }), /must be a boolean/],
    ['non-string plugin', JSON.stringify({ version: CONFIG_VERSION, opencodeKeepPlugins: [123] }), /array of paths/],
  ]) {
    const parsed = parseConfigDocument(raw, label);
    assert.equal(parsed.ok, false, `expected failure for ${label}`);
    assert.match(parsed.error, pattern, label);
  }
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

test('loadGlobalConfig and writeConfigAtomic respect XDG_CONFIG_HOME and return empty lanes when absent', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-config-unit-')));
  const saved = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = dir;
    assert.equal(globalConfigPath(), path.join(dir, 'cross-agent-review', 'config.json'));
    const empty = loadGlobalConfig();
    assert.equal(empty.globalPresent, false);
    assert.deepEqual(empty.lanes, {});
    assert.deepEqual(empty.settings, {});

    writeConfigAtomic(globalConfigPath(), {
      version: CONFIG_VERSION,
      lead: { cli: 'claude' },
      challenger: { cli: 'codex' },
    });
    const loaded = loadGlobalConfig();
    assert.equal(loaded.globalPresent, true);
    assert.equal(loaded.lanes['review-main'].implementer, 'claude');
    assert.equal(loaded.lanes['review-debate'].implementer, 'codex');
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings are read from the file of before 1.0 only until the new one exists', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-config-legacy-')));
  const saved = process.env.XDG_CONFIG_HOME;
  const [legacy, file] = ['cross-debate', 'cross-agent-review'].map(name => path.join(dir, name, 'config.json'));
  const lead = () => loadGlobalConfig().lanes['review-main'].implementer;
  try {
    process.env.XDG_CONFIG_HOME = dir;
    for (const name of [legacy, file]) fs.mkdirSync(path.dirname(name));
    fs.writeFileSync(legacy, JSON.stringify({ version: 'cross-debate.config.v1', lead: { cli: 'claude' }, challenger: { cli: 'codex' } }));
    assert.equal(lead(), 'claude');
    assert.equal(loadGlobalConfig().document.version, CONFIG_VERSION);
    writeConfigAtomic(file, { version: CONFIG_VERSION, lead: { cli: 'codex' }, challenger: { cli: 'claude' } });
    assert.equal(lead(), 'codex');
    fs.writeFileSync(legacy, '{');
    assert.equal(lead(), 'codex', 'a broken old file no longer matters');
    fs.rmSync(file);
    assert.throws(() => loadGlobalConfig(), error => error.message.includes(legacy), 'the message names the file that was read');
  } finally {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
