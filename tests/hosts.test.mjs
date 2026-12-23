// Host adapters, setup, dependency lookup, plan lane precedence, the router, and review backend guards. Offline and hermetic.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..', 'skills', 'cross-agent-review');
const SCRIPTS = path.join(SKILL, 'scripts');
const CLI = path.join(SCRIPTS, 'debate.mjs');
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-hosts-')));
const HOME = path.join(SCRATCH, 'debate-home');
const XDG = path.join(SCRATCH, 'xdg');
const BIN = path.join(SCRATCH, 'bin');

process.env.HOME = path.join(SCRATCH, 'user-home');
fs.mkdirSync(process.env.HOME, { recursive: true });
for (const name of ['DELEGATE_SKILLS_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'DEBATE', 'DEBATE_CHILD', ...Object.keys(process.env).filter(key => /^(T3CODE|ORCA)_/.test(key))]) delete process.env[name];
process.env.DEBATE_HOME = HOME;
process.env.XDG_CONFIG_HOME = XDG;
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_SYSTEM = '/dev/null';
fs.mkdirSync(path.join(XDG, 'cross-agent-review'), { recursive: true });
fs.copyFileSync(path.join(HERE, 'fixtures', 'lane-config.json'), path.join(XDG, 'cross-agent-review', 'config.json'));
fs.mkdirSync(BIN, { recursive: true });
for (const tool of ['git', 'sh', 'env']) {
  const r = spawnSync('which', [tool], { encoding: 'utf8' });
  if (r.status === 0) fs.symlinkSync(r.stdout.trim(), path.join(BIN, tool));
}
fs.symlinkSync(process.execPath, path.join(BIN, 'node'));
process.env.PATH = `${BIN}:/usr/bin:/bin`;

const common = await import(path.join(SCRIPTS, 'lib', 'common.mjs'));
const hooks = await import(path.join(SCRIPTS, 'hooks.mjs'));
const plan = await import(path.join(SCRIPTS, 'plan.mjs'));
const setup = await import(path.join(SCRIPTS, 'setup.mjs'));
common.ensureHome(HOME);
after(() => { fs.rmSync(SCRATCH, { recursive: true, force: true }); });

function run(args, opts = {}) {
  return spawnSync(process.execPath, [opts.cli || CLI, ...args], { encoding: 'utf8', cwd: opts.cwd || SCRATCH, input: opts.input, env: { ...process.env, ...(opts.env || {}) } });
}
function enrolledRepo(name) {
  const dir = path.join(SCRATCH, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 't@example.com'], ['config', 'user.name', 'T'], ['config', 'commit.gpgsign', 'false'], ['commit', '-q', '--allow-empty', '-m', 'init']]) {
    assert.equal(spawnSync('git', args, { cwd: dir }).status, 0);
  }
  common.changeRepositoryScope(dir, true, HOME);
  return dir;
}
/** The session begins a code review of the repository, as its agent would. */
function beginReview(cwd, seat, sessionId) {
  const r = spawnSync(process.execPath, [CLI, 'code', 'begin', '--seat', seat, '--session', sessionId, '--cwd', cwd], { env: { ...process.env, DEBATE_HOME: HOME }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
}
function binWith(names) {
  const dir = fs.mkdtempSync(path.join(SCRATCH, 'clis-'));
  for (const name of names) { fs.writeFileSync(path.join(dir, name), '#!/bin/sh\nexit 0\n'); fs.chmodSync(path.join(dir, name), 0o755); }
  return `${dir}:${BIN}:/usr/bin:/bin`;
}

test('gate denials are recorded as audit rows and summarized by stats; a failed stats write still denies', () => {
  const repo = enrolledRepo('gate-stats-repo');
  const sessionID = 'ses_gate_stats';
  const gate = (command, home = HOME) => hooks.handleHook('opencode', 'tool.execute.before', { sessionID, directory: repo, tool: 'bash', args: { command } }, { home });
  assert.equal(gate('git push origin main').output.deny, true);
  assert.equal(gate('git status').output, null);

  const rows = common.readStats(HOME).filter(r => r.sessionId === sessionID);
  assert.equal(rows.length, 1, 'only the denial is recorded, not the pass');
  const { recordType, type, kind, seat, event, decision, note } = rows[0];
  assert.deepEqual({ recordType, type, kind, seat, event, decision, note }, { recordType: 'audit', type: 'gate', kind: 'code', seat: 'opencode', event: 'PreToolUse', decision: 'deny', note: 'denied' });
  assert.deepEqual(common.computeStats(rows).gates, { total: 1, byKind: { code: 1 }, byEvent: { PreToolUse: 1 }, byNote: { denied: 1 } });

  const secretPush = 'git push --no-follow-tags --recurse-submodules=no https://user:s3cret-token@example.com/repo.git 0123456789abcdef0123456789abcdef01234567:refs/heads/main';
  assert.match(gate(secretPush).output.reason, /s3cret-token/, 'precondition: this denial echoes the remote');
  assert.doesNotMatch(fs.readFileSync(common.statsPath(HOME), 'utf8'), /s3cret-token/, 'denial text that echoes the remote is not stored');

  const brokenHome = path.join(SCRATCH, 'broken-stats-home');
  common.ensureHome(brokenHome);
  fs.mkdirSync(common.statsPath(brokenHome));
  assert.equal(gate('git push origin main', brokenHome).output.deny, true);

  const lockedHome = path.join(SCRATCH, 'locked-stats-home');
  common.ensureHome(lockedHome);
  fs.writeFileSync(path.join(lockedHome, 'stats.lock'), JSON.stringify({ pid: process.pid, token: 'held', at: Date.now() }));
  const started = Date.now();
  assert.equal(gate('git push origin main', lockedHome).output.deny, true);
  assert.ok(Date.now() - started < 3000, 'a held stats lock does not delay the denial toward the host hook timeout');

  const orderHome = path.join(SCRATCH, 'order-stats-home');
  common.ensureHome(orderHome);
  let recordedAtEmit = null;
  const emitted = hooks.handleHook('opencode', 'tool.execute.before', { sessionID, directory: repo, tool: 'bash', args: { command: 'git push origin main' } }, { home: orderHome, emit: output => { recordedAtEmit = fs.existsSync(common.statsPath(orderHome)); assert.equal(output.deny, true); } });
  assert.equal(recordedAtEmit, false, 'the decision is emitted before the gate row is written');
  assert.equal(emitted.output.deny, true);
  assert.equal(common.readStats(orderHome).filter(r => r.type === 'gate').length, 1);

  const lateHome = path.join(SCRATCH, 'late-stats-home');
  common.ensureHome(lateHome);
  const late = hooks.handleHook('opencode', 'tool.execute.before', { sessionID, directory: repo, tool: 'bash', args: { command: 'git push origin main' } }, { home: lateHome, now: Date.now() - 9_000 });
  assert.equal(late.output.deny, true);
  assert.equal(fs.existsSync(common.statsPath(lateHome)), false, 'a decision past the hook deadline is returned without recording');
});

test('cursor and opencode render a denied push in their own formats; the generated OpenCode plugin throws', async () => {
  const repo = enrolledRepo('gate-repo');
  const cursor = run(['hook', 'cursor', 'beforeShellExecution'], { input: JSON.stringify({ conversation_id: 'c0ffee00-0000-4000-8000-000000000001', command: 'git push origin main', cwd: repo, workspace_roots: [repo] }) });
  assert.equal(cursor.status, 0, cursor.stderr);
  const denied = JSON.parse(cursor.stdout);
  assert.equal(denied.permission, 'deny');
  assert.match(denied.agent_message, /debate-code: unsupported push command/);
  assert.equal(denied.user_message, denied.agent_message);

  const oc = hooks.handleHook('opencode', 'tool.execute.before', { sessionID: 'ses_1', directory: repo, tool: 'bash', args: { command: 'git push origin main' } }, { home: HOME });
  assert.equal(oc.output.deny, true);
  assert.match(oc.output.reason, /approve-push/);
  assert.equal(hooks.handleHook('opencode', 'tool.execute.before', { sessionID: 'ses_1', directory: repo, tool: 'shell', args: { command: 'git push origin main' } }, { home: HOME }).output.deny, true, 'OpenCode 2.x names the tool shell');
  assert.equal(hooks.handleHook('opencode', 'tool.execute.before', { sessionID: 'ses_1', directory: repo, tool: 'read', args: { filePath: 'x' } }, { home: HOME }).output, null);
  assert.equal(hooks.handleHook('cursor', 'beforeShellExecution', { conversation_id: 'c1', command: 'git status', cwd: repo }, { home: HOME }).output, null);

  const gate1 = await (await opencodePluginModule('plugin-v1', 1)).DebateGitGate({ directory: repo });
  await assert.rejects(gate1['tool.execute.before']({ tool: 'bash', sessionID: 'ses_1', callID: 'c' }, { args: { command: 'git push origin main' } }), /unsupported push command/);
  await gate1['tool.execute.before']({ tool: 'bash', sessionID: 'ses_1', callID: 'c' }, { args: { command: 'git status' } });

  const shell2 = await opencode2Shell('plugin-v2', repo);
  for (const tool of ['shell', 'bash']) assert.throws(() => shell2({ tool, sessionID: 'ses_1', command: 'git push origin main', cwd: repo }), /unsupported push command/);
  shell2({ tool: 'shell', sessionID: 'ses_1', command: 'git status', cwd: repo });
});

test('the OpenCode 2.x plugin gates the directory a shell command runs in, not the plugin directory', async () => {
  const optedOut = enrolledRepo('gate-opted-out');
  assert.equal(spawnSync('git', ['config', 'debate.enabled', 'false'], { cwd: optedOut }).status, 0);
  const gated = enrolledRepo('gate-target');
  const shell2 = await opencode2Shell('plugin-v2-cd', optedOut);
  shell2({ tool: 'shell', sessionID: 'ses_cd', command: 'git push origin main', cwd: optedOut });
  assert.throws(() => shell2({ tool: 'shell', sessionID: 'ses_cd', command: 'git push origin main', cwd: gated }), /unsupported push command/, 'after a cd into a gated repository');
  for (const cwd of ['.', path.relative(optedOut, gated)]) {
    for (const command of ['git push origin main', 'git commit -m candidate']) {
      assert.throws(() => shell2({ tool: 'shell', sessionID: 'ses_cd', command, cwd }), /directory this Git command would run in is unknown/, `${command} in relative cwd ${cwd}`);
    }
    shell2({ tool: 'shell', sessionID: 'ses_cd', command: 'git status', cwd });
  }
});

test('the OpenCode 2.x plugin never lets overlapping identical commands borrow or lose a session', async () => {
  const repo = enrolledRepo('gate-overlap');
  assert.equal(run(['code', 'begin', '--seat', 'opencode', '--session', 'overlap-owner', '--cwd', repo]).status, 0);
  const { tool, after, shell } = await opencode2Hooks('plugin-v2-overlap', repo);
  const call = (sessionID) => tool({ tool: 'shell', sessionID, input: { command: 'git commit -m candidate' } });
  const start = () => shell({ command: 'git commit -m candidate', cwd: repo, timeout: 0, shell: '/bin/sh', env: {} });
  call('overlap-owner'); call('overlap-owner');
  start(); start();
  call('overlap-owner'); call('overlap-foreign');
  assert.throws(start, /opencode-unattributed/, 'two sessions queued the same command');
  assert.throws(start, /overlap-foreign/);
  assert.throws(start, /opencode-unattributed/, 'nothing queued');
  call('overlap-owner');
  after({ tool: 'shell', sessionID: 'overlap-owner', input: { command: 'git commit -m candidate' }, status: 'error' });
  assert.throws(start, /opencode-unattributed/, 'a tool call that ended without starting its shell leaves nothing to inherit');
});

test('the OpenCode 2.x plugin reports the bash tool so cross-debate 0.5.6 and earlier still gate it', async () => {
  const record = path.join(SCRATCH, 'payload-v2.json'), fakeCli = path.join(SCRATCH, 'fake-hook-cli.mjs');
  fs.writeFileSync(fakeCli, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(record)}, fs.readFileSync(0, 'utf8')); process.stdout.write('{}');\n`);
  const file = path.join(SCRATCH, 'plugin', 'plugin-v2-payload.mjs');
  fs.writeFileSync(file, setup.opencodePlugin(fakeCli, 2));
  const registered = {};
  const hook = domain => async (event, fn) => { registered[`${domain}.${event}`] = fn; };
  await (await import(pathToFileURL(file).href)).default.setup({ location: { directory: SCRATCH }, tool: { hook: hook('tool') }, shell: { hook: hook('shell') } });
  registered['tool.execute.before']({ tool: 'shell', sessionID: 'ses_payload', input: { command: 'git status' } });
  registered['shell.create.before']({ command: 'git status', cwd: SCRATCH, timeout: 0, shell: '/bin/sh', env: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), { sessionID: 'ses_payload', directory: SCRATCH, cwdUnknown: false, tool: 'bash', args: { command: 'git status' } });
});

// Node 18 needs .mjs for ESM; OpenCode (Bun) loads the .js
async function opencodePluginModule(name, major) {
  const file = path.join(SCRATCH, 'plugin', `${name}.mjs`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, setup.opencodePlugin(CLI, major));
  return import(pathToFileURL(file).href);
}
/** Load the 2.x plugin against a minimal ctx without session hooks and return its tool and shell hooks. */
async function opencode2Hooks(name, directory) {
  const registered = {};
  const hook = domain => async (event, fn) => { registered[`${domain}.${event}`] = fn; };
  await (await opencodePluginModule(name, 2)).default.setup({ location: { directory }, tool: { hook: hook('tool') }, shell: { hook: hook('shell') } });
  return { tool: registered['tool.execute.before'], after: registered['tool.execute.after'], shell: registered['shell.create.before'] };
}
/** The returned call runs one shell tool call through both hooks; without tool, only the shell hook runs. */
async function opencode2Shell(name, directory) {
  const hooks2 = await opencode2Hooks(name, directory);
  return ({ tool, sessionID, command, cwd }) => {
    if (tool) hooks2.tool({ tool, sessionID, input: { command } });
    hooks2.shell({ command, cwd, timeout: 0, shell: '/bin/sh', env: {} });
  };
}

/**
 * The 2.x plugin's session hooks against fake sessions: { id: { directory, agent?, parentID? } }. `turn` sends a prompt
 * and `idle` ends the turn with an assistant message; `sent` collects the messages the plugin admitted.
 */
async function opencode2Sessions(name, sessions) {
  const registered = {}, sent = [], reads = [], messages = {};
  const hook = domain => async (event, fn) => { registered[`${domain}.${event}`] = fn; };
  await (await opencodePluginModule(name, 2)).default.setup({
    location: { directory: SCRATCH }, tool: { hook: hook('tool') }, shell: { hook: hook('shell') },
    session: {
      hook: hook('session'),
      get: async ({ sessionID }) => ({ id: sessionID, agent: sessions[sessionID].agent, parentID: sessions[sessionID].parentID, location: { directory: sessions[sessionID].directory } }),
      context: async ({ sessionID }) => { reads.push(sessionID); return messages[sessionID] ?? []; },
      synthetic: async (message) => { sent.push(message); },
    },
  });
  const prompt = (sessionID, text, extra = {}) => registered['session.prompt']({ sessionID, messageID: 'msg_1', prompt: { text }, delivery: 'queue', ...extra });
  const idle = (sessionID, text = 'done', { background = [], ...message } = {}) => {
    messages[sessionID] = [...(messages[sessionID] ?? []), { type: 'assistant', agent: sessions[sessionID]?.agent ?? 'build', content: [{ type: 'reasoning', text: 'hm' }, { type: 'text', text }], finish: 'stop', ...message }, { type: 'idle' }];
    return registered['session.experimental.idle']({ sessionID, background });
  };
  const reminder = async (sessionID) => { const system = []; await registered['session.context']({ sessionID, system }); return system.map(part => part.text).join('\n'); };
  const generation = (sessionID) => common.loadSession(HOME, 'opencode', sessionID)?.generation;
  return { prompt, idle, reminder, generation, sent, reads, registered };
}

test('the OpenCode 2.x plugin passes the prompt text on, so a reviewer another agent started is recognised', async () => {
  const oc = await opencode2Sessions('plugin-v2-reviewer', { ses_rev: { directory: enrolledRepo('oc-reviewer'), agent: 'plan' } });
  const id = `native-${'a'.repeat(32)}`, file = path.join(HOME, 'native', `${id}.json`);
  common.writeJson(file, { schema: 'debate.native-request.v1', id, runId: 'r', seat: 'claude', sessionId: 'owner', task: `Cross-Agent Review request ${id}.`, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), pid: process.pid });
  await oc.prompt('ses_rev', `Cross-Agent Review request ${id}.`);
  assert.equal(await oc.reminder('ses_rev'), '');
  fs.rmSync(file);
  await oc.prompt('ses_rev', 'plan something');
  assert.match(await oc.reminder('ses_rev'), /debate-plan: this session is in plan mode/);
});

test('the OpenCode 2.x plugin reminds at each prompt and blocks an unfinished review once per user prompt', async () => {
  const repo = enrolledRepo('oc-idle');
  const oc = await opencode2Sessions('plugin-v2-idle', { ses_idle: { directory: repo } });
  await oc.prompt('ses_idle', 'go');
  assert.match(await oc.reminder('ses_idle'), /debate-code: .*Seat: opencode\. Session ID: ses_idle\. cwd: .*oc-idle/);
  fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n');
  await oc.idle('ses_idle');
  assert.equal(oc.sent.length, 0, 'a session without a candidate goes idle');

  beginReview(repo, 'opencode', 'ses_idle');
  await oc.idle('ses_idle', 'done', { background: [{ kind: 'subagent', sessionID: 'ses_idle', childSessionID: 'ses_child' }] });
  assert.equal(oc.sent.length, 0, 'a running subagent wakes the session again');
  for (const stopped of [{ finish: 'error' }, { finish: undefined, error: { type: 'aborted', message: 'stopped' } }]) await oc.idle('ses_idle', '', stopped);
  assert.equal(oc.sent.length, 0, 'a stopped or failed turn is not restarted');

  await oc.idle('ses_idle');
  assert.equal(oc.sent.length, 1);
  assert.equal(oc.sent[0].sessionID, 'ses_idle');
  assert.match(oc.sent[0].text, /debate-code: active candidate run .* is awaiting its candidate commit/);
  // whether or not OpenCode passes the gate's message through the prompt hook, it is not a user prompt
  await oc.prompt('ses_idle', oc.sent[0].text);
  await oc.prompt('ses_idle', 'rewritten by another plugin', { metadata: oc.sent[0].metadata });
  assert.equal(oc.generation('ses_idle'), 1);
  await oc.idle('ses_idle');
  await oc.idle('ses_idle');
  assert.equal(oc.sent.length, 1, 'one block per user prompt');

  await oc.prompt('ses_idle', 'go on');
  assert.equal(oc.generation('ses_idle'), 2);
  await oc.idle('ses_idle');
  assert.equal(oc.sent.length, 2, 'the next user prompt is gated again');
  await oc.prompt('ses_idle', 'a prompt sent before the session went idle again');
  assert.equal(oc.generation('ses_idle'), 3);
  await oc.idle('ses_idle');
  assert.equal(oc.sent.length, 3);

  await oc.prompt('ses_idle', 'once more');
  const checking = oc.idle('ses_idle');
  await oc.prompt('ses_idle', 'typed while the gate was checking');
  await checking;
  assert.equal(oc.sent.length, 3, 'the newer prompt gets its own idle check');
  await oc.idle('ses_idle');
  assert.equal(oc.sent.length, 4);
});

test('the OpenCode 2.x plugin gates each session in its own repository and leaves subagents alone', async () => {
  const [changed, clean] = [enrolledRepo('oc-changed'), enrolledRepo('oc-clean')];
  const oc = await opencode2Sessions('plugin-v2-two', { ses_changed: { directory: changed }, ses_clean: { directory: clean }, ses_sub: { directory: changed, parentID: 'ses_changed' } });
  for (const id of ['ses_changed', 'ses_clean', 'ses_sub']) await oc.prompt(id, 'go');
  assert.match(await oc.reminder('ses_changed'), /cwd: .*oc-changed/);
  assert.match(await oc.reminder('ses_clean'), /cwd: .*oc-clean/);
  assert.equal(await oc.reminder('ses_sub'), '');
  fs.writeFileSync(path.join(changed, 'new.txt'), 'x\n');
  beginReview(changed, 'opencode', 'ses_changed');
  for (const id of ['ses_sub', 'ses_clean', 'ses_changed']) await oc.idle(id);
  assert.deepEqual(oc.sent.map(message => message.sessionID), ['ses_changed']);
  assert.deepEqual(oc.reads, ['ses_clean', 'ses_changed'], 'a subagent is skipped before its context is read');
});

test('the OpenCode plan agent is told to tag its plan, and an unreviewed tagged plan is sent back once', async () => {
  const repo = enrolledRepo('oc-plan');
  const oc = await opencode2Sessions('plugin-v2-plan', { ses_plan: { directory: repo, agent: 'plan' } });
  await oc.prompt('ses_plan', 'plan it');
  assert.match(await oc.reminder('ses_plan'), /debate-plan: .*<proposed_plan> tags/);
  await oc.idle('ses_plan', '# Plan without the tag');
  assert.equal(oc.sent.length, 0, 'an untagged plan passes: a documented limit');
  await oc.idle('ses_plan', '<proposed_plan>\n# Plan\n</proposed_plan>');
  assert.match(oc.sent[0].text, /debate-plan: the proposed plan carries no debate-plan review block/);
  await oc.idle('ses_plan', '<proposed_plan>\n# Plan\n</proposed_plan>');
  assert.equal(oc.sent.length, 1);
});

test('the OpenCode 2.x Git gate survives when session hooks are missing, refuse to register, or fail', async () => {
  const repo = enrolledRepo('oc-no-hooks');
  const push = (registered) => {
    registered['tool.execute.before']({ tool: 'shell', sessionID: 'ses_1', input: { command: 'git push origin main' } });
    return () => registered['shell.create.before']({ command: 'git push origin main', cwd: repo, timeout: 0, shell: '/bin/sh', env: {} });
  };
  for (const session of [undefined, { hook: async (name) => { throw new Error(`unknown hook ${name}`); } }]) {
    const registered = {};
    const hook = domain => async (event, fn) => { registered[`${domain}.${event}`] = fn; };
    await (await opencodePluginModule('plugin-v2-old', 2)).default.setup({ location: { directory: repo }, tool: { hook: hook('tool') }, shell: { hook: hook('shell') }, session });
    assert.throws(push(registered), /unsupported push command/);
  }
  const oc = await opencode2Sessions('plugin-v2-failing', {}); // session.get throws for an unknown session
  await oc.prompt('ses_1', 'go');
  await oc.idle('ses_1');
  assert.equal(oc.sent.length, 0);
  assert.throws(push(oc.registered), /unsupported push command/);
});

test('the OpenCode plugin shape follows the installed major version and defaults to 2.x when unknown', () => {
  assert.equal(setup.opencodePluginMajor(setup.opencodePlugin(CLI, 1)), 1);
  for (const major of [2, 3, null]) assert.equal(setup.opencodePluginMajor(setup.opencodePlugin(CLI, major)), 2, String(major));
});

/** An Antigravity conversation: a growing transcript plus the payload each hook event sends. */
function agySession(id, repo) {
  const transcriptPath = path.join(SCRATCH, `${id}.jsonl`);
  let index = 0;
  const step = (source, type, content) => fs.appendFileSync(transcriptPath, `${JSON.stringify({ step_index: index++, source, type, status: 'DONE', created_at: '2026-12-21T19:48:04Z', content })}\n`);
  let lastUserInput = '';
  const hook = (hookEventName, extra = {}) => hooks.handleHook('agy', hookEventName, { hookEventName, conversationId: id, rootConversationId: id, cwd: repo, workspacePaths: [repo], transcriptPath, lastUserInput, ...extra }, { home: HOME, env: {} });
  return {
    step, hook, transcriptPath,
    user: (text) => { lastUserInput = text; step('USER_EXPLICIT', 'USER_INPUT', `<USER_REQUEST>\n${text}\n</USER_REQUEST>`); },
    answer: (text) => step('MODEL', 'PLANNER_RESPONSE', text),
    stop: (extra = {}) => hook('Stop', { fullyIdle: true, continuationActive: false, terminationReason: 'NO_TOOL_CALL', error: '', ...extra }),
    generation: () => common.loadSession(HOME, 'agy', id)?.generation ?? 0,
  };
}

test('Antigravity reminds once per user prompt, even an identical one, and not when a subagent wakes the session', () => {
  const agy = agySession('agy-prompts', enrolledRepo('agy-prompts'));
  agy.user('go');
  const first = agy.hook('PreInvocation', { invocationNum: 0 });
  assert.match(first.output.injectSteps[0].systemMessage.systemMessage, /^debate-code: .*Seat: agy\. Session ID: agy-prompts\./);
  agy.answer('');
  assert.equal(agy.hook('PreInvocation', { invocationNum: 1 }).output, null, 'a later model call of the same turn');
  agy.answer('Waiting for the subagent.');
  agy.step('SYSTEM', 'SYSTEM_MESSAGE', 'The subagent finished.');
  assert.equal(agy.hook('PreInvocation', { invocationNum: 0 }).output, null, 'a subagent woke the session');
  assert.equal(agy.generation(), 1);
  agy.user('go');
  assert.ok(agy.hook('PreInvocation', { invocationNum: 0 }).output);
  assert.equal(agy.generation(), 2);
  assert.match(agy.hook('PreInvocation', { transcriptPath: '/nonexistent' }).note, /no new user prompt/);
  agy.user('/plan add a flag');
  const reminder = agy.hook('PreInvocation', { invocationNum: 0 }).output.injectSteps[0].systemMessage.systemMessage;
  assert.match(reminder, /^debate-plan: .*inside <proposed_plan> tags/);
});

test('Antigravity passes changes without a candidate and blocks an unfinished review once per turn', () => {
  const repo = enrolledRepo('agy-stop');
  const agy = agySession('agy-stop', repo);
  agy.user('fix it');
  assert.equal(agy.hook('SessionStart').note, 'session recorded');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n');
  assert.equal(agy.stop().output, null);
  beginReview(repo, 'agy', 'agy-stop');
  const blocked = agy.stop();
  assert.equal(blocked.output.decision, 'continue');
  assert.match(blocked.output.reason, /^debate-code: active candidate run .* is awaiting its candidate commit/);
  assert.equal(agy.stop({ continuationActive: true }).output, null);
  assert.equal(agy.stop({ fullyIdle: false }).output.decision, 'continue', 'a dev server left running does not hold the gate back');
  for (const unsettled of [{ terminationReason: 'USER_CANCELED' }, { terminationReason: 'ERROR' }, { error: 'model overloaded' }]) assert.match(agy.stop(unsettled).note, /cancelled, or still has a subagent running/, JSON.stringify(unsettled));
  agy.step('MODEL', 'GENERIC', 'Created At: x\nCreated the following subagent:\n{\n  "conversationId": "d33be5ef-2953"\n}\nThe subagent will send you a message when it has completed its task.');
  agy.answer('delegated');
  assert.match(agy.stop({ fullyIdle: false }).note, /still has a subagent running/);
  agy.step('SYSTEM', 'SYSTEM_MESSAGE', '<SYSTEM_MESSAGE>\n[Message] timestamp=x sender=agy-stop/task-2 priority=HIGH content=Task finished\n</SYSTEM_MESSAGE>');
  assert.match(agy.stop({ fullyIdle: false }).note, /still has a subagent running/, 'only a command has finished');
  agy.step('SYSTEM', 'SYSTEM_MESSAGE', '<SYSTEM_MESSAGE>\n[Message] timestamp=x sender=d33be5ef-2953 priority=HIGH content=Done\n</SYSTEM_MESSAGE>');
  assert.equal(agy.stop({ fullyIdle: false }).output.decision, 'continue', 'the subagent has reported back and a dev server is still running');
  assert.equal(agy.stop({ rootConversationId: 'agy-parent' }).note, 'subagent');
  for (const rootConversationId of [undefined, '']) assert.equal(agy.stop({ rootConversationId }).output.decision, 'continue', 'older versions name no root conversation');
});

test('Antigravity gates the tagged plan of the current turn only', () => {
  const agy = agySession('agy-plan', enrolledRepo('agy-plan'));
  agy.user('/plan add a flag');
  agy.answer('<proposed_plan>\n# Plan\n</proposed_plan>');
  const blocked = agy.stop();
  assert.equal(blocked.output.decision, 'continue');
  assert.match(blocked.output.reason, /^debate-plan: the proposed plan carries no debate-plan review block/);
  assert.match(agy.stop({ continuationActive: true }).note, /already blocked once/);
  agy.answer('Which flag name do you want?');
  assert.match(agy.stop().note, /no proposed_plan/, 'an untagged answer');
  agy.answer('<proposed_plan>\n# Plan\n</proposed_plan>');
  agy.user('/plan never mind, what does the flag do?');
  assert.match(agy.stop().note, /no proposed_plan/, 'the tagged plan belongs to an earlier prompt');
  assert.match(agy.stop({ transcriptPath: '/nonexistent' }).note, /no proposed_plan/);
});

test('Antigravity hooks merge as one named entry beside the user\'s own', () => {
  const entries = setup.hookEntries('agy', CLI);
  assert.equal(entries.file, path.join(process.env.HOME, '.gemini', 'config', 'hooks.json'));
  const mine = { lint: { Stop: [{ type: 'command', command: 'lint' }] } };
  const merged = setup.mergeHooks('agy', mine, entries);
  assert.deepEqual(merged.lint, mine.lint);
  assert.deepEqual(Object.keys(merged), ['lint', 'cross-agent-review']);
  assert.deepEqual(Object.keys(merged['cross-agent-review']), ['SessionStart', 'PreInvocation', 'PreToolUse', 'Stop']);
  assert.equal(merged['cross-agent-review'].PreToolUse[0].matcher, 'run_command');
  assert.match(merged['cross-agent-review'].Stop[0].command, /hook agy Stop$/);
  assert.deepEqual(setup.mergeHooks('agy', merged, entries), merged, 'idempotent');
});

test('unmapped events pass through for every host, and an unknown agent is a usage error', () => {
  for (const [agent, event] of [['cursor', 'stop'], ['opencode', 'session.compacted'], ['claude', 'Notification'], ['codex', 'PostToolUse'], ['agy', 'PostInvocation']]) {
    const r = hooks.handleHook(agent, event, { session_id: 's1' }, { home: HOME });
    assert.equal(r.output, null);
    assert.match(r.note, /unmapped event/);
  }
  assert.throws(() => hooks.handleHook('vim', 'Stop', {}, { home: HOME }), /agent must be one of/);
  const cli = run(['hook', 'vim', 'Stop'], { input: '{}' });
  assert.equal(cli.status, 0, 'hook failures never block the host');
  assert.equal(cli.stdout, '');
});

test('mergeHooks is idempotent, keeps unrelated hooks, and replaces earlier debate entries for that agent only', () => {
  const cli = '/opt/skills/cross-agent-review/scripts/debate.mjs';
  const existing = {
    permissions: { allow: ['Bash(ls:*)'] },
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'node other.js' }] }, { hooks: [{ type: 'command', command: 'node "/old/debate/scripts/debate.mjs" hook claude Stop' }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node "/old/debate/scripts/debate.mjs" hook codex PreToolUse' }] }],
    },
  };
  const entries = setup.hookEntries('claude', cli);
  const once = setup.mergeHooks('claude', existing, entries);
  assert.deepEqual(setup.mergeHooks('claude', once, entries), once);
  const commands = Object.values(once.hooks).flat().flatMap(g => g.hooks.map(h => h.command));
  assert.ok(commands.includes('node other.js'));
  assert.ok(!commands.some(c => c.includes('/old/') && c.includes('hook claude')));
  assert.ok(commands.some(c => c.includes('/old/') && c.includes('hook codex')), 'another agent’s entries are untouched');
  assert.deepEqual(once.hooks.PreToolUse.slice(1).map(g => g.matcher), ['Bash', 'ExitPlanMode']);
  assert.ok(once.permissions.allow.includes('Bash(ls:*)'));
  assert.ok(once.permissions.allow.includes(`Bash(node ${JSON.stringify(cli)}:*)`));
  const cursor = setup.mergeHooks('cursor', { version: 1, hooks: { beforeShellExecution: [{ command: './audit.sh' }] } }, setup.hookEntries('cursor', cli));
  assert.deepEqual(setup.mergeHooks('cursor', cursor, setup.hookEntries('cursor', cli)), cursor);
  assert.equal(cursor.hooks.beforeShellExecution.length, 2);
});

test('native reviewers run with zero external delegate-skills dependency and doctor reports configured lanes', () => {
  assert.equal(fs.existsSync(path.join(SKILL, 'vendor')), false, 'vendor/delegate-skills must be removed');
  const doctor = run(['setup', 'doctor', '--cwd', SCRATCH]);
  assert.match(doctor.stdout, /lane review-main: codex/);
});

test('plan-main-<seat> wins by presence and then resolves strictly; a broken seat lane is never masked by plan-main', () => {
  const fleetFile = path.join(XDG, 'cross-agent-review', 'config.json');
  const original = fs.readFileSync(fleetFile, 'utf8');
  try {
    assert.deepEqual(plan.planLanes('claude', SCRATCH), ['plan-main-claude', 'plan-debate']);
    assert.deepEqual(plan.planLanes('cursor', SCRATCH), ['plan-main', 'plan-debate']);
    const fleet = JSON.parse(original);
    fleet.lanes['plan-main'] = { cli: 'codex' };
    fleet.lanes['plan-main-codex'] = { cli: 'claude', fallbacks: ['missing-seat-fallback'] };
    fleet.lanes['plan-debate'] = { cli: 'codex' };
    fs.writeFileSync(fleetFile, JSON.stringify(fleet));
    assert.equal(plan.planPreflight('cursor', SCRATCH).ok, true, 'healthy plan-main still works for other seats');
    const broken = plan.planPreflight('codex', SCRATCH);
    assert.equal(broken.ok, false);
    assert.match(broken.reason, /primary reviewer preflight: reviewer lane missing-seat-fallback is not configured/);
  } finally {
    fs.writeFileSync(fleetFile, original);
  }
});

test('setup reviewers proposes defaults, pairs two CLIs, and refuses an opencode lane without a model', () => {
  const xdg = path.join(SCRATCH, 'fresh-xdg');
  const r = run(['setup', 'reviewers'], { env: { XDG_CONFIG_HOME: xdg, PATH: binWith(['claude', 'opencode']) } });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /--opencode-model/);
  assert.equal(fs.existsSync(path.join(xdg, 'cross-agent-review', 'config.json')), false);
  const ok = run(['setup', 'reviewers'], { env: { XDG_CONFIG_HOME: xdg, PATH: binWith(['claude', 'codex']) } });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /dry run/);
  assert.equal(fs.existsSync(path.join(xdg, 'cross-agent-review', 'config.json')), false);
});

test('setup hooks prints entries through the invoked symlink path, and --write refuses without a terminal', () => {
  const catalog = path.join(SCRATCH, 'catalog');
  fs.mkdirSync(catalog, { recursive: true });
  fs.symlinkSync(SKILL, path.join(catalog, 'cross-agent-review'));
  const linked = path.join(catalog, 'cross-agent-review', 'scripts', 'debate.mjs');
  const claudeDir = path.join(SCRATCH, 'claude-config');
  const r = run(['setup', 'hooks', '--agent', 'claude'], { cli: linked, env: { CLAUDE_CONFIG_DIR: claudeDir } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`Bash(node ${JSON.stringify(linked)}:*)`));
  assert.ok(r.stdout.includes(`Bash(node ${JSON.stringify(fs.realpathSync(CLI))}:*)`));
  assert.ok(r.stdout.includes(`node ${JSON.stringify(linked).replace(/"/g, '\\"')} hook claude Stop`));
  for (const agent of ['codex', 'cursor', 'opencode', 'agy']) {
    const printed = run(['setup', 'hooks', '--agent', agent], { cli: linked, env: { CODEX_HOME: path.join(SCRATCH, 'codex-home') } });
    assert.equal(printed.status, 0, printed.stderr);
    assert.ok(printed.stdout.includes('hook'), agent);
  }
  assert.match(run(['setup', 'hooks', '--agent', 'codex'], { env: { CODEX_HOME: path.join(SCRATCH, 'codex-home') } }).stdout, /\[sandbox_workspace_write\]\nwritable_roots/);
  const write = run(['setup', 'hooks', '--agent', 'claude', '--write'], { cli: linked, env: { CLAUDE_CONFIG_DIR: claudeDir } });
  assert.equal(write.status, 2);
  assert.match(write.stdout, /interactive terminal/);
  assert.equal(fs.existsSync(path.join(claudeDir, 'settings.json')), false);
});

test('the router keeps the review backend’s exit contract: thrown failures exit 1 with the debate-review: prefix, usage exits 2', () => {
  const copy = path.join(SCRATCH, 'rejecting', 'debate');
  fs.cpSync(SKILL, copy, { recursive: true });
  fs.writeFileSync(path.join(copy, 'scripts', 'review.mjs'), "export async function main() { throw new Error('backend exploded'); }\n");
  const failed = run(['review', '--local'], { cli: path.join(copy, 'scripts', 'debate.mjs') });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^debate-review: backend exploded$/m);
  const misuse = run(['review', '--local', '--dry-run']);
  assert.equal(misuse.status, 2);
  assert.match(misuse.stderr, /^debate-review: --local and --dry-run do not combine/m);
  assert.equal(run(['nope']).status, 2);
});

test('the router forwards plan scope and code scope to the shared scope command', () => {
  const repo = enrolledRepo('scope-forward');
  for (const cmd of ['plan', 'code']) {
    const r = run([cmd, 'scope', 'status', '--cwd', repo]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(JSON.parse(r.stdout).effective, true);
  }
});

test('review refuses to send a diff with a secret to any reviewer', () => {
  const repo = enrolledRepo('review-secret');
  fs.writeFileSync(path.join(repo, 'settings.py'), `${'api_' + 'key = '}"abc123"\n`);
  const r = run(['review', '--local', '--repo-dir', repo, '--base', 'HEAD']);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^debate-review: 1 potential secret\(s\) in the diff; no reviewer ran: settings\.py/m);
});

test('dispatch discards output from a reviewer that triggers a read-only violation', async () => {
  const repo = enrolledRepo('dispatch-ro-violation');
  const binDir = fs.mkdtempSync(path.join(SCRATCH, 'violating-bin-'));
  fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
fs.writeFileSync(process.cwd() + '/mutated.txt', 'oops\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-v', result: '{"summary":"x","findings":[]}' }));
`, { mode: 0o755 });
  const { dispatch } = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'index.mjs'));
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:/usr/bin:/bin`;
  try {
    const outDir = fs.mkdtempSync(path.join(SCRATCH, 'dispatch-'));
    await assert.rejects(() => dispatch({ role: 'main', who: { implementer: 'claude' }, brief: 'b', cwd: repo, outDir, timeout: '1m' }), /read-only violation; its output is discarded/);
  } finally { process.env.PATH = savedPath; }
});

