// Exercise the bundled relay through every cross-agent-review dispatch shape, without model calls.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runRelay, resetOpencodeMajor, isolationArgs } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { dispatch } from '../skills/cross-agent-review/scripts/lib/reviewers/index.mjs';

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-vendor-')));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
for (const key of ['DELEGATE_SKILLS_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS']) delete process.env[key];
Object.assign(process.env, { HOME: path.join(scratch, 'home'), XDG_CONFIG_HOME: path.join(scratch, 'xdg'),
  DEBATE_HOME: path.join(scratch, 'state'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const bin = path.join(scratch, 'bin');
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.symlinkSync(process.execPath, path.join(bin, 'node'));
process.env.PATH = `${bin}:/usr/bin:/bin`;
fs.writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) console.log(process.env.FAKE_VERSION);
else {
  fs.writeFileSync(process.env.FAKE_ARGV, JSON.stringify(process.argv.slice(2)));
  const plugins = process.env.OPENCODE_CONFIG_DIR && require('node:path').join(process.env.OPENCODE_CONFIG_DIR, 'plugins');
  fs.writeFileSync(process.env.FAKE_ARGV + '.plugins', JSON.stringify(plugins && fs.existsSync(plugins) ? fs.readdirSync(plugins) : null));
  for (const event of JSON.parse(process.env.FAKE_STEPS || '[]')) console.log(JSON.stringify(event));
  console.log(JSON.stringify({type:'text',part:{id:'answer',type:'text',text:'review complete'}}));
}
`, { mode: 0o755 });
fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('codex-cli 0.169.0');
else {
  fs.writeFileSync(process.env.FAKE_ARGV, JSON.stringify(args));
  fs.writeFileSync(args[args.indexOf('-o') + 1], 'review complete');
  console.log(JSON.stringify({type:'thread.started',thread_id:'thread-test'}));
}
`, { mode: 0o755 });
const model = 'cloudflare/@cf/meta/llama';
const keptPlugin = path.join(scratch, 'plugins', 'provider.js');
fs.mkdirSync(path.dirname(keptPlugin), { recursive: true });
fs.writeFileSync(keptPlugin, 'export default { id: "provider" };\n');
const cfgDir = path.join(process.env.XDG_CONFIG_HOME, 'cross-agent-review');
fs.mkdirSync(cfgDir, { recursive: true });
fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ version: 'cross-agent-review.config.v1', opencodeKeepPlugins: [keptPlugin] }));

