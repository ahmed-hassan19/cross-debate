// Provider launch, env, isolation, tripwire, and result.json golden contract tests: every reviewer CLI, through the relay
// and through dispatch(), without model calls.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolationArgs, resetOpencodeMajor, runRelay, usageFromRelayDir } from '../skills/cross-agent-review/scripts/lib/common.mjs';
import { dispatch } from '../skills/cross-agent-review/scripts/lib/reviewers/index.mjs';
import { agyWorkspaceLaunchers } from '../skills/cross-agent-review/scripts/lib/reviewers/agy.mjs';
import { failureDetails, isRateLimitedFailoverEligible } from '../skills/cross-agent-review/scripts/lib/recovery.mjs';
import { writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import { git, makeRepo, makeTmp } from './helpers/repo.mjs';

const scratch = makeTmp('debate-goldens-');
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

for (const name of Object.keys(process.env)) if (/^(DEBATE|DELEGATE_|CODEX_|CLAUDE|GIT_|OPENCODE_|ANTIGRAVITY_|ORCA_)/.test(name)) delete process.env[name];
const bin = path.join(scratch, 'bin');
Object.assign(process.env, {
  HOME: path.join(scratch, 'home'),
  XDG_CONFIG_HOME: path.join(scratch, 'xdg'),
  DEBATE_HOME: path.join(scratch, 'state'),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  PATH: `${bin}:/usr/bin:/bin`,
});
for (const dir of [bin, process.env.HOME, process.env.DEBATE_HOME]) fs.mkdirSync(dir);
fs.symlinkSync(process.execPath, path.join(bin, 'node'));

// Fake Claude CLI capturing argv, env, stdin, and settings file; supports simulating dirty-file mutation & error results.
fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.353 (Claude Code)'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
const settingsIdx = args.indexOf('--settings');
const settingsDoc = settingsIdx >= 0 ? JSON.parse(fs.readFileSync(args[settingsIdx + 1], 'utf8')) : null;
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  argv: args,
  stdin,
  cwd: process.cwd(),
  settings: settingsDoc,
  env: {
    DEBATE_CHILD: process.env.DEBATE_CHILD ?? null,
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL ?? null,
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS ?? null,
    CLAUDECODE: process.env.CLAUDECODE ?? null,
  },
}));
if (process.env.MUTATE_FILE) {
  fs.writeFileSync(process.env.MUTATE_FILE, 'mutated-by-reviewer\\n');
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'ses-claude-1', model: 'claude-fable-5-2', permissionMode: 'plan' }));
if (process.env.CLAUDE_ERROR_RESULT === '1') {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'You hit your usage limit. Resets at 5pm.', session_id: 'ses-claude-1' }));
  process.exit(1);
}
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: '{"ok":true}',
  session_id: 'ses-claude-1',
  num_turns: 2,
  total_cost_usd: 0.123,
  usage: { input_tokens: 100, cache_read_input_tokens: 400, cache_creation_input_tokens: 50, output_tokens: 25 },
}));
`, { mode: 0o755 });

// Fake Codex CLI capturing argv, env, stdin, and writing -o file.
fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 0.169.0'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  argv: args,
  stdin,
  cwd: process.cwd(),
  env: {
    DEBATE_CHILD: process.env.DEBATE_CHILD ?? null,
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL ?? null,
    HOME: process.env.HOME ?? null,
    CODEX_HOME: process.env.CODEX_HOME ?? null,
  },
}));
const outIdx = args.indexOf('-o');
if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1], '{"ok":true}');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-codex-1' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 40 } }));
`, { mode: 0o755 });