test('diff paths decode Git quoting and the tab Git appends to names with spaces', async () => {
  const { diffPath, diffLineMap } = await import(path.join(SCRIPTS, 'lib', 'diff.mjs'));
  assert.equal(diffPath('"b/caf\\303\\251.py"'), 'café.py');
  assert.equal(diffPath('b/a b.txt\t'), 'a b.txt');
  assert.equal(diffPath('"b/tab\\there\\"q\\\\"'), 'tab\there"q\\');
  assert.equal(diffPath('/dev/null'), '/dev/null');
  assert.equal(diffPath('"b/q\\"\u{1F600}.py"'), 'q"\u{1F600}.py', 'a literal non-BMP character in a quoted header survives');
  const map = diffLineMap('diff --git a/x b/x\n--- /dev/null\n+++ "b/caf\\303\\251.py"\n@@ -0,0 +1 @@\n+x\n');
  assert.deepEqual([...map.get('café.py')], [1]);
  assert.equal(common.scanDiffForSecrets(`+++ "b/caf\\303\\251.py"\n+${'api_' + 'key = '}"v"\n`)[0].file, 'café.py');
});

test('a stale lock from a dead owner is reclaimed, and the reclaimer releases only its own lock', () => {
  const lock = path.join(SCRATCH, 'locks', 'x.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, token: 'dead', at: Date.now() }));
  assert.equal(common.withLock(lock, () => JSON.parse(fs.readFileSync(lock, 'utf8')).token !== 'dead'), true);
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(path.dirname(lock)), []);
});

