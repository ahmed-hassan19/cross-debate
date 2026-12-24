import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildContextIndex, extractSymbols, findTouchedSymbols, parseDiffHunks } from '../skills/cross-agent-review/scripts/lib/context-index.mjs';
import { quarantineInstructions } from '../skills/cross-agent-review/scripts/review.mjs';
import { commitAll, makeRepo, makeTmp } from './helpers/repo.mjs';

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' });

const lines = (...text) => text.map(line => `${line}\n`).join('');

/** A repository with a function to commit files, folders included. */
function setup(t) {
  const dir = makeTmp('debate-context-index-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = makeRepo(path.join(dir, 'repo'));
  const commit = (files) => {
    for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); fs.writeFileSync(path.join(repo, name), text); }
    return commitAll(repo, 'feat: files');
  };
  return { dir, repo, commit };
}

test('extractSymbols finds the declarations of JS, Python and Go files with their full extent', () => {
  for (const [label, file, source, expected] of [
    ['JS functions, arrows, classes and tricky parameters', 'src/score.mjs', lines(
      'export function computeScore(items) {',
      '  let total = 0;',
      '  for (const x of items) total += x;',
      '  return total;',
      '}',
      '',
      'const topLevelFlag = true;',
      '',
      'export const formatBadge = (n) => {',
      '  return `#${n}`;',
      '};',
      '',
      'export class ScoreCache {',
      '  refreshEntry(key) {',
      '    return key;',
      '  }',
      '}',
      '',
      'export function parseOptions(input, { retry = false, mode = "a" } = {}) {',
      '  if (/[\'"$`{}]/.test(String(input))) return null;',
      '  updateLedger(input, (item) => {',
      '    return item;',
      '  });',
      '  return { retry, mode };',
      '}',
    ), [['computeScore', 1, 5, true], ['formatBadge', 9, 11, true], ['ScoreCache', 13, 17, true], ['refreshEntry', 14, 16, true], ['parseOptions', 19, 25, true]]],
    ['JS arrows without a body do not absorb the next declaration', 'src/arrows.mjs', lines(
      'const calculate = x => x + 1;',
      'const marker = (a) => "ok"',
      'function unrelated() {',
      '  return 2;',
      '}',
    ), [['calculate', 1, 1, true], ['marker', 2, 2, true], ['unrelated', 3, 5, true]]],
    ['a JS arrow with a multiline ternary', 'src/catalog.mjs', lines(
      "const family = (cli, id) => cli === 'claude'",
      '  ? (id.match(/a/)?.[1] || id)',
      '  : (id.match(/b/)?.[1] || id);',
      'function afterFamily() {',
      '  return 1;',
      '}',
    ), [['family', 1, 3, true], ['afterFamily', 4, 6, true]]],
    ['Python', 'app/quota.py', lines(
      'def _internal_helper(x):',
      '    return x + 1',
      '',
      'def calculate_quota(user_id):',
      '    base = _internal_helper(1)',
      '    return base',
      '',
      'class QuotaTracker:',
      '    def record_usage(self, n):',
      '        return n',
      '',
      'MODULE_LIMIT = 100',
    ), [['_internal_helper', 1, 2, false], ['calculate_quota', 4, 6, true], ['QuotaTracker', 8, 10, true], ['record_usage', 9, 10, true]]],
    ['Python signatures over several lines', 'app/multi.py', lines(
      'def calculate_multiline(',
      '    user_id: int,',
      '    limit: int = 10,',
      ') -> int:',
      '    return user_id + limit',
      '',
      'class Service:',
      '    def process_batch(',
      '        self,',
      '        items: list,',
      '    ) -> bool:',
      '        return bool(items)',
    ), [['calculate_multiline', 1, 5, true], ['Service', 7, 12, true], ['process_batch', 8, 12, true]]],
    ['Go', 'billing/ledger.go', lines(
      'package billing',
      '',
      'type LedgerStore struct {',
      '  id string',
      '}',
      '',
      'func (s *LedgerStore) ReconcileBatch(n int) error {',
      '  return nil',
      '}',
      '',
      'func helperLocal() {}',
    ), [['LedgerStore', 3, 5, true], ['ReconcileBatch', 7, 9, true], ['helperLocal', 11, 11, false]]],
  ]) assert.deepEqual(extractSymbols(file, source.trimEnd()).map(s => [s.name, s.line, s.endLine, s.shared]), expected, label);
});