// Fake OpenCode CLI capturing argv, env, stdin, and plugins dir.
fs.writeFileSync(path.join(bin, 'opencode'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(process.env.FAKE_OC_VERSION || '2.2.5'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
const pluginsDir = process.env.OPENCODE_CONFIG_DIR ? path.join(process.env.OPENCODE_CONFIG_DIR, 'plugins') : null;
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  argv: args,
  stdin,
  cwd: process.cwd(),
  plugins: pluginsDir && fs.existsSync(pluginsDir) ? fs.readdirSync(pluginsDir) : null,
  config: pluginsDir && fs.existsSync(path.join(pluginsDir, '../opencode.json')) ? JSON.parse(fs.readFileSync(path.join(pluginsDir, '../opencode.json'), 'utf8')) : null,
  env: {
    DEBATE_CHILD: process.env.DEBATE_CHILD ?? null,
    PWD: process.env.PWD ?? null,
    OPENCODE_CONFIG: process.env.OPENCODE_CONFIG ?? null,
    OPENCODE_CONFIG_CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR ?? null,
    OPENCODE_DISABLE_PROJECT_CONFIG: process.env.OPENCODE_DISABLE_PROJECT_CONFIG ?? null,
    OPENCODE_DISABLE_CLAUDE_CODE: process.env.OPENCODE_DISABLE_CLAUDE_CODE ?? null,
    OPENCODE_PERMISSION: process.env.OPENCODE_PERMISSION ?? null,
  },
}));
const steps = [{ type: 'step_start', part: {} }, { type: 'step_finish', part: { cost: 0.05, tokens: { input: 300, output: 20, reasoning: 10, cache: { read: 100, write: 0 } } } }];
for (const event of [...JSON.parse(process.env.FAKE_STEPS || JSON.stringify(steps)), { type: 'text', part: { id: 'p1', type: 'text', text: '{"ok":true}' } }]) console.log(JSON.stringify({ sessionID: 'ses-oc-1', ...event }));
`, { mode: 0o755 });

// Fake Antigravity CLI: replays a trimmed real stream, or prints FAKE_AGY_RESULT as its result event.
fs.writeFileSync(path.join(bin, 'agy'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.6.1'); process.exit(0); }
fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
  argv: args,
  stdin: fs.readFileSync(0, 'utf8'),
  settings: JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8')),
  child: process.env.DEBATE_CHILD ?? null,
  hostSession: Object.keys(process.env).filter(name => name.startsWith('ANTIGRAVITY_')),
}));
if (process.env.FAKE_AGY_RESULT) {
  const result = JSON.parse(process.env.FAKE_AGY_RESULT);
  console.log(JSON.stringify({ event: 'result', result }));
  process.exit(result.status === 'SUCCESS' ? 0 : 1);
}
process.stdout.write(fs.readFileSync(${JSON.stringify(new URL('fixtures/agy-stream.jsonl', import.meta.url).pathname)}, 'utf8'));
`, { mode: 0o755 });

const keptPlugin = path.join(scratch, 'kept-provider.js');
fs.writeFileSync(keptPlugin, 'export default { id: "prov" };\n');
const configure = (doc = {}) => writeCrossDebateConfig(process.env.XDG_CONFIG_HOME, doc);
beforeEach(() => configure({ opencodeKeepPlugins: [keptPlugin] }));

/** Set environment variables for the length of `body`. */
async function withEnv(vars, body) {
  Object.assign(process.env, vars);
  try { return await body(); } finally { for (const name of Object.keys(vars)) delete process.env[name]; }
}