function commitAllIn(repo, message) {
  for (const args of [['add', '-A'], ['commit', '-q', '-m', message]]) assert.equal(spawnSync('git', args, { cwd: repo }).status, 0);
}

test('review strips checkout agent configuration before a reviewer starts and hands it the diff as files', () => {
  const repo = enrolledRepo('review-agent-config');
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), '{"hooks":{}}\n');
  fs.writeFileSync(path.join(repo, '.mcp.json'), '{}\n');
  fs.mkdirSync(path.join(repo, '.agents'));
  fs.writeFileSync(path.join(repo, '.agents', 'hooks.json'), '{}\n');
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 1;\n');
  commitAllIn(repo, 'feat: app');
  const binDir = fs.mkdtempSync(path.join(SCRATCH, 'recording-bin-'));
  const record = path.join(SCRATCH, 'relay-saw.json');
  fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const cwd = process.cwd();
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ claude: fs.existsSync(cwd + '/.claude'), mcp: fs.existsSync(cwd + '/.mcp.json'), agents: fs.existsSync(cwd + '/.agents'), app: fs.existsSync(cwd + '/app.js'), diff: fs.readFileSync(cwd + '/.debate-review/diff.patch', 'utf8') }));
process.exit(1);
`, { mode: 0o755 });
  const r = run(['review', '--local', '--repo-dir', repo, '--base', 'HEAD~1', '--main', 'claude', '--debate', 'claude'], { env: { PATH: `${binDir}:/usr/bin:/bin` } });
  assert.equal(r.status, 1, r.stderr);
  const saw = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.deepEqual({ claude: saw.claude, mcp: saw.mcp, agents: saw.agents, app: saw.app }, { claude: false, mcp: false, agents: false, app: true });
  assert.match(saw.diff, /^\+\+\+ b\/\.claude\/settings\.json$/m);
  assert.equal(fs.existsSync(path.join(repo, '.claude', 'settings.json')), true, 'the user checkout is untouched');
});

test('no program inside the reviewed repository runs because PATH has a relative or empty entry', () => {
  const repo = enrolledRepo('review-planted'), record = path.join(SCRATCH, 'planted-ran');
  for (const dir of ['.', 'bin']) for (const name of ['git', 'claude', 'codex', 'opencode', 'agy']) {
    const file = path.join(repo, dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\necho ${dir}/${name} >> '${record}'\nexit 1\n`, { mode: 0o755 });
  }
  commitAllIn(repo, 'feat: tools');
  const mixed = 'bin:/usr/bin:/bin';
  for (const [PATH, cli] of [[mixed, 'claude'], [mixed, 'codex'], [mixed, 'opencode'], [mixed, 'agy'], [':/usr/bin:/bin', 'codex'], ['/usr/bin:/bin:.', 'codex'], ['bin', 'codex'], ['', 'codex']]) {
    const r = run(['review', '--local', '--repo-dir', repo, '--base', 'HEAD~1', '--main', cli, '--debate', cli], { cwd: repo, env: { PATH } });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(fs.existsSync(record), false, `PATH="${PATH}" with ${cli} ran ${fs.existsSync(record) && fs.readFileSync(record, 'utf8')}`);
    assert.match(r.stderr, new RegExp(cli), 'the review got as far as starting the reviewer');
  }
});