for (const shape of ['plan', 'judge', 'dispatch', 'resume']) {
  test(`bundled Codex: ${shape} suppresses project docs and stays read-only`, async () => {
    const dir = fs.mkdtempSync(path.join(scratch, 'codex-'));
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const init = spawnSync('git', ['init', '-q', repo], { encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    process.env.FAKE_ARGV = path.join(dir, 'argv.json');
    const outDir = path.join(dir, 'output');
    let result;
    if (shape === 'dispatch') {
      const response = await dispatch({ role: 'main', who: { implementer: 'codex', dials: { model: 'review-model', effort: 'high' } },
        brief: 'Review only.', cwd: repo, outDir, timeout: '10s' });
      assert.equal(response.text, 'review complete');
      result = JSON.parse(fs.readFileSync(path.join(outDir, 'main', 'result.json')));
    } else {
      const briefPath = path.join(dir, 'brief.md');
      fs.writeFileSync(briefPath, 'Review only.');
      const dials = shape === 'judge' ? { model: 'judge-model', effort: 'medium' } : { model: 'review-model', effort: 'high' };
      const response = await runRelay({ implementer: 'codex', dials, briefPath, cwd: repo, outDir,
        timeout: '10s', extraArgs: shape === 'resume' ? ['--session', 'thread-test'] : [] });
      assert.equal(response.exitCode, 0, response.stderrTail);
      result = response.result;
    }
    assert.equal(result.status, 'completed');
    assert.equal(result.finalMessage, 'review complete');
    assert.equal(result.noProjectDoc, true);
    assert.equal(result.ignoreUserConfig, true);
    assert.deepEqual(result.touchedFiles, []);
    const argv = JSON.parse(fs.readFileSync(process.env.FAKE_ARGV));
    const override = argv.indexOf('project_doc_max_bytes=0');
    assert.equal(argv.filter(arg => arg === 'project_doc_max_bytes=0').length, 1);
    assert.equal(argv[override - 1], '-c');
    assert.equal(argv[argv.indexOf('-s') + 1], 'read-only');
    assert.equal(argv[argv.indexOf('-m') + 1], shape === 'judge' ? 'judge-model' : 'review-model');
    if (shape === 'resume') {
      assert.equal(argv[argv.indexOf('resume') + 1], 'thread-test');
      assert.ok(override > argv.indexOf('resume'));
    }
  });
}

test('only a confirmed OpenCode 1.x drops isolation; an unreadable version still asks the relay for it', () => {
  const expect = { '1.17.13': [], '2.2.5': ['--isolated', '--keep-plugin', keptPlugin], '': ['--isolated', '--keep-plugin', keptPlugin] };
  for (const [version, args] of Object.entries(expect)) {
    process.env.FAKE_VERSION = version;
    resetOpencodeMajor();
    assert.deepEqual(isolationArgs('opencode'), args, `version ${JSON.stringify(version)}`);
  }
  assert.deepEqual(isolationArgs('codex'), []);
  resetOpencodeMajor();
});

test('bundled OpenCode reports a summed cost only when every started step finished', async () => {
  const dir = fs.mkdtempSync(path.join(scratch, 'cost-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  const briefPath = path.join(dir, 'brief.md');
  fs.writeFileSync(briefPath, 'Review only.');
  const step = cost => [{ type: 'step_start', part: {} }, { type: 'step_finish', part: { cost } }];
  Object.assign(process.env, { FAKE_VERSION: '2.2.5', FAKE_ARGV: path.join(dir, 'argv.json') });
  resetOpencodeMajor();
  try {
    // 2.x emits no step_finish for a run's final step, so a partial sum would undercount: report it unknown.
    for (const [events, cost] of [[[...step(0.25), ...step(0.5)], 0.75], [[...step(0.25), { type: 'step_start', part: {} }], null]]) {
      process.env.FAKE_STEPS = JSON.stringify(events);
      const outDir = fs.mkdtempSync(path.join(dir, 'out-'));
      const response = await runRelay({ implementer: 'opencode', dials: { model }, briefPath, cwd: repo, outDir, timeout: '10s' });
      assert.equal(response.exitCode, 0, response.stderrTail);
      assert.equal(response.result.cost, cost);
    }
  } finally { delete process.env.FAKE_STEPS; }
});

for (const version of ['1.17.13', '2.2.5']) for (const shape of ['plan', 'judge', 'dispatch']) {
  test(`bundled OpenCode ${version}: ${shape} dials and read-only completion`, async () => {
    const dir = fs.mkdtempSync(path.join(scratch, 'case-'));
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const git = args => {
      const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'source.txt'), 'unchanged\n');
    git(['add', '.']);
    git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);
    const head = git(['rev-parse', 'HEAD']);
    Object.assign(process.env, { FAKE_VERSION: version, FAKE_ARGV: path.join(dir, 'argv.json') });
    resetOpencodeMajor();
    const variant = shape === 'plan' ? 'high' : 'low';
    const outDir = path.join(dir, 'output');
    let result;
    if (shape === 'dispatch') {
      const response = await dispatch({ role: 'main', who: { implementer: 'opencode', dials: { model, variant } },
        brief: 'Review only.', cwd: repo, outDir, timeout: '10s' });
      assert.equal(response.text, 'review complete');
      result = JSON.parse(fs.readFileSync(path.join(outDir, 'main', 'result.json')));
    } else {
      const briefPath = path.join(dir, 'brief.md');
      fs.writeFileSync(briefPath, 'Review only.');
      const response = await runRelay({ implementer: 'opencode', dials: { model, variant }, briefPath, cwd: repo, outDir, timeout: '10s' });
      assert.equal(response.exitCode, 0, response.stderrTail);
      result = response.result;
    }
    assert.equal(result.status, 'completed');
    assert.equal(result.finalMessage, 'review complete');
    assert.notEqual(result.readOnlyViolation, true);
    const argv = JSON.parse(fs.readFileSync(process.env.FAKE_ARGV));
    assert.equal(argv[argv.indexOf('--model') + 1], version.startsWith('2') ? `${model}#${variant}` : model);
    assert.equal(argv.includes('--variant'), version.startsWith('1'));
    if (version.startsWith('1')) assert.equal(argv[argv.indexOf('--variant') + 1], variant);
    assert.equal(argv[argv.indexOf('--agent') + 1], 'plan');
    assert.equal(argv.includes('--auto'), false);
    // 2.x reviewers run isolated on a private server, keeping only the plugins named in settings; 1.x has neither.
    const isolated = version.startsWith('2');
    assert.equal(argv.includes('--standalone'), isolated);
    assert.equal(result.isolated, isolated);
    assert.deepEqual(result.keptPlugins, isolated ? [keptPlugin] : []);
    assert.deepEqual(JSON.parse(fs.readFileSync(`${process.env.FAKE_ARGV}.plugins`)), isolated ? ['provider.js'] : null);
    assert.equal(git(['status', '--porcelain']), '');
    assert.equal(git(['rev-parse', 'HEAD']), head);
    assert.equal(fs.readFileSync(path.join(repo, 'source.txt'), 'utf8'), 'unchanged\n');
  });
}
