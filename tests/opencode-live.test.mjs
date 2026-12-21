// Real-binary smoke test: an isolated OpenCode 2.x reviewer, through dispatch() and the bundled relay, keeping only a
// mock provider plugin. Runs only with opencode >= 2.4.4 on PATH and CI unset; it needs no network or model tokens.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const probe = spawnSync('opencode', ['--version'], { encoding: 'utf8', timeout: 60_000 });
const [major = 0, minor = 0, patch = 0] = (/(\d+)\.(\d+)\.(\d+)/.exec(probe.stdout || '') || []).slice(1).map(Number);
const skip = process.env.CI ? 'CI is set' : major * 1e6 + minor * 1e3 + patch < 2_004_004 ? 'needs opencode >= 2.4.4 on PATH' : false;

test('an isolated OpenCode 2.x reviewer keeps only the configured plugins and leaves the checkout clean', { skip, timeout: 300_000 }, async () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-opencode-live-')));
  after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  // A private home: the user's OpenCode config and plugins stay out, and a canary plugin there proves isolation.
  Object.assign(process.env, { HOME: path.join(scratch, 'home'), XDG_CONFIG_HOME: path.join(scratch, 'xdg'),
    XDG_DATA_HOME: path.join(scratch, 'data'), XDG_STATE_HOME: path.join(scratch, 'state-xdg'), XDG_CACHE_HOME: path.join(scratch, 'cache'),
    DEBATE_HOME: path.join(scratch, 'debate'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
  for (const key of Object.keys(process.env)) if (/^OPENCODE_/.test(key) || key === 'DELEGATE_SKILLS_DIR') delete process.env[key];
  const canaryMark = path.join(scratch, 'canary-loaded');
  const canary = path.join(process.env.XDG_CONFIG_HOME, 'opencode', 'plugins', 'canary.js');
  fs.mkdirSync(path.dirname(canary), { recursive: true });
  fs.writeFileSync(canary, `import fs from 'node:fs';\nexport default { id: 'canary', async setup() { fs.writeFileSync(${JSON.stringify(canaryMark)}, 'loaded'); } };\n`);
  const provider = path.join(scratch, 'plugins', 'mock-provider.js');
  fs.mkdirSync(path.dirname(provider), { recursive: true });
  fs.copyFileSync(new URL('./fixtures/opencode-mock-provider.js', import.meta.url), provider);
  const cfgDir = path.join(process.env.XDG_CONFIG_HOME, 'cross-debate');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ version: 'cross-debate.config.v1', opencodeKeepPlugins: [provider] }));

  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
  const git = args => { const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'source.txt'), 'unchanged\n');
  git(['add', '.']);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);
  const head = git(['rev-parse', 'HEAD']);

  const { dispatch } = await import('../skills/cross-debate/scripts/lib/reviewers/index.mjs');
  const outDir = path.join(scratch, 'out');
  const response = await dispatch({ role: 'main', who: { implementer: 'opencode', dials: { model: 'mock/reviewer' } },
    brief: 'Review only. Reply with one line.', cwd: repo, outDir, timeout: '3m' });

  assert.equal(response.text, 'mock review complete');
  const result = JSON.parse(fs.readFileSync(path.join(outDir, 'main', 'result.json'), 'utf8'));
  assert.equal(result.status, 'completed');
  assert.match(result.sessionId, /^ses_/);
  assert.equal(result.isolated, true);
  assert.deepEqual(result.keptPlugins, [provider]);
  assert.deepEqual(result.touchedFiles, []);
  assert.equal(fs.existsSync(canaryMark), false, 'a plugin from the user config loaded into the isolated reviewer');
  assert.equal(git(['status', '--porcelain']), '');
  assert.equal(git(['rev-parse', 'HEAD']), head);
});