test('review refuses to run while a Git variable points every command at one repository', () => {
  const repo = enrolledRepo('review-git-dir');
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const z = 3;\n');
  const state = () => ['symbolic-ref HEAD', 'status --porcelain', 'worktree list'].map(args => spawnSync('git', args.split(' '), { cwd: repo, encoding: 'utf8' }).stdout);
  const before = state();
  for (const [name, value] of [['GIT_DIR', path.join(repo, '.git')], ['GIT_WORK_TREE', repo], ['GIT_INDEX_FILE', path.join(repo, '.git', 'index')]]) {
    for (const target of [['--local', '--repo-dir', repo, '--base', 'HEAD'], ['https://github.com/owner/name/pull/1', '--dry-run']]) {
      const r = run(['review', ...target], { cwd: repo, env: { [name]: value } });
      assert.equal(r.status, 1, r.stderr);
      assert.deepEqual(state(), before, `${name} let the review change the user's repository`);
      assert.match(r.stderr, new RegExp(`unset ${name}`));
    }
  }
});

test('review refuses a checkout-provided .debate-review entry instead of writing through it', () => {
  const repo = enrolledRepo('review-symlink');
  const outside = path.join(SCRATCH, 'outside-target');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(repo, '.debate-review'));
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const y = 2;\n');
  commitAllIn(repo, 'feat: symlink');
  const r = run(['review', '--local', '--repo-dir', repo, '--base', 'HEAD~1', '--main', 'claude', '--debate', 'claude']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /contains \.debate-review; refusing/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('hunk counts keep added lines that look like file headers inside the hunk, for anchors and the secret scan', async () => {
  const { diffLineMap } = await import(path.join(SCRIPTS, 'lib', 'diff.mjs'));
  const diff = 'diff --git a/c.c b/c.c\n--- a/c.c\n+++ b/c.c\n@@ -1,2 +1,3 @@\n int a;\n+++ counter;\n--- ' + 'api_' + 'key = "old"\n+b;\n';
  assert.deepEqual([...diffLineMap(diff).keys()], ['c.c']);
  assert.deepEqual([...diffLineMap(diff).get('c.c')], [1, 2, 3]);
  const hits = common.scanDiffForSecrets(diff);
  assert.deepEqual(hits.map(h => [h.file, h.diffLine]), [['c.c', 7]]);
});

test('stale-lock reclaim removes only the inspected lock and yields to a reclaimer in progress', () => {
  const dir = path.join(SCRATCH, 'reclaim');
  fs.mkdirSync(dir);
  const lock = path.join(dir, 'y.lock');
  fs.writeFileSync(lock, 'successor');
  common.reclaimStaleLock(lock, 'stale');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'successor');
  fs.writeFileSync(`${lock}.reclaim`, '');
  common.reclaimStaleLock(lock, 'successor');
  assert.equal(fs.existsSync(lock), true, 'a fresh reclaim file means another reclaimer is working');
  fs.rmSync(`${lock}.reclaim`);
  common.reclaimStaleLock(lock, 'successor');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('dispatch never accepts a result.json left by an earlier run on the same head', async () => {
  const outDir = fs.mkdtempSync(path.join(SCRATCH, 'rerun-'));
  fs.mkdirSync(path.join(outDir, 'main'));
  fs.writeFileSync(path.join(outDir, 'main', 'result.json'), JSON.stringify({ status: 'completed', finalMessage: 'stale findings' }));
  const { dispatch } = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'index.mjs'));
  await assert.rejects(() => dispatch({ role: 'main', who: { implementer: 'codex' }, brief: 'b', cwd: SCRATCH, outDir, timeout: 'x' }), /--timeout "x" is invalid/);
  assert.equal(fs.existsSync(path.join(outDir, 'main', 'result.json')), false, 'stale result.json must be cleared before dispatch');
});

test('an explicit opencode reviewer is refused up front because only a lane supplies its model', async () => {
  const { resolveRole } = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'index.mjs'));
  assert.throws(() => resolveRole('main', { explicit: 'opencode', lane: 'review-main', cwd: SCRATCH }), /pass --main-lane <lane> instead of --main opencode/);
  assert.deepEqual(resolveRole('debate', { explicit: 'claude', lane: 'review-debate', cwd: SCRATCH }), { implementer: 'claude', lane: null, dials: {} });
});

