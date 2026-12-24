import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { agyEfforts, agyModels, claudeModels, codexModels, modelMenu } from '../skills/cross-agent-review/scripts/lib/model-catalog.mjs';

test('model menus put CLI default first, then one current choice per family or tier, the configured one, and custom last', () => {
  for (const [name, cli, served, configured, expected] of [
    ['an unlisted choice is kept', 'claude', ['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5'], 'my-claude', ['claude-opus-5-5', 'claude-sonnet-5-5', 'my-claude']],
    ['a listed choice is not repeated', 'codex', ['gpt-5.4', 'gpt-5.3', 'codex-mini'], 'gpt-5.4', ['gpt-5.4', 'codex-mini']],
    ['each GPT tier keeps its newest model', 'codex', ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5'], null,
      ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.5']],
    ['versioned IDs without a catalog, Fable too', 'claude', null, null, ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']],
  ]) {
    const menu = modelMenu(cli, served, configured);
    assert.deepEqual(menu.map(option => option.value), ['default', ...expected, 'other'], name);
    assert.equal(menu[1].hint, undefined, name);
  }
});

const fakeChild = respond => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.calls = [];
  child.stdin = { write: line => {
    const message = JSON.parse(line);
    child.calls.push(message);
    const reply = respond(message);
    if (reply) queueMicrotask(() => child.stdout.write(`${JSON.stringify(reply)}\n`));
  } };
  child.kill = () => { child.killed = true; };
  return child;
};

test('Claude lists the account\'s versioned models through the initialize control request, never a turn', async () => {
  let spawned;
  const child = fakeChild(message => message.type === 'control_request' && { type: 'control_response', response: {
    subtype: 'success', request_id: message.request_id,
    response: { models: [{ value: 'default', resolvedModel: 'claude-opus-5' }, { value: 'opus', resolvedModel: 'claude-opus-5-5' },
      { value: 'fable', resolvedModel: 'claude-fable-5-1' }, { value: 'custom-alias' }] },
  } });
  const models = await claudeModels({ spawnImpl: (command, args) => { spawned = { command, args }; return child; } });
  assert.deepEqual(models, ['claude-opus-5-5', 'claude-fable-5-1', 'custom-alias'], 'an older Default resolution must not hide the newer Opus');
  assert.equal(spawned.command, 'claude');
  for (const flag of ['--safe-mode', '--no-session-persistence', '--input-format']) assert.ok(spawned.args.includes(flag), flag);
  assert.deepEqual(child.calls, [{ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }]);
  assert.equal(child.killed, true);
});

test('Codex asks app-server only for the catalog after initialization, never starts a review turn', async () => {
  const child = fakeChild(({ method }) => method === 'initialize' ? { id: 1, result: {} } : method === 'model/list' && { id: 2, result: { data: [{ model: 'gpt-5.4' }] } });
  const models = await codexModels({ spawnImpl: (command, args) => {
    assert.equal(command, 'codex'); assert.deepEqual(args, ['app-server', '--listen', 'stdio://']); return child;
  } });
  assert.deepEqual(models, ['gpt-5.4']);
  assert.deepEqual(child.calls.map(call => call.method), ['initialize', 'initialized', 'model/list']);
});

test('a CLI that fails or never answers is stopped, and its versioned IDs are used', async () => {
  for (const [models, versioned] of [
    [claudeModels, ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5-5']],
    [codexModels, ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna']],
  ]) {
    assert.deepEqual(await models({ spawnImpl: () => { throw new Error('ENOENT'); } }), versioned);
    const silent = fakeChild(() => null);
    assert.deepEqual(await models({ spawnImpl: () => silent, timeout: 5 }), versioned);
    assert.equal(silent.killed, true);
  }
});

test('Antigravity menus list each model once, with the efforts agy accepts for it, and nothing when the CLI fails', async () => {
  const listing = 'Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\nclaude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n';
  const models = await agyModels({ execImpl: (_cli, _args, _options, done) => done(null, listing) });
  assert.deepEqual(modelMenu('agy', models).map(option => option.value), ['default', 'gemini-4-neon', 'claude-opus-5-5', 'gemini-pro-orchestrator', 'other']);
  assert.deepEqual(agyEfforts(models, 'gemini-4-neon'), ['high', 'low']);
  assert.deepEqual(agyEfforts(models, 'gemini-pro-orchestrator'), [], 'takes no effort');
  assert.equal(agyEfforts(models, 'default'), null);
  assert.deepEqual(await agyModels({ execImpl: (_cli, _args, _options, done) => done(new Error('ENOENT'), '') }), []);
});
