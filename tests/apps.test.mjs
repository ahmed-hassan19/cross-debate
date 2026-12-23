// Desktop apps that start the host CLIs (T3 Code, Orca): plan reminder, push gate, hook entries and doctor rows. Offline and hermetic.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'cross-agent-review', 'scripts');
const CLI = path.join(SCRIPTS, 'debate.mjs');
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-apps-')));
const HOME = path.join(SCRATCH, 'debate-home');
for (const name of Object.keys(process.env)) if (/^(GIT_|DEBATE|CODEX_|CLAUDE_|T3CODE_|ORCA_)/.test(name)) delete process.env[name];
Object.assign(process.env, { HOME: path.join(SCRATCH, 'user'), DEBATE_HOME: HOME, XDG_CONFIG_HOME: path.join(SCRATCH, 'user', '.config'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });
const T3 = path.join(process.env.HOME, '.t3');
const ORCA = path.join(SCRATCH, 'orca-data');
process.env.ORCA_USER_DATA_PATH = ORCA;

const { APPS } = await import(path.join(SCRIPTS, 'lib', 'apps.mjs'));
const common = await import(path.join(SCRIPTS, 'lib', 'common.mjs'));
const { handleHook } = await import(path.join(SCRIPTS, 'hooks.mjs'));
const setup = await import(path.join(SCRIPTS, 'setup.mjs'));
beforeEach(() => { fs.mkdirSync(process.env.HOME, { recursive: true }); for (const dir of [T3, ORCA]) fs.rmSync(dir, { recursive: true, force: true }); });
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const debate = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { cwd: SCRATCH, encoding: 'utf8' }); assert.equal(r.status, 0, r.stdout + r.stderr); return JSON.parse(r.stdout); };
function makeRepo(name) {
  const dir = path.join(SCRATCH, name);
  git(SCRATCH, 'init', '-q', '-b', 'main', dir);
  for (const [key, value] of [['user.email', 't@example.com'], ['user.name', 'T'], ['commit.gpgsign', 'false']]) git(dir, 'config', key, value);
  commit(dir, 'init');
  return dir;
}
function commit(dir, name) { fs.writeFileSync(path.join(dir, `${name}.txt`), name); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', name); return git(dir, 'rev-parse', 'HEAD'); }
function addRemote(dir, name = 'origin') { const bare = `${dir}-${name}.git`; git(SCRATCH, 'init', '-q', '--bare', '-b', 'main', bare); git(dir, 'remote', 'add', name, bare); return bare; }

const IN_T3 = { T3CODE_THREAD_ID: 'thread-1' };
const T3_TOOL = 'mcp__t3-code__pull_request_create';
const prompt = (agent, cwd, env, extra = {}) => handleHook(agent, 'UserPromptSubmit', { session_id: `s-${agent}`, cwd, permission_mode: 'default', ...extra }, { home: HOME, env }).output?.hookSpecificOutput.additionalContext ?? null;
/** The reason an app push tool is denied, or null when it passes. */
const pushTool = (cwd, input = {}, { agent = 'claude', tool = T3_TOOL, extra = {}, env = {} } = {}) => {
  const { output } = handleHook(agent, 'PreToolUse', { session_id: 's-push', cwd, tool_name: tool, tool_input: input, ...extra }, { home: HOME, env });
  if (output) assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  return output?.hookSpecificOutput.permissionDecisionReason ?? null;
};

test('a session in an app without plan mode is reminded to cross-review plans; Orca and a plain terminal are not', () => {
  const repo = makeRepo('reminder');
  assert.match(prompt('claude', repo, IN_T3), /^debate-plan: T3 Code has no plan mode.*Session ID: s-claude\./);
  for (const env of [{}, { ORCA_WORKTREE_ID: 'w' }]) assert.match(prompt('claude', repo, env), /^debate-code:/);
  assert.match(prompt('claude', repo, { ...IN_T3 }, { permission_mode: 'plan' }), /^debate-plan: this session is in plan mode/, 'a delegated plan-mode thread keeps the gated reminder');
  const codex = prompt('codex', repo, IN_T3).split('\n');
  assert.deepEqual(codex.map(line => line.split(':')[0]), ['debate-plan', 'debate-code'], 'the usual reminder stays');
  assert.match(prompt('codex', repo, {}), /^debate-code:/);
  const { runId } = debate('code', 'begin', '--seat', 'claude', '--session', 's-claude', '--cwd', repo);
  assert.match(prompt('claude', repo, IN_T3), new RegExp(`^debate-plan: T3 Code.*\\ndebate-code:.*${runId}`));
  common.changeRepositoryScope(makeRepo('reminder-off'), false, HOME);
  assert.equal(prompt('claude', path.join(SCRATCH, 'reminder-off'), IN_T3), null, 'opted-out repository');
});

test('the T3 pull request tool is denied until an approved push published the branch, without needing an upstream', () => {
  const repo = makeRepo('approved');
  addRemote(repo);
  git(repo, 'switch', '-q', '-c', 'feature');
  const { runId } = debate('code', 'begin', '--seat', 'claude', '--session', 's-push', '--cwd', repo);
  const sha = commit(repo, 'feature');
  const denied = pushTool(repo);
  assert.match(denied, /T3 Code's mcp__t3-code__pull_request_create pushes outside the push gate/);
  assert.match(denied, /feature is not on origin yet/);
  assert.match(denied, /code approve-push --run <id> --remote 'origin' --ref 'refs\/heads\/feature' /);
  debate('code', 'waive', '--run', runId, '--reason', 'user approved: trivial change');
  assert.match(pushTool(repo), /not on origin yet/, 'a closed review alone publishes nothing');
  const { command } = debate('code', 'approve-push', '--run', runId, '--remote', 'origin', '--ref', 'refs/heads/feature', '--reason', 'user approved: push feature to origin');
  assert.equal(handleHook('claude', 'PreToolUse', { session_id: 's-push', cwd: repo, tool_name: 'Bash', tool_input: { command } }, { home: HOME, env: {} }).output, null);
  assert.equal(spawnSync('sh', ['-c', command]).status, 0);
  assert.equal(spawnSync('git', ['rev-parse', '@{upstream}'], { cwd: repo }).status === 0, false, 'the approved push sets no upstream');
  assert.equal(pushTool(repo), null);
  fs.writeFileSync(path.join(repo, 'scratch.txt'), 'dirty');
  assert.equal(pushTool(repo), null, 'the tool pushes commits only, so a dirty worktree does not matter');
  fs.rmSync(path.join(repo, 'scratch.txt'));
  const next = commit(repo, 'later');
  assert.ok(pushTool(repo).includes(`feature is at ${next.slice(0, 12)} and origin/feature at ${sha.slice(0, 12)}`));
});

test('the push tool gate covers subagents, a named head, both Codex servers, and inputs it cannot check', () => {
  const repo = makeRepo('inputs');
  addRemote(repo);
  git(repo, 'push', '-q', 'origin', 'main');
  assert.equal(pushTool(repo), null, 'main is published');
  git(repo, 'branch', 'side');
  git(repo, 'switch', '-q', 'side');
  commit(repo, 'side');
  for (const extra of [{}, { agent_id: 'sub-1' }]) assert.match(pushTool(repo, {}, { extra }), /side is not on origin/, JSON.stringify(extra));
  assert.equal(pushTool(repo, { head: 'main' }), null, 'head names the branch to compare');
  git(repo, 'switch', '-q', 'main');
  assert.match(pushTool(repo, { head: 'side' }), /side is not on origin/);
  assert.match(pushTool(repo, { head: 'nope' }), /no local branch nope/);
  assert.match(pushTool(repo, { head: ['main'] }), /no branch to compare/);
  for (const tool of [T3_TOOL, 'mcp__t3-code-direct__pull_request_create']) {
    assert.match(pushTool(repo, { head: 'side' }, { agent: 'codex', tool, extra: { subagent: { id: 'x' } } }), /side is not on origin/, tool);
    assert.equal(pushTool(repo, {}, { agent: 'codex', tool }), null, tool);
  }
  assert.match(pushTool(repo, { private: true }), /different repository/);
  assert.equal(pushTool(repo, { private: false }), null);
  assert.match(pushTool(repo, '{"head":"side"}'), /input could not be read/);
  assert.match(pushTool(repo, { environmentId: 'here' }), /another machine/, 'unknown own ID');
  fs.mkdirSync(path.join(T3, 'userdata'), { recursive: true });
  fs.writeFileSync(path.join(T3, 'userdata', 'environment-id'), 'here\n');
  assert.equal(pushTool(repo, { environmentId: 'here' }), null);
  assert.match(pushTool(repo, { environmentId: 'there' }), /another machine/);
  git(repo, 'branch', 'fix&retry', 'side');
  assert.match(pushTool(repo, { head: 'fix&retry' }), /--ref 'refs\/heads\/fix&retry' /, 'a branch name cannot split the suggested command');
  git(repo, 'switch', '-q', '--detach');
  assert.match(pushTool(repo), /HEAD is detached/);
  assert.match(pushTool(SCRATCH), /neither a Git worktree/);
  assert.equal(pushTool(repo, { head: 'side' }, { tool: 'mcp__t3-code__pull_request_read' }), null, 'only the push tool is gated');
  common.changeRepositoryScope(repo, false, HOME, 'debate.gitGate');
  assert.equal(pushTool(repo, { head: 'side' }), null, 'the Git gate is off');
});

test('the push tool gate checks the worktree the session started in, not one Claude moved to', () => {
  const repo = makeRepo('moved');
  addRemote(repo);
  git(repo, 'push', '-q', 'origin', 'main');
  const other = path.join(SCRATCH, 'moved-other');
  git(repo, 'worktree', 'add', '-q', '-b', 'published', other);
  git(repo, 'push', '-q', 'origin', 'published');
  git(repo, 'switch', '-q', '-c', 'feature');
  commit(repo, 'feature');
  assert.match(pushTool(other, {}, { env: { CLAUDE_PROJECT_DIR: repo } }), /feature is not on origin/);
  assert.equal(pushTool(repo, {}, { env: { CLAUDE_PROJECT_DIR: other } }), null);
  assert.equal(pushTool(other, {}, { agent: 'codex', env: { CLAUDE_PROJECT_DIR: repo } }), null, 'only Claude hooks set the variable');
});

test('a plain project folder is checked through the one repository in it, as the app does', () => {
  const folder = path.join(SCRATCH, 'project');
  fs.mkdirSync(path.join(folder, 'notes'), { recursive: true });
  const env = { CLAUDE_PROJECT_DIR: folder };
  assert.match(pushTool(folder, {}, { env }), /neither a Git worktree nor a folder with exactly one repository/);
  const repo = makeRepo(path.join('project', 'app'));
  addRemote(repo);
  assert.match(pushTool(repo, {}, { env }), /main is not on origin yet/);
  git(repo, 'push', '-q', 'origin', 'main');
  assert.equal(pushTool(repo, {}, { env }), null);
  makeRepo(path.join('project', 'other'));
  assert.match(pushTool(repo, {}, { env }), /exactly one repository/, 'with several, the app cannot tell either');
});

test('a clone that tracks one branch is told how to record an approved push of another one', () => {
  const source = makeRepo('single-source');
  const bare = addRemote(source);
  git(source, 'push', '-q', 'origin', 'main');
  const repo = path.join(SCRATCH, 'single');
  git(SCRATCH, 'clone', '-q', '--single-branch', '--branch', 'main', bare, repo);
  git(repo, 'switch', '-q', '-c', 'feature');
  git(repo, 'push', '-q', 'origin', 'feature:refs/heads/feature');
  const denied = pushTool(repo);
  assert.match(denied, /feature is not on origin yet/);
  const [, command] = denied.match(/`(git fetch [^`]+)`/);
  assert.equal(handleHook('claude', 'PreToolUse', { session_id: 's-push', cwd: repo, tool_name: 'Bash', tool_input: { command } }, { home: HOME, env: {} }).output, null);
  assert.equal(spawnSync('sh', ['-c', command], { cwd: repo }).status, 0);
  assert.equal(pushTool(repo), null);
});

test('the push tool gate compares the remote the push would go to, and denies when that is unclear', () => {
  const repo = makeRepo('remotes');
  for (const remote of ['fork', 'mirror']) addRemote(repo, remote);
  git(repo, 'push', '-q', 'fork', 'main');
  assert.match(pushTool(repo), /unclear which remote main goes to/);
  git(repo, 'config', 'branch.main.remote', 'fork');
  git(repo, 'config', 'branch.main.merge', 'refs/heads/main');
  assert.equal(pushTool(repo), null, 'its own upstream');
  git(repo, 'config', 'remote.pushDefault', 'mirror');
  assert.match(pushTool(repo), /main is not on mirror/, 'remote.pushDefault wins over the upstream');
  git(repo, 'config', 'branch.main.pushRemote', 'fork');
  assert.equal(pushTool(repo), null, 'branch.<name>.pushRemote wins over remote.pushDefault');
  addRemote(repo);
  git(repo, 'switch', '-q', '-c', 'topic', '--track', 'fork/main');
  git(repo, 'config', '--unset', 'remote.pushDefault');
  assert.match(pushTool(repo), /topic is not on origin/, 'an upstream with another name is a base, not the destination');
  git(repo, 'branch', 'origin/topic');
  git(repo, 'push', '-q', 'origin', 'refs/heads/origin/topic:refs/heads/origin/topic');
  assert.match(pushTool(repo, { head: 'origin/topic' }), /starts with the name of its remote/);
});

test('the push tool stays denied when the remote pushes to another address than the one it was compared with', () => {
  const repo = makeRepo('push-address');
  const bare = addRemote(repo);
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  assert.equal(pushTool(repo), null);
  git(repo, 'remote', 'set-url', '--push', 'origin', `${bare}-elsewhere`);
  assert.match(pushTool(repo), /origin pushes to a different address than it fetches from.*gh pr create/s);
  git(repo, 'remote', 'set-url', '--push', 'origin', bare);
  assert.equal(pushTool(repo), null, 'the same address written twice');
  git(repo, 'remote', 'set-url', '--add', '--push', 'origin', `${bare}-second`);
  assert.match(pushTool(repo), /origin pushes to a different address/, 'one of two addresses');
  git(repo, 'config', '--unset-all', 'remote.origin.pushurl');
  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/acme/shop.git');
  git(repo, 'config', 'url.git@github.com:.pushInsteadOf', 'https://github.com/');
  assert.equal(pushTool(repo), null, 'the same GitHub repository over SSH');
  git(repo, 'remote', 'set-url', '--push', 'origin', 'git@github.com:someone/shop.git');
  assert.match(pushTool(repo), /origin pushes to a different address/, 'a fork');
  git(repo, 'config', 'branch.main.pushRemote', bare);
  assert.match(pushTool(repo), /pushes to a different address/, 'an address in place of a remote name');
});

test('hook entries gain a separate last group for the push tool, only when the app is installed', () => {
  const matchers = agent => setup.hookEntries(agent, CLI).events.PreToolUse?.map(entry => entry.matcher);
  assert.deepEqual(matchers('claude'), ['Bash', 'ExitPlanMode']);
  assert.deepEqual(matchers('codex'), ['^Bash$']);
  fs.mkdirSync(ORCA);
  assert.deepEqual(matchers('codex'), ['^Bash$'], 'Orca has no push tool');
  const before = { claude: setup.mergeHooks('claude', {}, setup.hookEntries('claude', CLI)), codex: setup.mergeHooks('codex', {}, setup.hookEntries('codex', CLI)) };
  fs.mkdirSync(T3);
  assert.deepEqual(matchers('claude'), ['Bash', 'ExitPlanMode', '^(mcp__t3-code__pull_request_create)$']);
  assert.deepEqual(matchers('codex'), ['^Bash$', '^(mcp__t3-code__pull_request_create|mcp__t3-code-direct__pull_request_create)$']);
  for (const agent of ['claude', 'codex']) {
    const merged = setup.mergeHooks(agent, before[agent], setup.hookEntries(agent, CLI));
    assert.deepEqual(merged.hooks.PreToolUse.slice(0, -1), before[agent].hooks.PreToolUse, 'entries that are already trusted keep their text and place');
    assert.deepEqual(setup.mergeHooks(agent, merged, setup.hookEntries(agent, CLI)), merged, 'idempotent');
  }
  for (const agent of ['opencode', 'agy', 'cursor']) assert.ok(!JSON.stringify(setup.hookEntries(agent, CLI)).includes('t3-code'), agent);
});

test('another app needs only a table row for its reminder, push gate, and hook entries', () => {
  const repo = makeRepo('third');
  addRemote(repo);
  APPS.push({ label: 'Third', active: env => env.THIRD === '1', installed: () => true, hasPlanMode: false, pushTools: { claude: ['mcp__third__publish'] }, pushProblem: () => null, uncoveredHomes: () => [], note: 'n' });
  try {
    assert.match(prompt('claude', repo, { THIRD: '1' }), /^debate-plan: Third has no plan mode/);
    assert.match(pushTool(repo, {}, { tool: 'mcp__third__publish' }), /Third's mcp__third__publish pushes outside the push gate.*main is not on origin/);
    assert.equal(setup.hookEntries('claude', CLI).events.PreToolUse.at(-1).matcher, '^(mcp__third__publish)$');
  } finally { APPS.pop(); }
});

test('doctor describes installed apps, hooks older than the push tool gate, and app homes that are not gated', () => {
  // Only Claude Code is on this computer: an app's own folder for another agent is reported anyway.
  const env = { ...process.env, PATH: '/usr/bin:/bin' };
  const doctor = (...args) => spawnSync(process.execPath, [CLI, 'setup', 'doctor', '--cwd', SCRATCH, ...args], { encoding: 'utf8', env }).stdout;
  assert.doesNotMatch(doctor(), /app (T3 Code|Orca)/);
  const settings = path.join(process.env.HOME, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const install = () => fs.writeFileSync(settings, JSON.stringify(setup.mergeHooks('claude', {}, setup.hookEntries('claude', CLI))));
  install();
  const profile = path.join(T3, 'userdata', 'providers', 'antigravity', 'abc', 'antigravity-acp');
  const account = path.join(ORCA, 'codex-accounts', 'work', 'home');
  for (const dir of [profile, account]) fs.mkdirSync(dir, { recursive: true });
  const all = doctor();
  assert.match(all, /✓ app T3 Code: has no plan mode for you to turn on, so your threads have no plan gate: .*Codex threads review a plan only when you ask/);
  assert.match(all, /✓ app Orca \(experimental\):/);
  assert.ok(all.includes(`! app T3 Code: Antigravity (experimental) sessions using ${profile} are not gated`), all);
  assert.ok(all.includes(`! app Orca (experimental): Codex sessions using ${account} are not gated`), all);
  assert.match(all, /! hooks claude: .*predates the gate for \^\(mcp__t3-code__pull_request_create\)\$/);
  assert.equal(fs.existsSync(path.join(profile, 'hooks.json')), false);
  install();
  const claude = doctor('--agent', 'claude');
  assert.doesNotMatch(claude, /predates the gate/);
  assert.doesNotMatch(claude, /are not gated/, 'only the selected host');
});

test('hosts are listed with the experimental ones last', () => {
  assert.deepEqual(setup.AGENTS, ['claude', 'codex', 'opencode', 'cursor', 'agy']);
  assert.deepEqual(Object.keys(setup.HOST_LABELS), setup.AGENTS);
  assert.deepEqual(setup.AGENTS.map(agent => setup.HOST_LABELS[agent].includes('experimental')), [false, false, false, true, true]);
});