test('setup hooks refuses an install path the shell would expand inside double quotes', () => {
  for (const bad of ['/tmp/a$b/debate.mjs', '/tmp/a`b`/debate.mjs', '/tmp/a"b/debate.mjs', '/tmp/a\\b/debate.mjs']) {
    assert.throws(() => setup.hookEntries('claude', bad), /rename or move the skill directory/, bad);
  }
  assert.equal(setup.hookEntries('claude', '/tmp/plain dir/debate.mjs').events.Stop[0].command, 'node "/tmp/plain dir/debate.mjs" hook claude Stop');
});

test('reviewer JSON survives a ``` fence inside a JSON string, and the last parseable block wins', async () => {
  const { extractJson } = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'index.mjs'));
  const doc = { schema: 's', findings: [{ evidence: 'a plan ending with an unmatched ``` or ~~~ fence' }] };
  const message = `notes\n\`\`\`json\n{"old": true}\n\`\`\`\nfinal:\n\`\`\`json\n${JSON.stringify(doc, null, 2)}\n\`\`\`\n`;
  assert.deepEqual(extractJson(message), doc);
  assert.deepEqual(common.extractJson(message), doc);
  assert.throws(() => extractJson('```json\n{"broken": \n```'), /no parseable JSON block/);
  assert.deepEqual(extractJson('prefix {"bare": 1} suffix'), { bare: 1 });
  // Gemini escapes Markdown characters, which JSON does not allow. Its text is kept as written.
  const escaped = String.raw`{"claim": "call \`run\` on C:\\dir, \"now\"\n\u00e9 \$1 \New \u12"}`;
  const kept = 'call \\`run\\` on C:\\dir, "now"\n\u00e9 \\$1 \\New \\u12';
  assert.throws(() => JSON.parse(escaped));
  for (const text of [`\`\`\`json\n{"old": true}\n\`\`\`\n\`\`\`json\n${escaped}\n\`\`\``, `\`\`\`json\n${escaped}`, escaped]) assert.deepEqual(extractJson(text), { claim: kept });
});

