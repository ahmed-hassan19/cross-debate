import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  codexIsolationEnabled,
  prepareCodexIsolation,
  runRelayAsync,
} from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { dispatch } from '../skills/cross-agent-review/scripts/lib/reviewers/index.mjs';
import { makeFakeBin } from './helpers/fake-cli.mjs';
import { makeRepo, makeTmp } from './helpers/repo.mjs';

function seedFakeUserHome(root) {
  const realHome = path.join(root, 'real-home');
  const realCodex = path.join(realHome, '.codex');
  for (const [file, text] of Object.entries({
    '.codex/auth.json': '{"token":"test-auth"}\n',
    '.codex/AGENTS.md': 'Always use humanizer skill.\n',
    '.codex/config.toml': 'model = "user-default"\n',
    '.codex/hooks.json': '{"hooks":[]}\n',
    '.codex/skills/custom/SKILL.md': '# Custom\n',
    '.codex/plugins/p1/plugin.json': '{}\n',
    '.codex/session_index.jsonl': '{"id":"thr-1"}\n',
    '.codex/sessions/thr-1.jsonl': '{}\n',
    '.agents/skills/humanizer/SKILL.md': '# Humanizer\n',
  })) {
    fs.mkdirSync(path.dirname(path.join(realHome, file)), { recursive: true });
    fs.writeFileSync(path.join(realHome, file), text, { mode: 0o600 });
  }
  return { realHome, realCodex };
}

test('codexIsolationEnabled defaults on, honors 0/false/1/true, and rejects invalid values', () => {
  for (const [value, enabled] of [[undefined, true], ['', true], ['1', true], ['true', true], ['0', false], ['false', false]]) {
    assert.equal(codexIsolationEnabled({ DEBATE_CODEX_ISOLATE: value }), enabled, String(value));
  }
  assert.throws(() => codexIsolationEnabled({ DEBATE_CODEX_ISOLATE: 'maybe' }), /DEBATE_CODEX_ISOLATE/);
});

test('prepareCodexIsolation links auth.json, and the sessions only to resume, and hides AGENTS.md, config, plugins, hooks and skills', () => {
  const dir = makeTmp('debate-codex-iso-unit-');
  try {
    const { realHome, realCodex } = seedFakeUserHome(dir);
    fs.writeFileSync(path.join(realCodex, 'auth.json.lock'), '');
    const prepare = (options, isolate = '1') => prepareCodexIsolation({ implementer: 'codex', ...options, env: { HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: isolate } });
    for (const extraArgs of [undefined, ['--session', 'thr-1'], ['--session=thr-1'], ['--resume-last']]) {
      const label = String(extraArgs), { env, cleanup } = prepare({ extraArgs });
      try {
        assert.notEqual(env.HOME, realHome, label);
        assert.notEqual(env.CODEX_HOME, realCodex, label);
        for (const home of [env.HOME, env.CODEX_HOME]) assert.equal(fs.statSync(home).mode & 0o777, 0o700, label);
        assert.deepEqual(fs.readdirSync(env.CODEX_HOME).sort(), ['auth.json', 'auth.json.lock', ...(extraArgs ? ['session_index.jsonl', 'sessions'] : [])], label);
        assert.equal(fs.lstatSync(path.join(env.CODEX_HOME, 'auth.json')).isSymbolicLink(), true, label);
        assert.equal(fs.readFileSync(path.join(env.CODEX_HOME, 'auth.json'), 'utf8'), '{"token":"test-auth"}\n', label);
        if (extraArgs) assert.equal(fs.existsSync(path.join(env.CODEX_HOME, 'sessions', 'thr-1.jsonl')), true, label);
        assert.equal(fs.existsSync(path.join(env.HOME, '.agents')), false, label);
      } finally { cleanup(); }
      assert.equal(fs.existsSync(path.dirname(env.CODEX_HOME)), false, `${label}: cleanup removes the temporary root`);
      for (const kept of ['auth.json', 'sessions/thr-1.jsonl']) assert.equal(fs.existsSync(path.join(realCodex, kept)), true, `${label}: cleanup never touches the real ${kept}`);
    }

    for (const [label, off] of [['opt-out', prepare({}, '0')], ['another CLI', prepare({ implementer: 'opencode' })]]) {
      assert.deepEqual([off.env.HOME, off.env.CODEX_HOME], [realHome, realCodex], label);
      off.cleanup();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the relay and dispatch run Codex with an isolated HOME and CODEX_HOME, unless opted out, and clean up afterward', async () => {
  const dir = makeTmp('debate-codex-iso-e2e-');
  const savedEnv = { ...process.env };
  try {
    const { realHome, realCodex } = seedFakeUserHome(dir);
    const capture = path.join(dir, 'captured.jsonl');
    const bin = makeFakeBin(dir, { codex: `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('codex-cli 0.179.0');
  process.exit(0);
}
const { HOME: home, CODEX_HOME: codexHome } = process.env;
fs.appendFileSync(process.env.CAPTURE_ENV, JSON.stringify({ home, codexHome, entries: fs.readdirSync(codexHome).sort(), hasAgentsSkills: fs.existsSync(path.join(home, '.agents', 'skills')) }) + '\\n');
fs.writeFileSync(args[args.indexOf('-o') + 1], 'ok');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
` });
    for (const name of Object.keys(process.env)) if (/^(DEBATE|GIT_)/.test(name)) delete process.env[name];
    Object.assign(process.env, { HOME: realHome, CODEX_HOME: realCodex, XDG_CONFIG_HOME: path.join(dir, 'xdg'), PATH: `${bin}:/usr/bin:/bin`, CAPTURE_ENV: capture });

    const cwd = makeRepo(path.join(dir, 'repo')), timeout = '1m', briefPath = path.join(dir, 'brief.md');
    fs.writeFileSync(briefPath, 'Review.');
    const relay = (name, env) => runRelayAsync({ implementer: 'codex', dials: { model: 'm1' }, briefPath, cwd, outDir: path.join(dir, `out-${name}`), timeout, env });
    const isolated = await relay('isolated');
    assert.equal(isolated.exitCode, 0, isolated.stderrTail);
    const dispatched = await dispatch({ role: 'main', who: { implementer: 'codex', dials: { model: 'm1' } }, brief: 'Review.', cwd, outDir: path.join(dir, 'out-dispatched'), timeout });
    assert.equal(dispatched.text, 'ok');
    const optedOut = await relay('opted-out', { DEBATE_CODEX_ISOLATE: '0' });
    assert.equal(optedOut.exitCode, 0, optedOut.stderrTail);
    // An invalid value rejects the returned promise; a synchronous throw would fail here, outside assert.rejects.
    const invalid = relay('invalid', { DEBATE_CODEX_ISOLATE: 'invalid' });
    await assert.rejects(invalid, /DEBATE_CODEX_ISOLATE/);

    const records = fs.readFileSync(capture, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(records.length, 3);
    for (const rec of records.slice(0, 2)) {
      assert.notEqual(rec.home, realHome);
      assert.notEqual(rec.codexHome, realCodex);
      assert.deepEqual(rec.entries, ['auth.json']);
      assert.equal(rec.hasAgentsSkills, false);
      assert.equal(fs.existsSync(path.dirname(rec.codexHome)), false, 'isolated temp dir must be cleaned up after relay exits');
    }
    assert.deepEqual([records[2].home, records[2].codexHome, records[2].hasAgentsSkills], [realHome, realCodex, true]);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
