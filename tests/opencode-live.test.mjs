// Real-binary smoke tests: an isolated OpenCode 2.x reviewer, through dispatch() and the bundled relay, keeping only a
// mock provider plugin; and OpenCode as a host with the generated plugin. Runs only with opencode >= 2.4.4 on PATH and CI unset; it needs no network or model tokens.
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
  const cfgDir = path.join(process.env.XDG_CONFIG_HOME, 'cross-agent-review');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ version: 'cross-agent-review.config.v1', opencodeKeepPlugins: [provider] }));

  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
  const git = args => { const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'source.txt'), 'unchanged\n');
  git(['add', '.']);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);
  const head = git(['rev-parse', 'HEAD']);

  const { dispatch } = await import('../skills/cross-agent-review/scripts/lib/reviewers/index.mjs');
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

  // The tools a real OpenCode offers the model, and a shell call it makes anyway.
  const offered = async (name, web) => {
    process.env.MOCK_PROVIDER_LOG = path.join(scratch, `${name}.jsonl`);
    process.env.MOCK_PROVIDER_SHELL = `touch ${path.join(scratch, name)}`;
    try {
      await dispatch({ role: 'main', who: { implementer: 'opencode', dials: { model: 'mock/reviewer' } }, brief: 'Review only.', cwd: repo, outDir: path.join(scratch, `out-${name}`), timeout: '3m', web });
    } finally { delete process.env.MOCK_PROVIDER_LOG; delete process.env.MOCK_PROVIDER_SHELL; }
    const requests = fs.readFileSync(path.join(scratch, `${name}.jsonl`), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    return { tools: new Set(requests.flatMap(request => (request.tools ?? []).map(tool => tool.function.name))), ran: fs.existsSync(path.join(scratch, name)) };
  };
  const own = await offered('own-work', 'full');
  assert.ok(own.tools.has('webfetch') && own.tools.has('shell') && own.ran, [...own.tools].join());
  const pull = await offered('pull-request', 'search');
  assert.ok(pull.tools.has('read') && !['webfetch', 'shell', 'write', 'edit'].some(tool => pull.tools.has(tool)) && !pull.ran, [...pull.tools].join());
});

test('OpenCode 2.x as a host: the generated plugin denies an unapproved push and blocks once on an unfinished review', { skip, timeout: 300_000 }, async () => {
  const setup = await import('../skills/cross-agent-review/scripts/setup.mjs');
  const cli = path.resolve(new URL('../skills/cross-agent-review/scripts/debate.mjs', import.meta.url).pathname);
  /** Run one prompt in a fresh repository whose mock model first calls the shell with `command`. */
  const host = (command, { agent = 'build', reply = 'done' } = {}) => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-opencode-host-')));
    after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OPENCODE_|DEBATE)/.test(key)));
    const log = path.join(scratch, 'requests.jsonl');
    Object.assign(env, { HOME: path.join(scratch, 'home'), XDG_CONFIG_HOME: path.join(scratch, 'xdg'), XDG_DATA_HOME: path.join(scratch, 'data'),
      XDG_STATE_HOME: path.join(scratch, 'state'), XDG_CACHE_HOME: path.join(scratch, 'cache'), DEBATE_HOME: path.join(scratch, 'debate'),
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', MOCK_PROVIDER_SHELL: command, MOCK_PROVIDER_LOG: log, MOCK_PROVIDER_REPLY: reply });
    const plugins = path.join(env.XDG_CONFIG_HOME, 'opencode', 'plugins');
    fs.mkdirSync(plugins, { recursive: true });
    fs.writeFileSync(path.join(plugins, 'debate.js'), setup.opencodePlugin(cli, 2));
    fs.copyFileSync(new URL('./fixtures/opencode-mock-provider.js', import.meta.url), path.join(plugins, 'mock-provider.js'));
    const repo = path.join(scratch, 'repo');
    fs.mkdirSync(repo);
    const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'source.txt'), 'unchanged\n');
    git('add', '.');
    git('-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
    const r = spawnSync('opencode', ['run', '--standalone', '--auto', '--agent', agent, '-m', 'mock/reviewer', 'go'], { cwd: repo, env, encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    const turns = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(request => request.tools?.length);
    const sessions = path.join(env.DEBATE_HOME, 'sessions');
    const session = JSON.parse(fs.readFileSync(path.join(sessions, fs.readdirSync(sessions).find(name => name.startsWith('opencode'))), 'utf8'));
    return { turns, session, stderr: r.stderr };
  };
  const text = message => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content));

  const push = host('git push origin main');
  assert.equal(push.turns.length, 2, 'a session without a candidate goes idle without a block');
  assert.match(text(push.turns[0].messages.find(message => message.role === 'system')), /debate-code: before reporting implementation complete.*Seat: opencode\. Session ID: ses_/s);
  assert.match(text(push.turns[1].messages.find(message => message.role === 'tool')), /debate-code: unsupported push command/);

  // the shell gets no session ID, so the command takes it from the state that the prompt hook saved
  const edit = host(`echo changed >> source.txt; node ${JSON.stringify(cli)} code begin --seat opencode --session "$(sed -n 's/.*"sessionId": "\\([^"]*\\)".*/\\1/p' "$DEBATE_HOME"/sessions/opencode*)" --cwd .`);
  assert.equal(edit.turns.length, 3, 'the gate continues the turn once, then lets it go idle');
  assert.match(text(edit.turns[2].messages.at(-1)), /debate-code: active candidate run .* is awaiting its candidate commit/);
  assert.equal(edit.session.generation, 1, 'the gate message is not a user prompt');

  const plan = host('', { agent: 'plan', reply: '<proposed_plan>\n# Plan\n</proposed_plan>' });
  assert.match(text(plan.turns[0].messages.find(message => message.role === 'system')), /debate-plan: this session is in plan mode/);
  assert.equal(plan.turns.length, 2, 'an unreviewed plan is sent back once');
  assert.match(text(plan.turns[1].messages.at(-1)), /debate-plan: the proposed plan carries no debate-plan review block/);
});