test('a lane resolves in the orchestrator and reaches the native reviewer as explicit dials, never as --lane, with project instructions off', async () => {
  const { resolveRole, dispatch } = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'index.mjs'));
  const who = resolveRole('main', { lane: 'review-main', cwd: SCRATCH });
  assert.deepEqual(who, { implementer: 'codex', lane: 'review-main', dials: { model: 'model-a', effort: 'medium' } });
  const binDir = fs.mkdtempSync(path.join(SCRATCH, 'argv-bin-'));
  const record = path.join(SCRATCH, 'relay-argv.json');
  fs.writeFileSync(path.join(binDir, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(a));
fs.writeFileSync(${JSON.stringify(record + '.env')}, JSON.stringify({ claude: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, opencode: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, advisorDisabled: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL }));
fs.writeFileSync(a[a.indexOf('-o') + 1], '{}');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-1' }));
`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:/usr/bin:/bin`;
  try {
    await dispatch({ role: 'main', who, brief: 'b', cwd: SCRATCH, outDir: fs.mkdtempSync(path.join(SCRATCH, 'argv-')), timeout: '1m' });
  } finally { process.env.PATH = savedPath; }
  const argv = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(argv.includes('--lane'), false);
  assert.equal(argv.includes('project_doc_max_bytes=0'), true);
  assert.deepEqual(argv.slice(argv.indexOf('-m'), argv.indexOf('-m') + 2), ['-m', 'model-a']);
  assert.equal(argv.includes('model_reasoning_effort=medium'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(record + '.env', 'utf8')), { claude: '1', opencode: '1', advisorDisabled: '1' });
});