let launches = 0;
/** Run one fake reviewer through the relay, or through dispatch() as a code review does, and return its result and what it received. */
async function launch(implementer, { dispatched = false, cwd, dials = {}, ...options }) {
  const dir = path.join(scratch, `launch-${launches += 1}`), brief = 'Review "this"\nplan.', timeout = '1m';
  fs.mkdirSync(dir);
  process.env.CAPTURE_FILE = path.join(dir, 'capture.json');
  resetOpencodeMajor();
  let outDir = path.join(dir, 'out');
  if (dispatched) {
    const { text } = await dispatch({ role: 'main', who: { implementer, dials }, brief, cwd, outDir, timeout, ...options });
    assert.equal(text, '{"ok":true}');
    outDir = path.join(outDir, 'main');
  } else {
    const briefPath = path.join(dir, 'brief.md');
    fs.writeFileSync(briefPath, brief);
    await runRelay({ implementer, dials, briefPath, cwd, outDir, timeout, ...options });
  }
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { outDir, result: read(path.join(outDir, 'result.json')), capture: read(process.env.CAPTURE_FILE) };
}
const flag = (argv, name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
/** Classify a failed relay result as the recovery policy does. */
function classify(result) {
  const details = failureDetails(result, 'relay', result.error, 'main');
  return { failureClass: details.failureClass, eligible: isRateLimitedFailoverEligible({ result, failure: 'relay', failureDetails: details }) };
}

test('Claude golden: plan keeps CLAUDE.md while dispatch suppresses it; plan mode, MCP deny, and resume match', async () => {
  const cwd = makeRepo(path.join(scratch, 'claude-repo'));
  const own = await withEnv({ CLAUDECODE: '1' }, () => launch('claude', { cwd, dials: { model: 'claude-fable-5-2', effort: 'high' }, extraArgs: ['--session', 'ses-prior-1'] }));
  assert.deepEqual(own.capture.env, { DEBATE_CHILD: '1', CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: null, CLAUDECODE: null }, 'the plan path keeps CLAUDE.md, and CLAUDECODE is stripped');
  assert.equal(own.capture.settings.disableClaudeAiConnectors, true);
  for (const [name, value] of Object.entries({ '--permission-mode': 'plan', '--tools': 'Read,Glob,Grep,WebSearch', '--disallowedTools': 'mcp__*', '--resume': 'ses-prior-1', '--model': 'claude-fable-5-2', '--effort': 'high' })) assert.equal(flag(own.capture.argv, name), value, name);
  for (const name of ['--strict-mcp-config', '--disable-slash-commands']) assert.ok(own.capture.argv.includes(name), name);
  const { status, sessionId, totalCostUsd, readOnlyViolation } = own.result;
  assert.deepEqual({ status, sessionId, totalCostUsd, readOnlyViolation }, { status: 'completed', sessionId: 'ses-claude-1', totalCostUsd: 0.123, readOnlyViolation: false });

  const { env } = (await launch('claude', { cwd, dispatched: true })).capture;
  assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1', 'code/PR dispatch must disable CLAUDE.md');
  assert.equal(env.DEBATE_CHILD, '1');
});

test('Claude golden: changing a file that was already dirty is a read-only violation, and an error result keeps its rate limit', async () => {
  const cwd = makeRepo(path.join(scratch, 'claude-dirty-repo')), dirtyFile = path.join(cwd, 'app.js');
  fs.writeFileSync(dirtyFile, 'export const x = 2; // already dirty\n');
  const mutated = await withEnv({ MUTATE_FILE: dirtyFile }, () => launch('claude', { cwd }));
  assert.equal(mutated.result.readOnlyViolation, true);

  const { result } = await withEnv({ CLAUDE_ERROR_RESULT: '1' }, () => launch('claude', { cwd }));
  assert.equal(result.status, 'failed');
  assert.match(result.error, /^claude returned an error result\b/);
  assert.deepEqual(classify(result), { failureClass: 'rate_limited', eligible: true });
});

test('Codex golden: fresh, dispatched and resumed reviewers are isolated and read-only, and ignore the user config and project docs', async () => {
  const repo = makeRepo(path.join(scratch, 'codex-repo')), outside = path.join(scratch, 'codex-nonrepo');
  fs.mkdirSync(outside);
  for (const [shape, options] of Object.entries({
    fresh: { cwd: repo }, dispatched: { cwd: repo, dispatched: true }, resumed: { cwd: outside, extraArgs: ['--session', 'thr-codex-1', '--skip-git-repo-check'] },
  })) {
    const { capture: { argv, env }, result } = await launch('codex', { dials: { model: 'gpt-6.2-sol', effort: 'high' }, ...options });
    assert.equal(env.DEBATE_CHILD, '1', shape);
    assert.notEqual(env.HOME, process.env.HOME, `${shape}: Codex must run with an isolated HOME`);
    assert.ok(argv.includes('--ignore-user-config'), shape);
    assert.equal(flag(argv, '-s'), 'read-only', shape);
    assert.equal(flag(argv, '-m'), 'gpt-6.2-sol', shape);
    assert.equal(argv.filter(arg => arg === 'project_doc_max_bytes=0').length, 1, shape);
    assert.equal(argv[argv.indexOf('project_doc_max_bytes=0') - 1], '-c', shape);
    assert.equal(argv.includes('--skip-git-repo-check'), shape === 'resumed', shape);
    for (const [name, value] of Object.entries({ status: 'completed', finalMessage: '{"ok":true}', threadId: 'thr-codex-1', noProjectDoc: true, ignoreUserConfig: true, ...(options.cwd === repo ? { touchedFiles: [] } : {}) })) assert.deepEqual(result[name], value, `${shape}: ${name}`);
    if (shape !== 'resumed') continue;
    const resumeAt = argv.indexOf('resume');
    assert.equal(argv[resumeAt + 1], 'thr-codex-1');
    assert.ok(argv.indexOf('-s') < resumeAt, '-s must come before resume');
    argv.forEach((arg, i) => { if (arg === '-c') assert.ok(i > resumeAt, `every -c must come after resume (found at ${i})`); });
  }
});

test('OpenCode golden: 2.x runs isolated on a private server with only the kept plugins; 1.x takes --variant, and dispatch turns project config off', async () => {
  const cwd = makeRepo(path.join(scratch, 'oc-repo')), model = 'cloudflare/@cf/meta/llama', head = git(cwd, 'rev-parse', 'HEAD');
  for (const isolated of [true, false]) for (const dispatched of [false, true]) {
    const inherited = isolated ? { OPENCODE_CONFIG: '/should/be/stripped.json', OPENCODE_CONFIG_CONTENT: '{"bad":true}' } : {};
    const label = `${isolated ? '2.x' : '1.x'}${dispatched ? ' dispatched' : ''}`;
    const { capture: { argv, env, plugins }, result } = await withEnv({ FAKE_OC_VERSION: isolated ? '2.2.5' : '1.17.13', ...inherited }, () => launch('opencode', { cwd, dispatched, dials: { model, variant: 'high' } }));
    assert.equal(env.DEBATE_CHILD, '1', label);
    assert.equal(env.PWD, cwd, label);
    if (isolated) assert.deepEqual([env.OPENCODE_CONFIG, env.OPENCODE_CONFIG_CONTENT, env.OPENCODE_DISABLE_CLAUDE_CODE], [null, null, '1'], label);
    if (isolated || dispatched) assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1', label);
    assert.equal(flag(argv, '--model'), isolated ? `${model}#high` : model, label);
    assert.equal(flag(argv, '--variant'), isolated ? null : 'high', label);
    assert.equal(flag(argv, '--agent'), 'plan', label);
    assert.equal(argv.includes('--standalone'), isolated, label);
    assert.equal(argv.includes('--auto'), false, label);
    assert.deepEqual(plugins, isolated ? ['kept-provider.js'] : null, label);
    for (const [name, value] of Object.entries({ status: 'completed', finalMessage: '{"ok":true}', sessionId: 'ses-oc-1', cost: 0.05, isolated, keptPlugins: isolated ? [keptPlugin] : [] })) assert.deepEqual(result[name], value, `${label}: ${name}`);
    assert.notEqual(result.readOnlyViolation, true, label);
    assert.deepEqual([git(cwd, 'status', '--porcelain'), git(cwd, 'rev-parse', 'HEAD')], ['', head], label);
  }
});

test('only a confirmed OpenCode 1.x drops isolation; an unreadable version still asks the relay for it', async () => {
  const isolated = ['--isolated', '--keep-plugin', keptPlugin];
  for (const [version, args] of [['1.17.13', []], ['2.2.5', isolated], ['unreadable', isolated]]) {
    await withEnv({ FAKE_OC_VERSION: version }, () => { resetOpencodeMajor(); assert.deepEqual(isolationArgs('opencode'), args, version); });
  }
  assert.deepEqual(isolationArgs('codex'), []);
});

test('OpenCode reports a summed cost only when every started step finished', async () => {
  const cwd = makeRepo(path.join(scratch, 'cost-repo'));
  const step = cost => [{ type: 'step_start', part: {} }, { type: 'step_finish', part: { cost } }];
  // 2.x emits no step_finish for a run's final step, so a partial sum would undercount: report it unknown.
  for (const [events, cost] of [[[...step(0.25), ...step(0.5)], 0.75], [[...step(0.25), { type: 'step_start', part: {} }], null]]) {
    const { result } = await withEnv({ FAKE_STEPS: JSON.stringify(events) }, () => launch('opencode', { cwd, dials: { model: 'prov/mod' } }));
    assert.equal(result.cost, cost);
  }
});

test('web lookup: own work may open pages, other people\'s pull requests may only search, and the option turns both off', async () => {
  const cwd = makeRepo(path.join(scratch, 'web-repo'));
  const received = async (implementer, web, env = {}) => (await withEnv(env, () => launch(implementer, { cwd, web, dispatched: true, dials: implementer === 'opencode' ? { model: 'prov/mod' } : {} }))).capture;
  const codexSearch = ({ argv }) => argv.find(arg => arg.startsWith('web_search=')) ?? null;
  const denied = capture => capture.config?.permissions.map(rule => { assert.deepEqual([rule.resource, rule.effect], ['*', 'deny']); return rule.action; }) ?? null;
  for (const [enabled, web, claude, codex, opencode] of [
    [true, 'full', ['Read,Glob,Grep,WebSearch,WebFetch', 'WebSearch,WebFetch'], null, null],
    [true, 'search', ['Read,Glob,Grep,WebSearch', 'WebSearch'], 'web_search=cached', ['edit', 'webfetch', 'shell']],
    [true, undefined, ['Read,Glob,Grep,WebSearch', 'WebSearch'], 'web_search=cached', ['edit', 'webfetch', 'shell']],
    [false, 'full', ['Read,Glob,Grep', null], 'web_search=disabled', ['edit', 'webfetch', 'websearch', 'shell']],
  ]) {
    configure({ options: { webLookup: enabled } });
    const label = `${enabled} ${web}`;
    const { argv } = await received('claude', web);
    assert.deepEqual([flag(argv, '--tools'), flag(argv, '--allowedTools')], claude, label);
    assert.equal(codexSearch(await received('codex', web)), codex, label);
    assert.deepEqual(denied(await received('opencode', web, { FAKE_OC_VERSION: '2.2.5' })), opencode, label);
    const { env: v1 } = await received('opencode', web, { FAKE_OC_VERSION: '1.17.13',
      OPENCODE_CONFIG_CONTENT: '{"model":"kept","agent":{"plan":{"permission":{"bash":"allow","*":"allow"}}}}', OPENCODE_PERMISSION: '{"webfetch":"allow","read":{"*.env":"deny"}}' });
    const rules = opencode && Object.fromEntries(['task', ...opencode].map(tool => [tool === 'shell' ? 'bash' : tool, 'deny']));
    assert.deepEqual(JSON.parse(v1.OPENCODE_PERMISSION), rules ? { read: { '*.env': 'deny' }, ...rules } : { webfetch: 'allow', read: { '*.env': 'deny' } }, `${label}: the user's own rules stay`);
    assert.equal(v1.OPENCODE_CONFIG_CONTENT, JSON.stringify({ model: 'kept', agent: { plan: { permission: rules ? { '*': 'allow', ...rules } : { bash: 'allow', '*': 'allow' } } } }), `${label}: denials come last`);
  }
  configure();
  assert.equal(codexSearch(await received('codex', 'full', { DEBATE_WEB_LOOKUP: '0' })), 'web_search=disabled', 'the environment overrides the config');
  const agy = await withEnv({ DEBATE_WEB_LOOKUP: '0' }, () => launch('agy', { cwd, web: 'full' }));
  assert.match(JSON.parse(agy.capture.stdin).message.content, /^Web lookup is turned off\. Do not use web search .*\n\nReview "this"\nplan\.$/, 'agy keeps its search tool, so its brief forbids it');
});

test('Antigravity golden: stream-json brief, deny rules, own config directory, and usage summed from this run\'s steps', async () => {
  const { result, outDir, capture } = await launch('agy', { cwd: makeRepo(path.join(scratch, 'agy-repo')), dials: { model: 'gemini-4-carbon', effort: 'high' }, env: { ANTIGRAVITY_CONVERSATION_ID: 'host-session' } });
  assert.deepEqual(capture.hostSession, [], 'a reviewer launched from an Antigravity host must not join its session');
  assert.deepEqual(capture.argv, [
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
    '--settings', path.join(outDir, 'profile.json'), `--gemini_dir=${path.join(process.env.DEBATE_HOME, 'agy-home')}`,
    '--model', 'gemini-4-carbon', '--effort', 'high',
  ]);
  assert.deepEqual(capture.stdin.split('\n').filter(Boolean).map(line => JSON.parse(line)), [{ event: 'user', message: { content: 'Review "this"\nplan.' } }]);
  assert.equal(capture.child, '1', 'the reviewer must be exempt from cross-agent-review hooks');
  for (const tool of ['write_file', 'command', 'unsandboxed', 'read_url', 'execute_url', 'download_url', 'mcp']) assert.ok(capture.settings.permissions.deny.includes(`${tool}(*)`), tool);
  assert.deepEqual(capture.settings.permissions.allow, ['read_file(*)']);
  assert.equal(result.status, 'completed');
  assert.equal(result.readOnlyViolation, false);
  assert.equal(result.finalMessage, '{"ok":true}\n');
  const usage = usageFromRelayDir('agy', outDir);
  assert.equal(usage.sessionId, '6d3b93fd-7a39-4799-a0bc-62cff690cec2');
  assert.deepEqual(usage.usage, { input: 2240 + 18338 + 2151 + 18531, cacheRead: 18338 + 18531, output: 45 + 144 }, 'the result event also counts earlier rounds');
});

test('Antigravity golden: a session resumes as a conversation in the same config directory', async () => {
  const cwd = makeRepo(path.join(scratch, 'agy-resume-repo'));
  const first = await launch('agy', { cwd });
  const second = await launch('agy', { cwd, extraArgs: ['--session', first.result.sessionId] });
  assert.deepEqual(second.capture.argv.slice(-2), ['--conversation', first.result.sessionId]);
  const geminiDir = ({ capture }) => capture.argv.find(arg => arg.startsWith('--gemini_dir='));
  assert.equal(geminiDir(first), geminiDir(second));
  assert.equal(second.result.resumed, true);
});

test('Antigravity golden: only a quota error is eligible for failover, and an empty answer is a failure', async () => {
  const cwd = makeRepo(path.join(scratch, 'agy-error-repo'));
  for (const [label, answer, eligible, error] of [
    ['quota text', { error: 'quota exceeded for this model' }, true, /quota exceeded/],
    ['quota object', { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'try again later' } }, true, /RESOURCE_EXHAUSTED|try again later/],
    ['bad model', { error: 'invalid model selection (--model "nope"): model nope is not recognized' }, false, /agy returned status ERROR: invalid model selection/],
    ['empty', { status: 'SUCCESS', denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] }, false, /empty response; denied actions: read_file$/],
  ]) {
    const { result } = await withEnv({ FAKE_AGY_RESULT: JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', ...answer }) }, () => launch('agy', { cwd }));
    assert.equal(result.status, 'failed', label);
    assert.equal(classify(result).eligible, eligible, label);
    assert.match(result.error, error, label);
  }
});

test('Antigravity refuses a checkout whose own hooks, MCP servers or plugins it would start', async () => {
  const repo = makeRepo(path.join(scratch, 'agy-hooks-repo'));
  const nested = path.join(repo, 'pkg', 'src');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(path.join(repo, '.agents', 'skills'), { recursive: true });
  assert.equal((await launch('agy', { cwd: nested })).result.status, 'completed', 'skills start nothing');
  for (const rel of ['.agents/hooks.json', '_agent/mcp_config.json', 'pkg/.agent/plugins/p/plugin.json']) {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    await assert.rejects(launch('agy', { cwd: nested }), /agy refused: .*no way to turn them off/, rel);
    fs.rmSync(file);
    if (rel.includes('plugins')) fs.rmSync(path.join(repo, 'pkg/.agent'), { recursive: true });
  }

  const broken = path.join(scratch, 'agy-broken-repo');
  fs.mkdirSync(path.join(broken, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(broken, '.agents'));
  fs.writeFileSync(path.join(broken, '.agents/hooks.json'), '{}');
  assert.deepEqual(agyWorkspaceLaunchers(path.join(broken, 'pkg')), [], 'agy reads nothing above cwd outside a repository');
  fs.writeFileSync(path.join(broken, '.git'), '');
  assert.equal(agyWorkspaceLaunchers(path.join(broken, 'pkg')).length, 1, 'a repository git cannot open is still searched to its root');
});
