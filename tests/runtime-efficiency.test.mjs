import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as common from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { CONFIG_VERSION, materializeConfig } from '../skills/cross-agent-review/scripts/lib/config.mjs';
import { inlineOpencodeEnabled } from '../skills/cross-agent-review/scripts/review.mjs';
import { applyReviewerPairs } from '../skills/cross-agent-review/scripts/setup.mjs';
import { writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import { makeTmp } from './helpers/repo.mjs';

const ENV_VALUES = [['0', false], ['false', false], ['1', true], ['true', true]];

for (const [option, isEnabled, envName, byDefault] of [
  ['planSessionReuse', common.planSessionReuseEnabled, 'DEBATE_PLAN_SESSION_REUSE', true],
  ['reviewContextIndex', common.reviewContextIndexEnabled, 'DEBATE_REVIEW_CONTEXT_INDEX', true],
  ['incrementalCodeReview', common.incrementalCodeReviewEnabled, 'DEBATE_INCREMENTAL_CODE_REVIEW', false],
]) {
  test(`${option} is ${byDefault ? 'on' : 'off'} by default, follows config.json unless the environment overrides it, and survives setup`, (t) => {
    const dir = makeTmp('debate-option-');
    const saved = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = dir;
    t.after(() => {
      if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const isOn = value => isEnabled(dir, value === undefined ? {} : { [envName]: value });

    assert.equal(isOn(), byDefault);
    for (const configured of [true, false]) {
      writeCrossDebateConfig(dir, { options: { [option]: configured } });
      assert.equal(common.readSettings()[option], configured);
      for (const [value, expected] of [[undefined, configured], ['', configured], ...ENV_VALUES]) assert.equal(isOn(value), expected, `config ${configured}, environment ${value}`);
      const pair = [{ cli: 'claude' }, { cli: 'codex' }];
      assert.equal(applyReviewerPairs({ version: CONFIG_VERSION, options: { [option]: configured } }, { planPair: pair, codePair: pair, custom: true }).options[option], configured);
    }
    assert.throws(() => isOn('maybe'), new RegExp(envName));
    writeCrossDebateConfig(dir, { options: { [option]: 'yes' } });
    assert.throws(() => common.readSettings(), new RegExp(`options\\.${option} must be a boolean`));
  });
}

test('OpenCode reviewers get inlined inputs only when DEBATE_INLINE_OPENCODE asks for it', () => {
  for (const [value, expected] of [[undefined, false], ['', false], ...ENV_VALUES]) assert.equal(inlineOpencodeEnabled({ DEBATE_INLINE_OPENCODE: value }), expected, String(value));
  assert.throws(() => inlineOpencodeEnabled({ DEBATE_INLINE_OPENCODE: 'maybe' }), /DEBATE_INLINE_OPENCODE/);
});

test('without plan lanes, the challenger is the first plan reviewer and the lead the second', () => {
  const { lanes } = materializeConfig({ version: CONFIG_VERSION, lead: { cli: 'codex' }, challenger: { cli: 'claude' } });
  assert.deepEqual([lanes['plan-main'].implementer, lanes['plan-debate'].implementer], ['claude', 'codex']);
});

test('stats rows are only appended, and the last row of a run wins when they are read', (t) => {
  const home = makeTmp('debate-stats-append-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const base = { schema: common.STATS_SCHEMA, recordType: 'run', kind: 'code', status: 'finished', rounds: 1 };
  // A file that does not end in a newline must not swallow the next row.
  fs.writeFileSync(common.statsPath(home), JSON.stringify({ ...base, runId: 'run-old' }));
  common.upsertStatsRow(home, { ...base, runId: 'run-a', status: 'running' });
  common.appendAuditRow(home, { type: 'push_approved', eventId: 'ev-1', runId: 'run-a', kind: 'code', at: '2026-12-14T00:01:00.000Z' });
  common.upsertStatsRow(home, { ...base, runId: 'run-b' });
  common.upsertStatsRow(home, { ...base, runId: 'run-a', rounds: 2 });

  assert.equal(fs.readFileSync(common.statsPath(home), 'utf8').trim().split('\n').length, 5);
  assert.deepEqual(common.readStats(home).map(r => [r.recordType, r.runId, r.status, r.rounds]), [
    ['run', 'run-old', 'finished', 1],
    ['audit', 'run-a', undefined, undefined],
    ['run', 'run-b', 'finished', 1],
    ['run', 'run-a', 'finished', 2],
  ]);
});

test('usageFromRelayDir extracts OpenCode step_finish tokens only when all started steps finish', (t) => {
  const dir = makeTmp('debate-oc-tokens-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = { type: 'step_start' };
  const finish = (input, output, reasoning, read, write) => ({ type: 'step_finish', part: { tokens: { input, output, reasoning, cache: { read, write } } } });
  for (const [label, result, events, usage] of [
    ['every step finished', { cost: 0.15, eventsPath: 'events.jsonl' }, [start, finish(1000, 120, 30, 0, 200), start, finish(300, 80, 0, 900, 0)], { input: 2400, cacheRead: 900, cacheWrite: 200, output: 230 }],
    ['a step never finished', { cost: null }, [start, finish(1000, 100, undefined, 0, 0), start], null],
    ['a step finished without tokens', { cost: 0.15 }, [start, finish(1000, 100, undefined, 0, 0), start, { type: 'step_finish', part: { cost: 0.05 } }], null],
  ]) {
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ status: 'completed', sessionId: 'oc-1', readOnlyViolation: false, ...result }));
    fs.writeFileSync(path.join(dir, 'events.jsonl'), `${events.map(e => JSON.stringify(e)).join('\n')}\n`);
    assert.deepEqual(common.usageFromRelayDir('opencode', dir), { usage, cost: result.cost, sessionId: 'oc-1', coverage: 'complete', status: 'completed' }, label);
  }
});