test('a plan with an unclosed code fence is refused instead of hiding its review block inside the fence', () => {
  assert.match(common.splitPlan('# Plan\n\n1. step\n\n```sh\nmake test\n').error, /unclosed code fence opened at line 5/);
  assert.equal(common.splitPlan('# Plan\n\n```sh\nmake test\n```\n').error, null);
  assert.equal(common.splitPlan('# Plan\n\n~~~\ncode\n~~~\n').error, null);
});

test('project-local .delegate or .cross-agent-review config files are ignored; only global config applies', async () => {
  const { resolveRole } = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'index.mjs'));
  const repo = enrolledRepo('project-lane');
  for (const dir of ['.delegate', '.cross-agent-review']) {
    const file = path.join(repo, dir, 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 'cross-agent-review.config.v1', lead: { cli: 'claude', model: 'repo-picked' } }));
  }
  assert.deepEqual(resolveRole('main', { lane: 'review-main', cwd: repo }), { implementer: 'codex', lane: 'review-main', dials: { model: 'model-a', effort: 'medium' } });
});

test('plan briefs substitute in one pass, so placeholders inside the plan stay literal', () => {
  const run = plan.newPlanRun({ seat: 'claude', sessionId: 's-brief', cwd: SCRATCH, origin: 'stdin' });
  const brief = plan.buildBrief(run, 1, 'Keep {{NEXT_FINDING_ID}} and {{HISTORY}} literal.', { implementer: 'codex' });
  assert.ok(brief.includes('Keep {{NEXT_FINDING_ID}} and {{HISTORY}} literal.'));
  assert.equal(/{{(ROUND|PLAN|TOOLING|REVIEWER_ROLE)}}/.test(brief), false);
});

test('doctor finds hooks that setup merged into a JSON settings file', () => {
  const claudeDir = path.join(SCRATCH, 'doctor-claude');
  fs.mkdirSync(claudeDir);
  const entries = setup.hookEntries('claude', CLI);
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify(setup.mergeHooks('claude', {}, entries), null, 2));
  const doctor = run(['setup', 'doctor', '--cwd', SCRATCH], { env: { CLAUDE_CONFIG_DIR: claudeDir } });
  assert.match(doctor.stdout, /✓ hooks claude: /);
});

test('push forms the shell rewrites stay gated: continuations, expanding heredocs, backquotes, reserved words, non-literal words', () => {
  const repo = enrolledRepo('gate-shell-forms');
  const decide = (command) => common.gitGateDecision({ command, cwd: repo, home: HOME }).decision;
  for (const command of [
    'git \\\npush origin main',
    'git "pu\\\nsh" origin main',
    'cat <<EOF\n$(git push origin main)\nEOF',
    'cat <<-EOF\n\t`git push origin main`\n\tEOF',
    'echo `git push origin main`',
    'echo "`git push origin main`"',
    '$(echo git) push origin main',
    '{ git push origin main; }',
    'if true; then git push origin main; fi',
    'while true; do git push origin main; done',
    '! git push origin main',
    'p=push; git $p origin main',
    "git $'push' origin main",
    'g=git; $g push origin main',
    'sudo $g push origin main',
  ]) assert.equal(decide(command), 'deny', JSON.stringify(command));
  for (const command of [
    "cat <<'EOF'\n$(git push origin main)\nEOF",
    'cat <<\\EOF\n`git push origin main`\nEOF',
    'cat <<EOF\ndocs: git push origin main\nEOF',
    'git \\\nstatus',
    'echo "$(git status)"',
    '{ git status; }',
  ]) assert.equal(decide(command), 'pass', JSON.stringify(command));
});

test('setup flags a plan pairing whose secondary repeats the primary reviewer', () => {
  const ok = run(['setup', 'lanes'], { env: { XDG_CONFIG_HOME: path.join(SCRATCH, 'pairing-xdg'), PATH: binWith(['claude', 'codex']) } });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /seat codex: plan reviewers codex and claude\n/, 'the default proposal gives every seat two models');
  assert.match(setup.seatPairs({ 'plan-main': { implementer: 'claude' }, 'plan-debate': { implementer: 'claude' } }, ['codex'])[0],
    /seat codex: plan reviewers claude and claude \(secondary repeats the primary reviewer/);
});

test('a debate reviewer that supplies new_findings as anything but an array is rejected, not read as clean', async () => {
  const { validateDebate } = await import(path.join(SCRIPTS, 'lib', 'validate.mjs'));
  const doc = (extra) => ({ schema: 'debate-review.debate.v1', verdicts: [], ...extra });
  assert.deepEqual(validateDebate(doc({}), { findings: [] }).new_findings, []);
  for (const bad of [{ id: 'D1' }, 'D1', null]) assert.throws(() => validateDebate(doc({ new_findings: bad }), { findings: [] }), /new_findings must be an array/);
  const incomplete = doc({ verdicts: [{ id: 'F1', verdict: 'confirm' }] });
  assert.throws(() => validateDebate(incomplete, { findings: [{ id: 'F1' }, { id: 'F2' }] }), /F2 has no debate verdict/);
  assert.equal(incomplete.verdicts.length, 1, 'the validator must not invent agreement');
});

test('plan pairing compares models, so two lanes on one CLI with different models are not flagged', () => {
  const lanes = { 'plan-main-codex': { implementer: 'claude', model: 'model-a' }, 'plan-debate': { implementer: 'claude', model: 'model-b' } };
  assert.equal(setup.seatPairs(lanes, ['codex'])[0], 'seat codex: plan reviewers claude and claude');
  assert.match(setup.seatPairs({ ...lanes, 'plan-debate': { implementer: 'claude', model: 'model-a' } }, ['codex'])[0], /repeats the primary reviewer/);
});

// ---------- setup wizard ----------

test('setup wizard writes native config.json on confirm and writes nothing on cancel', async () => {
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const scratch = fs.mkdtempSync(path.join(SCRATCH, 'setup-'));
  const xdg = path.join(scratch, 'xdg');
  const file = path.join(xdg, 'cross-agent-review', 'config.json');
  process.env.HOME = path.join(scratch, 'home');
  fs.mkdirSync(process.env.HOME, { recursive: true });
  process.env.XDG_CONFIG_HOME = xdg;
  process.env.PATH = binWith(['claude', 'codex']);
  try {
    const CANCEL = Symbol('cancel');
    const cancelUi = {
      intro() {}, note() {}, outro() {}, log: { info() {}, warn() {} }, isCancel: v => v === CANCEL,
      select: async () => 'default', confirm: async () => CANCEL, cancel() {},
    };
    assert.equal(await setup.runSetup(cancelUi), 0);
    assert.equal(fs.existsSync(file), false);

    let confirmCount = 0;
    const acceptUi = {
      intro() {}, note() {}, outro() {}, log: { info() {}, warn() {} }, isCancel: () => false,
      select: async () => 'default', confirm: async () => (++confirmCount === 1), cancel() {},
    };
    await setup.runSetup(acceptUi);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(doc.version, 'cross-agent-review.config.v1');
    assert.deepEqual(doc.lead, { cli: 'claude' });
    assert.deepEqual(doc.challenger, { cli: 'codex' });
  } finally {
    Object.assign(process.env, saved);
  }
});

test('setup refuses without a terminal and writes nothing; a missing lane points to setup', async () => {
  const xdg = path.join(SCRATCH, 'init-notty-xdg');
  const r = run(['setup'], { env: { XDG_CONFIG_HOME: xdg, PATH: binWith(['claude', 'codex']) } });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /interactive terminal/);
  assert.equal(fs.existsSync(xdg), false);
  const { resolveRole } = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'index.mjs'));
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = path.join(SCRATCH, 'init-empty-xdg');
  try {
    assert.throws(() => resolveRole('main', { lane: 'review-main', cwd: SCRATCH }), /setup/);
  } finally { process.env.XDG_CONFIG_HOME = saved; }
});

test('scope prints a short summary at a terminal and the full JSON otherwise', async () => {
  const { scopeSummary } = await import(path.join(SCRIPTS, 'debate.mjs'));
  const text = scopeSummary({ identity: { worktreeRoot: '/r' }, enabled: true, effective: true, warnings: [], supersededApprovals: 0, activeCandidates: [] });
  assert.match(text, /^Automatic reviews are on in \/r\nStart a fresh agent session/);
  assert.doesNotMatch(text, /repoKey/);
  assert.match(scopeSummary({ identity: null, enabled: false, effective: false }), /not in a Git repository/);
  const repo = enrolledRepo('scope-json-repo');
  const r = run(['scope', 'status', '--cwd', repo]);
  assert.equal(JSON.parse(r.stdout).enabled, true, 'without a terminal agents still get JSON');
  const here = spawnSync(process.execPath, [CLI, 'scope', 'status'], { cwd: repo, encoding: 'utf8' });
  assert.equal(here.status, 0, here.stderr);
  assert.equal(JSON.parse(here.stdout).identity.worktreeRoot, repo, 'scope defaults to the current project');
});

