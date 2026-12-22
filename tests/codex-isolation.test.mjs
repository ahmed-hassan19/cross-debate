import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  codexIsolationEnabled,
  prepareCodexIsolation,
  runRelay,
  runRelayAsync,
} from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { dispatch } from '../skills/cross-agent-review/scripts/lib/reviewers/index.mjs';

function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function seedFakeUserHome(root) {
  const realHome = path.join(root, 'real-home');
  const realCodex = path.join(realHome, '.codex');
  const humanizerDir = path.join(realHome, '.agents', 'skills', 'humanizer');
  fs.mkdirSync(path.join(realCodex, 'skills', 'custom'), { recursive: true });
  fs.mkdirSync(path.join(realCodex, 'plugins', 'p1'), { recursive: true });
  fs.mkdirSync(path.join(realCodex, 'sessions'), { recursive: true });
  fs.mkdirSync(humanizerDir, { recursive: true });
  fs.writeFileSync(path.join(realCodex, 'auth.json'), '{"token":"test-auth"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(realCodex, 'AGENTS.md'), 'Always use humanizer skill.\n');
  fs.writeFileSync(path.join(realCodex, 'config.toml'), 'model = "user-default"\n');
  fs.writeFileSync(path.join(realCodex, 'hooks.json'), '{"hooks":[]}\n');
  fs.writeFileSync(path.join(realCodex, 'session_index.jsonl'), '{"id":"thr-1"}\n');
  fs.writeFileSync(path.join(realCodex, 'sessions', 'thr-1.jsonl'), '{}\n');
  fs.writeFileSync(path.join(humanizerDir, 'SKILL.md'), '# Humanizer\n');
  return { realHome, realCodex };
}

test('codexIsolationEnabled defaults on, honors 0/false/1/true, and rejects invalid values', () => {
  assert.equal(codexIsolationEnabled({}), true);
  assert.equal(codexIsolationEnabled({ DEBATE_CODEX_ISOLATE: '' }), true);
  assert.equal(codexIsolationEnabled({ DEBATE_CODEX_ISOLATE: '1' }), true);
  assert.equal(codexIsolationEnabled({ DEBATE_CODEX_ISOLATE: 'true' }), true);
  assert.equal(codexIsolationEnabled({ DEBATE_CODEX_ISOLATE: '0' }), false);
  assert.equal(codexIsolationEnabled({ DEBATE_CODEX_ISOLATE: 'false' }), false);
  assert.throws(() => codexIsolationEnabled({ DEBATE_CODEX_ISOLATE: 'maybe' }), /DEBATE_CODEX_ISOLATE/);
});

test('prepareCodexIsolation hides AGENTS.md, config, plugins, hooks, and ~/.agents/skills while linking auth.json', () => {
  const dir = makeTmp('debate-codex-iso-unit-');
  try {
    const { realHome, realCodex } = seedFakeUserHome(dir);
    const iso = prepareCodexIsolation({
      implementer: 'codex',
      env: { HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: '1' },
    });
    try {
      assert.notEqual(iso.env.HOME, realHome);
      assert.notEqual(iso.env.CODEX_HOME, realCodex);
      assert.equal(fs.statSync(iso.env.HOME).mode & 0o777, 0o700);
      assert.equal(fs.statSync(iso.env.CODEX_HOME).mode & 0o777, 0o700);
      assert.equal(fs.existsSync(path.join(iso.env.CODEX_HOME, 'auth.json')), true);
      assert.equal(fs.lstatSync(path.join(iso.env.CODEX_HOME, 'auth.json')).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(path.join(iso.env.CODEX_HOME, 'auth.json'), 'utf8'), '{"token":"test-auth"}\n');
      assert.equal(fs.existsSync(path.join(iso.env.CODEX_HOME, 'AGENTS.md')), false);
      assert.equal(fs.existsSync(path.join(iso.env.CODEX_HOME, 'config.toml')), false);
      assert.equal(fs.existsSync(path.join(iso.env.CODEX_HOME, 'hooks.json')), false);
      assert.equal(fs.existsSync(path.join(iso.env.CODEX_HOME, 'plugins')), false);
      assert.equal(fs.existsSync(path.join(iso.env.CODEX_HOME, 'skills')), false);
      assert.equal(fs.existsSync(path.join(iso.env.CODEX_HOME, 'sessions')), false);
      assert.equal(fs.existsSync(path.join(iso.env.HOME, '.agents')), false);
    } finally {
      const isoRoot = path.dirname(iso.env.CODEX_HOME);
      iso.cleanup();
      assert.equal(fs.existsSync(isoRoot), false, 'cleanup must remove temp isolation root');
      assert.equal(fs.existsSync(path.join(realCodex, 'auth.json')), true, 'cleanup must never touch real auth.json');
    }

    // Resume mode (--session, --session=, and --resume-last) links sessions and session_index.jsonl while still excluding AGENTS.md and skills
    fs.writeFileSync(path.join(realCodex, 'auth.json.lock'), '');
    for (const extraArgs of [['--session', 'thr-1'], ['--session=thr-1'], ['--resume-last']]) {
      const isoRes = prepareCodexIsolation({
        implementer: 'codex',
        extraArgs,
        env: { HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: '1' },
      });
      try {
        assert.equal(fs.existsSync(path.join(isoRes.env.CODEX_HOME, 'auth.json')), true);
        assert.equal(fs.existsSync(path.join(isoRes.env.CODEX_HOME, 'auth.json.lock')), true);
        assert.equal(fs.existsSync(path.join(isoRes.env.CODEX_HOME, 'sessions', 'thr-1.jsonl')), true);
        assert.equal(fs.existsSync(path.join(isoRes.env.CODEX_HOME, 'session_index.jsonl')), true);
        assert.equal(fs.existsSync(path.join(isoRes.env.CODEX_HOME, 'AGENTS.md')), false);
        assert.equal(fs.existsSync(path.join(isoRes.env.HOME, '.agents')), false);
      } finally {
        isoRes.cleanup();
      }
    }

    // Opt-out and non-codex implementers leave HOME and CODEX_HOME untouched
    const off = prepareCodexIsolation({ implementer: 'codex', env: { HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: '0' } });
    assert.equal(off.env.HOME, realHome);
    assert.equal(off.env.CODEX_HOME, realCodex);
    off.cleanup();

    const other = prepareCodexIsolation({ implementer: 'opencode', env: { HOME: realHome, CODEX_HOME: realCodex, DEBATE_CODEX_ISOLATE: '1' } });
    assert.equal(other.env.HOME, realHome);
    assert.equal(other.env.CODEX_HOME, realCodex);
    other.cleanup();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runRelay, runRelayAsync, and dispatch isolate Codex HOME/CODEX_HOME and clean up temp dirs afterward', async () => {
  const dir = makeTmp('debate-codex-iso-e2e-');
  const prevEnv = {
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    PATH: process.env.PATH,
    DEBATE_CODEX_ISOLATE: process.env.DEBATE_CODEX_ISOLATE,
    CAPTURE_ENV: process.env.CAPTURE_ENV,
  };
  try {
    const { realHome, realCodex } = seedFakeUserHome(dir);
    const repo = path.join(dir, 'repo');
    const bin = path.join(dir, 'bin');
    const capture = path.join(dir, 'captured.jsonl');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);

    fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('codex-cli 0.179.0');
  process.exit(0);
}
const home = process.env.HOME || '';
const codexHome = process.env.CODEX_HOME || '';
const entries = fs.existsSync(codexHome) ? fs.readdirSync(codexHome).sort() : [];
const hasAgentsSkills = fs.existsSync(path.join(home, '.agents', 'skills'));
fs.appendFileSync(process.env.CAPTURE_ENV, JSON.stringify({ home, codexHome, entries, hasAgentsSkills }) + '\\n');
fs.writeFileSync(args[args.indexOf('-o') + 1], 'ok');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
`, { mode: 0o755 });

    process.env.HOME = realHome;
    process.env.CODEX_HOME = realCodex;
    process.env.PATH = `${bin}:${prevEnv.PATH || '/usr/bin:/bin'}`;
    delete process.env.DEBATE_CODEX_ISOLATE;
    process.env.CAPTURE_ENV = capture;

    const briefPath = path.join(dir, 'brief.md');
    fs.writeFileSync(briefPath, 'Review.');

    const syncRes = await runRelay({ implementer: 'codex', dials: { model: 'm1' }, briefPath, cwd: repo, outDir: path.join(dir, 'out-sync'), timeout: '10s' });
    assert.equal(syncRes.exitCode, 0, syncRes.stderrTail);

    const asyncRes = await runRelayAsync({ implementer: 'codex', dials: { model: 'm1' }, briefPath, cwd: repo, outDir: path.join(dir, 'out-async'), timeout: '10s' });
    assert.equal(asyncRes.exitCode, 0, asyncRes.stderrTail);

    const dispRes = await dispatch({ role: 'main', who: { implementer: 'codex', dials: { model: 'm1' } }, brief: 'Review.', cwd: repo, outDir: path.join(dir, 'out-disp'), timeout: '10s' });
    assert.equal(dispRes.text, 'ok');

    // Explicit opt-out via DEBATE_CODEX_ISOLATE=0 keeps real HOME and CODEX_HOME
    const optOutRes = await runRelay({ implementer: 'codex', dials: { model: 'm1' }, briefPath, cwd: repo, outDir: path.join(dir, 'out-optout'), timeout: '10s', env: { DEBATE_CODEX_ISOLATE: '0' } });
    assert.equal(optOutRes.exitCode, 0, optOutRes.stderrTail);

    // runRelayAsync rejects its returned Promise on invalid isolation config instead of throwing synchronously
    const badPromise = runRelayAsync({ implementer: 'codex', dials: { model: 'm1' }, briefPath, cwd: repo, outDir: path.join(dir, 'out-bad'), timeout: '10s', env: { DEBATE_CODEX_ISOLATE: 'invalid' } });
    assert.equal(typeof badPromise?.then, 'function');
    await assert.rejects(badPromise, /DEBATE_CODEX_ISOLATE/);

    const records = fs.readFileSync(capture, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(records.length, 4);
    for (const rec of records.slice(0, 3)) {
      assert.notEqual(rec.home, realHome);
      assert.notEqual(rec.codexHome, realCodex);
      assert.deepEqual(rec.entries, ['auth.json']);
      assert.equal(rec.hasAgentsSkills, false);
      assert.equal(fs.existsSync(path.dirname(rec.codexHome)), false, 'isolated temp dir must be cleaned up after relay exits');
    }
    assert.equal(records[3].home, realHome);
    assert.equal(records[3].codexHome, realCodex);
    assert.equal(records[3].hasAgentsSkills, true);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