test('findTouchedSymbols maps a hunk to the symbol around it, and otherwise to a line reference without its code', () => {
  const symbols = extractSymbols('src/adjacent.mjs', [
    'export function firstFn() { return 1; }',
    'export function survivingBlock() {',
    '  const x = 1;',
    '  return x;',
    '}',
    'const flag = true;',
  ].join('\n'));
  // Built at run time, so that the secret scan does not take this file for a leak.
  const credential = `const ${['api', 'key'].join('_')} = ${JSON.stringify(['private', 'token', '99999'].join('-'))}`;
  const added = (start, end, header = '') => ({ start, end, count: end - start + 1, isDeletion: false, header });
  const deleted = start => ({ start, end: start, count: 0, isDeletion: true, header: '' });
  for (const [label, hunk, names, fallbacks] of [
    ['inside a function', added(4, 4), ['survivingBlock'], []],
    ['a top-level line', added(6, 6), [], ['L6']],
    ['a config header', added(14, 16, '[section "auth"]'), [], ['L14-16']],
    ['a header with a credential', added(20, 20, credential), [], ['L20']],
    ['a header that declares a function', added(30, 32, 'export async function handleWebhook(req)'), [], ['L30-32 (handleWebhook)']],
    ['a deletion after a surviving function', deleted(1), [], ['deleted after L1']],
    ['a deletion at the top', deleted(0), [], ['deleted at top of file']],
    ['a deletion inside a function', deleted(3), ['survivingBlock'], []],
  ]) {
    const touched = findTouchedSymbols(symbols, [hunk]);
    assert.deepEqual([touched.symbols.map(s => s.name), touched.fallbacks], [names, fallbacks], label);
  }
});

test('parseDiffHunks ignores in-hunk ---/+++ lines, decodes C-quoted paths, and strips secret hunk headers', () => {
  const credential = `const ${['api', 'key'].join('_')} = ${JSON.stringify(['never', 'leak', 'this', 'value'].join('-'))}`;
  const hunks = parseDiffHunks([
    'diff --git a/src/my file.mjs b/src/my file.mjs',
    '--- a/src/my file.mjs\t',
    '+++ b/src/my file.mjs\t',
    `@@ -1,2 +1,2 @@ ${credential}`,
    '--- a/fake.mjs',
    '-const a = 1;',
    '+++ b/fake-hijack.mjs',
    '+const a = 2;',
    '@@ -10,0 +12,1 @@ export function demo()',
    '+const c = 4;',
    'diff --git "a/src/q\\"t\\tb\\\\f.mjs" "b/src/q\\"t\\tb\\\\f.mjs"',
    '--- "a/src/q\\"t\\tb\\\\f.mjs"',
    '+++ "b/src/q\\"t\\tb\\\\f.mjs"',
    '@@ -1,1 +1,0 @@',
    '-old line',
  ].join('\n'));
  assert.deepEqual([...hunks].map(([file, list]) => [file, list.map(h => [h.start, h.isDeletion, h.header])]), [
    ['src/my file.mjs', [[1, false, ''], [12, false, 'demo']]],
    ['src/q"t\tb\\f.mjs', [[1, true, '']]],
  ]);
});

test('buildContextIndex indexes changed symbols, bounded direct callers, and matching tests without code bodies or quarantined files', (t) => {
  const { repo, commit } = setup(t);
  const billing = (...guard) => lines('export function computeInvoiceTotal(lines) {', ...guard, '  return lines.reduce((a, b) => a + b, 0);', '}', 'export function run() {', `  return ${guard.length + 1};`, '}');
  // Ten callers, two more than the cap, each with an import and a comment that name the function too.
  const callers = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`src/caller-${String(i + 1).padStart(2, '0')}.mjs`, lines(
    'import {',
    '  computeInvoiceTotal,',
    '  run,',
    "} from './billing.mjs';",
    '// computeInvoiceTotal is documented here',
    `export const SECRET_SENTINEL_${i} = 'DO_NOT_EMIT_CODE_BODY_${i}';`,
    `export function handle${i}(xs) { return computeInvoiceTotal(xs) + run(); }`,
  )]));
  const usesTotal = "import { computeInvoiceTotal } from '../src/billing.mjs';\ncomputeInvoiceTotal([1]);\n";
  const base = commit({
    'AGENTS.md': '# Secret rule mentioning computeInvoiceTotal\n',
    'src/billing.mjs': billing(),
    ...callers,
    'tests/billing.test.mjs': usesTotal,
    'tests/checkout-flow.test.mjs': usesTotal,
    'tests/unrelated.test.mjs': 'export const ok = true;\n',
  });
  commit({ 'src/billing.mjs': billing('  if (!Array.isArray(lines)) return 0;') });
  quarantineInstructions(repo);
  const build = options => buildContextIndex({ worktree: repo, range: `${base}...HEAD`, changedFiles: ['src/billing.mjs'], ...options });

  const { text, truncated } = build();
  assert.equal(truncated, false);
  // Related tests match by file name or by a use of the symbol.
  for (const part of ['src/billing.mjs', 'computeInvoiceTotal', 'src/caller-01.mjs:7', '(+2 more)', 'tests/billing.test.mjs', 'tests/checkout-flow.test.mjs']) assert.ok(text.includes(part), `${part} in:\n${text}`);
  for (const [part, why] of [
    ['- `run`', 'too generic a name to look up'],
    ['src/caller-01.mjs:2', 'an import'],
    ['src/caller-01.mjs:5', 'a comment'],
    ['DO_NOT_EMIT_CODE_BODY', 'code'],
    ['AGENTS.md', 'quarantined'],
    ['tests/unrelated.test.mjs', 'unrelated'],
  ]) assert.equal(text.includes(part), false, why);

  const capped = build({ maxBytes: 260 });
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(capped.text, 'utf8') <= 260, capped.text);
  assert.match(capped.text, /truncated/i);
});