test('all native adapters guard first commits and amends by effective owner and target worktree', () => {
  const invoke = (seat, sid, cwd, command, toolCwd) => {
    const payload = seat === 'cursor' ? { conversation_id: sid, cwd: toolCwd || cwd, command }
      : seat === 'opencode' ? { sessionID: sid, directory: cwd, tool: 'bash', args: { command, workdir: toolCwd } }
      : seat === 'agy' ? { conversationId: sid, rootConversationId: sid, cwd, toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: toolCwd } } }
      : { session_id: sid, cwd, tool_name: 'Bash', tool_input: { command, cwd: toolCwd } };
    const event = seat === 'cursor' ? 'beforeShellExecution' : seat === 'opencode' ? 'tool.execute.before' : 'PreToolUse';
    return hooks.handleHook(seat, event, payload, { home: HOME });
  };
  for (const seat of ['claude', 'codex', 'cursor', 'opencode', 'agy']) {
    const repo = enrolledRepo(`caller-${seat}`), elsewhere = enrolledRepo(`elsewhere-${seat}`);
    const owner = 'owner-native', foreign = 'foreign-native';
    const begun = run(['code', 'begin', '--seat', seat, '--session', owner, '--cwd', repo]);
    assert.equal(begun.status, 0, begun.stdout);
    const runId = JSON.parse(begun.stdout).runId;
    for (const command of ['git commit -m candidate', 'git commit --amend --no-edit']) {
      const denied = invoke(seat, foreign, repo, command);
      assert.equal(denied.note, 'denied');
      assert.match(JSON.stringify(denied.output), /native caller/);
      assert.match(JSON.stringify(denied.output), /foreign-native/);
      assert.match(JSON.stringify(denied.output), /owner-native/);
      assert.match(JSON.stringify(denied.output), /bind-session/);
      assert.match(JSON.stringify(denied.output), /lost-originating-session/);
    }
    assert.equal(invoke(seat, owner, repo, 'git commit -m candidate').output, null);
    assert.equal(common.gitGateDecision({ command: 'git commit -m candidate', cwd: repo, home: HOME }).decision, 'pass');
    assert.equal(invoke(seat, foreign, elsewhere, `git -C ${repo} commit -m candidate`).note, 'denied');
    assert.equal(invoke(seat, foreign, elsewhere, 'git commit -m candidate', repo).note, 'denied');
    assert.equal(invoke(seat, foreign, repo, `git -C ${elsewhere} commit -m other`).output, null);
    const bind = run(['code', 'bind-session', '--run', runId, '--seat', seat, '--session', owner, '--hook-session', 'bound-native', '--reason', 'same originating session']);
    assert.equal(bind.status, 0, bind.stdout);
    assert.equal(invoke(seat, 'bound-native', repo, 'git commit -m candidate').output, null);
    assert.equal(invoke(seat, foreign, repo, 'git commit -m candidate').note, 'denied');
    fs.writeFileSync(path.join(repo, 'candidate.txt'), 'candidate'); commitAllIn(repo, 'candidate');
    assert.equal(invoke(seat, 'bound-native', repo, 'git commit --amend --no-edit').output, null);
    assert.equal(invoke(seat, foreign, repo, 'git commit --amend --no-edit').note, 'denied');
    assert.equal(invoke(seat, owner, repo, 'git commit --amend --no-edit').note, 'denied');
    const otherSeat = seat === 'claude' ? 'codex' : 'claude';
    assert.equal(invoke(otherSeat, 'bound-native', repo, 'git commit --amend --no-edit').note, 'denied');
    assert.equal(common.gitGateDecision({ command: 'git commit --amend --no-edit', cwd: repo, home: HOME }).decision, 'pass');
    const direct = enrolledRepo(`direct-${seat}`);
    assert.equal(run(['code', 'begin', '--seat', seat, '--session', owner, '--cwd', direct]).status, 0);
    fs.writeFileSync(path.join(direct, 'native.txt'), 'native'); commitAllIn(direct, 'native');
    assert.equal(invoke(seat, owner, direct, 'git commit --amend --no-edit').output, null);
    assert.equal(invoke(seat, foreign, direct, 'git commit --amend --no-edit').note, 'denied');
    const linked = path.join(SCRATCH, `linked-${seat}`);
    assert.equal(spawnSync('git', ['worktree', 'add', '-b', `linked-${seat}`, linked], { cwd: repo }).status, 0);
    assert.equal(invoke(seat, foreign, linked, 'git commit -m own-candidate').output, null);
    common.changeRepositoryScope(repo, false, HOME, 'debate.gitGate');
    assert.equal(invoke(seat, foreign, repo, 'git commit --amend --no-edit').output, null);
    common.changeRepositoryScope(repo, true, HOME, 'debate.gitGate');
    spawnSync('git', ['config', '--local', 'debate.enabled', 'false'], { cwd: repo });
    assert.equal(invoke(seat, foreign, repo, 'git commit --amend --no-edit').output, null);
  }
});

test('native subagent shell calls use their supplied ID while other subagent events and explicit opt-outs stay skipped', () => {
  for (const seat of ['claude', 'codex']) {
    const repo = enrolledRepo(`subagent-${seat}`), owner = 'native-parent';
    assert.equal(run(['code', 'begin', '--seat', seat, '--session', owner, '--cwd', repo]).status, 0);
    const subagent = seat === 'claude' ? { agent_id: 'child', agent_type: 'worker' } : { subagent: { id: 'child' } };
    const payload = (sid, command = 'git commit -m candidate') => ({ session_id: sid, cwd: repo, tool_name: 'Bash', tool_input: { command }, ...subagent });
    const hook = (event, p, env) => hooks.handleHook(seat, event, p, { home: HOME, env: env || process.env });
    assert.equal(hook('PreToolUse', payload(owner)).output, null);
    assert.equal(hook('PreToolUse', payload('child-native')).note, 'denied');
    assert.match(JSON.stringify(hook('PreToolUse', payload('child-native')).output), /child-native/);
    fs.writeFileSync(path.join(repo, 'subagent.txt'), 'candidate'); commitAllIn(repo, 'candidate');
    assert.equal(hook('PreToolUse', payload(owner, 'git commit --amend --no-edit')).output, null);
    assert.equal(hook('PreToolUse', payload('child-native', 'git commit --amend --no-edit')).note, 'denied');
    assert.match(hook('PreToolUse', payload('../invalid')).note, /valid session/);
    for (const event of ['Stop', 'SessionStart', 'UserPromptSubmit']) assert.equal(hook(event, payload(owner)).note, 'subagent');
    for (const tool_name of ['Read', 'ExitPlanMode']) assert.equal(hook('PreToolUse', { ...payload(owner), tool_name }).note, 'subagent');
    assert.equal(hook('PreToolUse', payload('child-native'), { ...process.env, DEBATE_CHILD: '1' }).note, 'child session');
    assert.equal(hook('PreToolUse', payload('child-native'), { ...process.env, DEBATE: 'off' }).note, 'automation off');
  }
});

test('generated OpenCode plugin forwards native identity for active-candidate commits', async () => {
  const repo = enrolledRepo('native-plugin');
  assert.equal(run(['code', 'begin', '--seat', 'opencode', '--session', 'native-plugin-owner', '--cwd', repo]).status, 0);
  const gate = await (await opencodePluginModule('native-plugin-v1', 1)).DebateGitGate({ directory: repo });
  await gate['tool.execute.before']({ tool: 'bash', sessionID: 'native-plugin-owner' }, { args: { command: 'git commit -m candidate' } });
  await assert.rejects(gate['tool.execute.before']({ tool: 'bash', sessionID: 'native-plugin-foreign' }, { args: { command: 'git commit -m candidate' } }), /native-plugin-foreign/);
  const shell2 = await opencode2Shell('native-plugin-v2', repo);
  shell2({ tool: 'shell', sessionID: 'native-plugin-owner', command: 'git commit -m candidate', cwd: repo });
  assert.throws(() => shell2({ tool: 'shell', sessionID: 'native-plugin-foreign', command: 'git commit -m candidate', cwd: repo }), /native-plugin-foreign/);
  assert.throws(() => shell2({ sessionID: null, command: 'git commit -m candidate', cwd: repo }), /opencode-unattributed/, 'a shell with no shell tool call fails closed');
});