test('buildContextIndex lists real calls before strings and references, and never leaks a secret hunk header or reads outside the checkout', (t) => {
  const { dir, repo, commit } = setup(t);
  fs.mkdirSync(path.join(dir, 'outside'));
  fs.writeFileSync(path.join(dir, 'outside', 'secret.mjs'), 'export function secretFn() { return 1; }\n');
  fs.symlinkSync(path.join(dir, 'outside'), path.join(repo, 'linked-dir'));
  const secret = ['private', 'header', 'sentinel', 'xyz'].join('-');
  // Git shows the line with the credential as the header of the second hunk.
  const core = (result, last) => lines(
    'export function computeTotalPrice(x) {', `  return ${result};`, '}',
    `const ${['api', 'key'].join('_')} = ${JSON.stringify(secret)};`,
    'const pad1 = 1;', 'const pad2 = 2;', 'const pad3 = 3;', 'const pad4 = 4;', `const pad5 = ${last};`,
  );
  const base = commit({
    'src/core.mjs': core('x', 5),
    'src/caller:v1.mjs': lines(
      "import { computeTotalPrice } from './core.mjs';",
      ...Array.from({ length: 10 }, (_, i) => `const label${i} = 'computeTotalPrice'; // computeTotalPrice`),
      ...Array.from({ length: 10 }, (_, i) => `export const ref${i} = computeTotalPrice;`),
      'export const realResult = computeTotalPrice(5);',
    ),
  });
  const head = commit({ 'src/core.mjs': core('x + 1', 99) });

  const { text } = buildContextIndex({ worktree: repo, range: `${base}..${head}`, changedFiles: ['src/core.mjs', 'linked-dir/secret.mjs', '../outside/secret.mjs'] });
  assert.equal(text.includes(secret), false, 'credential-shaped hunk header must never leak into context-index');
  assert.ok(text.includes('src/caller:v1.mjs:22'), 'real call site must not be displaced by string literals or non-call references');
  assert.equal(text.includes('src/caller:v1.mjs:2,'), false, 'string literal lines must not appear as callers');
  assert.ok(text.includes('(+3 more)'), 'overflow count must include only non-string/non-comment code matches');
  assert.equal(text.includes('secretFn'), false, 'symlinked ancestor and traversal paths must never be read');
});

test('buildContextIndex marks diff unavailable on git failure, parses newline filenames cleanly without root misattribution, and honors precollected trackedFiles', (t) => {
  const { repo, commit } = setup(t);
  const base = commit({
    'src/core.mjs': 'export function computeQuota(x) {\n  return x;\n}\n',
    // The name of this decoy is what follows the newline in the name of the real caller.
    'other.mjs': 'export const decoy = 1;\n',
    'src/prefix\nother.mjs': 'export const hit = computeQuota(7);\n',
    'tests/core.test.mjs': 'export const t = 1;\n',
  });
  const head = commit({ 'src/core.mjs': 'export function computeQuota(x) {\n  return x + 1;\n}\n' });
  const build = (range, trackedFiles) => buildContextIndex({ worktree: repo, range, changedFiles: ['src/core.mjs'], trackedFiles }).text;

  const text = build(`${base}..${head}`, ['src/core.mjs', 'other.mjs', 'src/prefix\nother.mjs', 'tests/core.test.mjs']);
  assert.ok(text.includes('src/prefix\\nother.mjs:1'), 'newline filename must be parsed and escaped cleanly');
  assert.equal(/(?:^|\s)other\.mjs:1\b/.test(text), false, 'newline filename must never be misattributed to root other.mjs');
  assert.ok(text.includes('tests/core.test.mjs (name match)'), 'trackedFiles stem match must be discovered');

  const failed = build('nonexistent-ref-aaa..nonexistent-ref-bbb', ['src/core.mjs']);
  assert.ok(failed.includes('src/core.mjs: diff unavailable'), 'failed git diff must be marked unavailable');
  assert.equal(failed.includes('(no hunks)'), false, 'failed git diff must never masquerade as (no hunks)');
});
