import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'skills', 'cross-agent-review', 'scripts', 'debate.mjs');

function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
}

function commitAll(dir, msg) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

test('reviewContextIndexEnabled defaults on, validates config.json options, honors env override, and is preserved by setup.mjs', async () => {
  const { readSettings, reviewContextIndexEnabled } = await import('../skills/cross-agent-review/scripts/lib/common.mjs');
  const { applyReviewerPairs } = await import('../skills/cross-agent-review/scripts/setup.mjs');
  const dir = makeTmp('debate-ctx-settings-');
  const xdg = path.join(dir, 'xdg');
  const cfgFile = path.join(xdg, 'cross-agent-review', 'config.json');
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const writeCfg = (doc) => { fs.mkdirSync(path.dirname(cfgFile), { recursive: true }); fs.writeFileSync(cfgFile, JSON.stringify(doc)); };
  try {
    process.env.XDG_CONFIG_HOME = xdg;
    assert.equal(reviewContextIndexEnabled(dir, {}), true);
    assert.equal(reviewContextIndexEnabled(dir, { DEBATE_REVIEW_CONTEXT_INDEX: '' }), true);
    assert.equal(reviewContextIndexEnabled(dir, { DEBATE_REVIEW_CONTEXT_INDEX: '0' }), false);
    assert.equal(reviewContextIndexEnabled(dir, { DEBATE_REVIEW_CONTEXT_INDEX: 'false' }), false);
    assert.equal(reviewContextIndexEnabled(dir, { DEBATE_REVIEW_CONTEXT_INDEX: '1' }), true);
    assert.equal(reviewContextIndexEnabled(dir, { DEBATE_REVIEW_CONTEXT_INDEX: 'true' }), true);
    assert.throws(() => reviewContextIndexEnabled(dir, { DEBATE_REVIEW_CONTEXT_INDEX: 'yes' }), /DEBATE_REVIEW_CONTEXT_INDEX/);

    writeCfg({ version: 'cross-agent-review.config.v1', options: { reviewContextIndex: false } });
    assert.equal(readSettings().reviewContextIndex, false);
    assert.equal(reviewContextIndexEnabled(dir, {}), false);
    assert.equal(reviewContextIndexEnabled(dir, { DEBATE_REVIEW_CONTEXT_INDEX: '1' }), true);

    writeCfg({ version: 'cross-agent-review.config.v1', options: { reviewContextIndex: 'yes' } });
    assert.throws(() => readSettings(), /options\.reviewContextIndex must be a boolean/);

    const updated = applyReviewerPairs(
      { version: 'cross-agent-review.config.v1', options: { reviewContextIndex: false } },
      { planPair: [{ cli: 'claude' }, { cli: 'codex' }], codePair: [{ cli: 'claude' }, { cli: 'codex' }], custom: true },
    );
    assert.equal(updated.options.reviewContextIndex, false);
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('extractSymbols and findTouchedSymbols handle JS/TS, Python, Go, and hunk-header fallback accurately', async () => {
  const { extractSymbols, findTouchedSymbols } = await import('../skills/cross-agent-review/scripts/lib/context-index.mjs');

  const jsCode = [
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
  ].join('\n');
  const jsSyms = extractSymbols('src/score.mjs', jsCode);
  assert.deepEqual(
    jsSyms.map(s => [s.name, s.line, s.endLine, s.shared]),
    [
      ['computeScore', 1, 5, true],
      ['formatBadge', 9, 11, true],
      ['ScoreCache', 13, 17, true],
      ['refreshEntry', 14, 16, true],
      ['parseOptions', 19, 25, true],
    ],
  );
  // Hunk inside computeScore matches computeScore; hunk on top-level line 7 does NOT falsely match computeScore
  const touchedInside = findTouchedSymbols(jsSyms, [{ start: 3, end: 3, header: 'export function computeScore(items) {' }]);
  assert.deepEqual(touchedInside.symbols.map(s => s.name), ['computeScore']);
  const touchedTop = findTouchedSymbols(jsSyms, [{ start: 7, end: 7, header: '' }]);
  assert.deepEqual(touchedTop.symbols, []);
  assert.deepEqual(touchedTop.fallbacks, ['L7']);

  const pyCode = [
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
  ].join('\n');
  const pySyms = extractSymbols('app/quota.py', pyCode);
  assert.deepEqual(
    pySyms.map(s => [s.name, s.line, s.endLine, s.shared]),
    [
      ['_internal_helper', 1, 2, false],
      ['calculate_quota', 4, 6, true],
      ['QuotaTracker', 8, 10, true],
      ['record_usage', 9, 10, true],
    ],
  );
  const pyTop = findTouchedSymbols(pySyms, [{ start: 12, end: 12, header: '' }]);
  assert.deepEqual(pyTop.symbols, []);
  assert.deepEqual(pyTop.fallbacks, ['L12']);

  const goCode = [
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
  ].join('\n');
  const goSyms = extractSymbols('billing/ledger.go', goCode);
  assert.deepEqual(
    goSyms.map(s => [s.name, s.shared]),
    [
      ['LedgerStore', true],
      ['ReconcileBatch', true],
      ['helperLocal', false],
    ],
  );

  // Unmatched hunks keep only allowlisted declaration identifiers and drop raw code/config/secret headers
  const credVar = ['api', 'key'].join('_');
  const credVal = ['private', 'token', '99999'].join('-');
  const cfgTouched = findTouchedSymbols([], [
    { start: 14, end: 16, header: '[section "auth"]' },
    { start: 20, end: 20, header: `const ${credVar} = ${JSON.stringify(credVal)}` },
    { start: 30, end: 32, header: 'export async function handleWebhook(req)' },
  ]);
  assert.deepEqual(cfgTouched.symbols, []);
  assert.deepEqual(cfgTouched.fallbacks, ['L14-16', 'L20', 'L30-32 (handleWebhook)']);

  // Expression-bodied JS arrows (both bare-param and parenthesized) do not absorb adjacent declarations
  const arrowCode = [
    'const calculate = x => x + 1;',
    'const marker = (a) => "ok"',
    'function unrelated() {',
    '  return 2;',
    '}',
  ].join('\n');
  const arrowSyms = extractSymbols('src/arrows.mjs', arrowCode);
  assert.deepEqual(
    arrowSyms.map(s => [s.name, s.line, s.endLine]),
    [
      ['calculate', 1, 1],
      ['marker', 2, 2],
      ['unrelated', 3, 5],
    ],
  );
  const touchedUnrelated = findTouchedSymbols(arrowSyms, [{ start: 4, end: 4, count: 1, isDeletion: false, header: '' }]);
  assert.deepEqual(touchedUnrelated.symbols.map(s => s.name), ['unrelated']);

  // Deletion-only hunks (+N,0) do not mark preceding surviving symbols or emit L0
  const adjacentCode = [
    'export function firstFn() { return 1; }',
    'export function survivingBlock() {',
    '  const x = 1;',
    '  return x;',
    '}',
  ].join('\n');
  const adjSyms = extractSymbols('src/adj.mjs', adjacentCode);
  const delAfterFirst = findTouchedSymbols(adjSyms, [{ start: 1, end: 1, count: 0, isDeletion: true, header: '' }]);
  assert.deepEqual(delAfterFirst.symbols, []);
  assert.deepEqual(delAfterFirst.fallbacks, ['deleted after L1']);
  const delTop = findTouchedSymbols(adjSyms, [{ start: 0, end: 0, count: 0, isDeletion: true, header: '' }]);
  assert.deepEqual(delTop.symbols, []);
  assert.deepEqual(delTop.fallbacks, ['deleted at top of file']);
  const delInside = findTouchedSymbols(adjSyms, [{ start: 3, end: 3, count: 0, isDeletion: true, header: '' }]);
  assert.deepEqual(delInside.symbols.map(s => s.name), ['survivingBlock']);

  // Python multiline signatures (both top-level functions and class methods) include their body lines
  const pyMultiline = [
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
  ].join('\n');
  const pyMultiSyms = extractSymbols('app/multi.py', pyMultiline);
  assert.deepEqual(
    pyMultiSyms.map(s => [s.name, s.line, s.endLine]),
    [
      ['calculate_multiline', 1, 5],
      ['Service', 7, 12],
      ['process_batch', 8, 12],
    ],
  );
  assert.deepEqual(
    findTouchedSymbols(pyMultiSyms, [{ start: 5, end: 5, count: 1, isDeletion: false, header: '' }]).symbols.map(s => s.name),
    ['calculate_multiline'],
  );

  // Multiline ternary expression-bodied arrow spans all continuation lines
  const ternaryArrow = [
    "const family = (cli, id) => cli === 'claude'",
    "  ? (id.match(/a/)?.[1] || id)",
    "  : (id.match(/b/)?.[1] || id);",
    'function afterFamily() {',
    '  return 1;',
    '}',
  ].join('\n');
  const ternarySyms = extractSymbols('src/catalog.mjs', ternaryArrow);
  assert.deepEqual(
    ternarySyms.map(s => [s.name, s.line, s.endLine]),
    [
      ['family', 1, 3],
      ['afterFamily', 4, 6],
    ],
  );
});

test('buildContextIndex indexes changed symbols, bounded direct callers, and matching tests without code bodies or quarantined files', async () => {
  const { buildContextIndex } = await import('../skills/cross-agent-review/scripts/lib/context-index.mjs');
  const { quarantineInstructions } = await import('../skills/cross-agent-review/scripts/review.mjs');
  const dir = makeTmp('debate-ctx-idx-');
  try {
    const repo = path.join(dir, 'repo');
    initRepo(repo);

    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Secret rule mentioning computeInvoiceTotal\n');
    fs.writeFileSync(path.join(repo, 'src', 'billing.mjs'), [
      'export function computeInvoiceTotal(lines) {',
      '  return lines.reduce((a, b) => a + b, 0);',
      '}',
      'export function run() {',
      '  return 1;',
      '}',
    ].join('\n') + '\n');
    // Multiple callers (10 callers to verify cap = 8 + overflow) plus comment and import lines
    for (let i = 1; i <= 10; i++) {
      fs.writeFileSync(path.join(repo, 'src', `caller-${String(i).padStart(2, '0')}.mjs`), [
        'import {',
        '  computeInvoiceTotal,',
        '  run,',
        "} from './billing.mjs';",
        '// computeInvoiceTotal is documented here',
        `export const SECRET_SENTINEL_${i} = 'DO_NOT_EMIT_CODE_BODY_${i}';`,
        `export function handle${i}(xs) { return computeInvoiceTotal(xs) + run(); }`,
      ].join('\n') + '\n');
    }
    fs.writeFileSync(path.join(repo, 'tests', 'billing.test.mjs'), "import { computeInvoiceTotal } from '../src/billing.mjs';\ncomputeInvoiceTotal([1]);\n");
    fs.writeFileSync(path.join(repo, 'tests', 'checkout-flow.test.mjs'), "import { computeInvoiceTotal } from '../src/billing.mjs';\ncomputeInvoiceTotal([2]);\n");
    fs.writeFileSync(path.join(repo, 'tests', 'unrelated.test.mjs'), 'export const ok = true;\n');

    const baseSha = commitAll(repo, 'base');

    // Modify computeInvoiceTotal and generic run()
    fs.writeFileSync(path.join(repo, 'src', 'billing.mjs'), [
      'export function computeInvoiceTotal(lines) {',
      '  if (!Array.isArray(lines)) return 0;',
      '  return lines.reduce((a, b) => a + b, 0);',
      '}',
      'export function run() {',
      '  return 2;',
      '}',
    ].join('\n') + '\n');
    commitAll(repo, 'guard lines');

    // Quarantine instruction files just like review.mjs does
    quarantineInstructions(repo);

    const res = buildContextIndex({
      worktree: repo,
      range: `${baseSha}...HEAD`,
      changedFiles: ['src/billing.mjs'],
    });

    assert.equal(res.truncated, false);
    assert.ok(res.text.includes('src/billing.mjs'));
    assert.ok(res.text.includes('computeInvoiceTotal'));
    // Generic symbol `run` must NOT be queried for callers
    assert.equal(res.text.includes('- `run`'), false, 'generic symbol name must be skipped for caller lookup');
    // Caller cap (8) + overflow notice, excluding multi-line import (L2) and comment (L5), pointing to L7
    assert.ok(res.text.includes('src/caller-01.mjs:7'));
    assert.equal(res.text.includes('src/caller-01.mjs:2'), false, 'multi-line import continuation must be excluded from callers');
    assert.equal(res.text.includes('src/caller-01.mjs:5'), false, 'comment line must be excluded from callers');
    assert.ok(res.text.includes('(+2 more)'), `expected (+2 more) caller cap notice:\n${res.text}`);
    // Never emit code bodies or quarantined instruction files
    assert.equal(res.text.includes('DO_NOT_EMIT_CODE_BODY'), false, 'must never emit raw code line bodies');
    assert.equal(res.text.includes('AGENTS.md'), false, 'quarantined AGENTS.md must never appear');
    // Related test files matched by stem AND symbol reference (excluding unrelated.test.mjs)
    assert.ok(res.text.includes('tests/billing.test.mjs'));
    assert.ok(res.text.includes('tests/checkout-flow.test.mjs'));
    assert.equal(res.text.includes('tests/unrelated.test.mjs'), false);

    // Tight byte cap truncates cleanly within maxBytes
    const capped = buildContextIndex({
      worktree: repo,
      range: `${baseSha}...HEAD`,
      changedFiles: ['src/billing.mjs'],
      maxBytes: 260,
    });
    assert.equal(capped.truncated, true);
    assert.ok(Buffer.byteLength(capped.text, 'utf8') <= 260, `capped text exceeded maxBytes: ${Buffer.byteLength(capped.text, 'utf8')}`);
    assert.match(capped.text, /truncated/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildBrief accepts optional CONTEXT_INDEX across main, debate, and final while keeping omitted briefs unchanged', async () => {
  const { buildBrief } = await import('../skills/cross-agent-review/scripts/lib/briefs.mjs');
  const base = {
    BASE: 'base-sha', HEAD: 'head-sha', PR_TITLE: 't', PR_BODY: 'b', SPEC: 'none',
    STANDARDS: 'none', FINDINGS_JSON: '{"findings":[]}', DEBATE_JSON: '{"verdicts":[],"new_findings":[]}',
  };
  const sentinel = '- Precomputed context index: `.debate-review/context-index.txt` (literal {{HEAD}}).';
  for (const role of ['main', 'debate', 'final']) {
    const plain = buildBrief(role, base);
    const withCtx = buildBrief(role, { ...base, CONTEXT_INDEX: sentinel });
    assert.equal(plain.includes('context-index.txt'), false, `${role} without CONTEXT_INDEX must stay unchanged`);
    assert.ok(withCtx.includes(sentinel), `${role} must include literal CONTEXT_INDEX without re-expanding {{HEAD}}`);
  }
});

test('E2E: review --local creates and shares .debate-review/context-index.txt across main, debate, and final only when enabled', () => {
  const dir = makeTmp('debate-ctx-e2e-');
  try {
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'tax.mjs'), 'export function calculateVatRate(amount) {\n  return amount * 0.2;\n}\n');
    fs.writeFileSync(path.join(repo, 'src', 'checkout.mjs'), "import { calculateVatRate } from './tax.mjs';\nexport function price(x) { return calculateVatRate(x); }\n");
    fs.writeFileSync(path.join(repo, 'tests', 'tax.test.mjs'), "import { calculateVatRate } from '../src/tax.mjs';\ncalculateVatRate(10);\n");
    const baseSha = commitAll(repo, 'base');

    fs.writeFileSync(path.join(repo, 'src', 'tax.mjs'), 'export function calculateVatRate(amount) {\n  if (amount < 0) return 0;\n  return amount * 0.2;\n}\n');
    commitAll(repo, 'guard negative amount');

    const binDir = path.join(dir, 'bin');
    const homeDir = path.join(dir, 'home');
    const xdgDir = path.join(dir, 'xdg');
    const captureFile = path.join(dir, 'captures.jsonl');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(xdgDir, 'cross-agent-review'), { recursive: true });
    fs.writeFileSync(path.join(xdgDir, 'cross-agent-review', 'config.json'), JSON.stringify({
      version: 'cross-agent-review.config.v1',
      lead: { cli: 'codex', model: 'stub-codex' },
      challenger: { cli: 'codex', model: 'stub-codex' },
    }));

    const stubCodex = path.join(binDir, 'codex');
    fs.writeFileSync(stubCodex, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
const outIdx = args.indexOf('-o');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const cdIdx = args.indexOf('--cd');
const cwd = cdIdx >= 0 ? args[cdIdx + 1] : process.cwd();
const brief = fs.readFileSync(0, 'utf8');
const ctxPath = path.join(cwd, '.debate-review', 'context-index.txt');
const hasCtxFile = fs.existsSync(ctxPath);
const ctxText = hasCtxFile ? fs.readFileSync(ctxPath, 'utf8') : null;
let role = 'main';
if (brief.includes('debate-review.final.v1')) role = 'final';
else if (brief.includes('debate-review.debate.v1')) role = 'debate';
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ role, hasCtxFile, ctxText, brief }) + '\\n');
let reply;
if (role === 'main') {
  reply = {
    schema: 'debate-review.findings.v1', head: 'HEAD', verdict: 'needs-attention', summary: 'One finding.',
    findings: [{ id: 'F1', severity: 'blocking', axis: 'correctness', confidence: 0.9, file: 'src/tax.mjs', line_start: 2, line_end: 2, claim: 'Negative amount returns 0.', evidence: 'src/tax.mjs:2', recommendation: 'Throw error.' }],
  };
} else if (role === 'debate') {
  reply = {
    schema: 'debate-review.debate.v1', head: 'HEAD', summary: 'Challenged.',
    verdicts: [{ id: 'F1', verdict: 'refute', reason: 'Intentional clamp.', evidence: 'src/tax.mjs:2' }],
    new_findings: [],
  };
} else {
  reply = {
    schema: 'debate-review.final.v1', head: 'HEAD', verdict: 'approve', summary: 'Withdrawn.',
    findings: [{ id: 'F1', status: 'withdrawn', severity: 'blocking', file: 'src/tax.mjs', line_start: 2, line_end: 2, claim: 'Negative amount returns 0.', evidence: 'src/tax.mjs:2', recommendation: 'Throw error.', debate_note: 'Intentional guard.' }],
  };
}
if (outFile) fs.writeFileSync(outFile, '\`\`\`json\\n' + JSON.stringify(reply) + '\\n\`\`\`\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-' + role }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } }));
`, { mode: 0o755 });

    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      DEBATE_HOME: homeDir,
      XDG_CONFIG_HOME: xdgDir,
      HOME: dir,
      DEBATE_CODEX_ISOLATE: '0',
    };
    delete baseEnv.DEBATE_REVIEW_CONTEXT_INDEX;

    // 1. Default ON: .debate-review/context-index.txt created, inlined, and shared across main/debate/final
    const outOn = path.join(dir, 'out-on');
    const rOn = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--out-dir', outOn], {
      encoding: 'utf8',
      env: baseEnv,
    });
    assert.equal(rOn.status, 0, rOn.stdout + rOn.stderr);
    const capsOn = fs.readFileSync(captureFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(capsOn.length, 3);
    for (const c of capsOn) {
      assert.equal(c.hasCtxFile, true, `${c.role} must see .debate-review/context-index.txt on disk`);
      assert.ok(c.ctxText.includes('calculateVatRate'));
      assert.ok(c.ctxText.includes('src/checkout.mjs:2'));
      assert.ok(c.ctxText.includes('tests/tax.test.mjs'));
      assert.ok(c.brief.includes('.debate-review/context-index.txt'), `${c.role} brief must reference context-index.txt`);
      assert.ok(c.brief.includes('src/checkout.mjs:2'), `${c.role} brief must inline context-index.txt when within cap`);
    }
    const runOn = JSON.parse(fs.readFileSync(path.join(outOn, 'run.json'), 'utf8'));
    assert.equal(runOn.contextIndex.enabled, true);
    assert.ok(runOn.contextIndex.bytes > 0);
    assert.equal(runOn.contextIndex.symbols >= 1, true);
    assert.equal(runOn.contextIndex.callers >= 1, true);
    assert.equal(runOn.contextIndex.testFiles >= 1, true);

    // 2. Explicit OFF via DEBATE_REVIEW_CONTEXT_INDEX=0: no context-index.txt created, briefs unchanged
    fs.writeFileSync(captureFile, '');
    const outOff = path.join(dir, 'out-off');
    const rOff = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--out-dir', outOff], {
      encoding: 'utf8',
      env: { ...baseEnv, DEBATE_REVIEW_CONTEXT_INDEX: '0' },
    });
    assert.equal(rOff.status, 0, rOff.stdout + rOff.stderr);
    const capsOff = fs.readFileSync(captureFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(capsOff.length, 3);
    assert.ok(capsOff.every(c => c.hasCtxFile === false && !c.brief.includes('context-index.txt')));
    const runOff = JSON.parse(fs.readFileSync(path.join(outOff, 'run.json'), 'utf8'));
    assert.equal(runOff.contextIndex, undefined);

    // 3. Default ON with DEBATE_INLINE_INPUT_BYTES=0: file still written to disk and referenced in brief
    fs.writeFileSync(captureFile, '');
    const outNoInline = path.join(dir, 'out-no-inline');
    const rNoInline = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--out-dir', outNoInline], {
      encoding: 'utf8',
      env: { ...baseEnv, DEBATE_INLINE_INPUT_BYTES: '0' },
    });
    assert.equal(rNoInline.status, 0, rNoInline.stdout + rNoInline.stderr);
    const capsNoInline = fs.readFileSync(captureFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(capsNoInline.every(c => c.hasCtxFile === true && c.brief.includes('.debate-review/context-index.txt') && !c.brief.includes('## Inlined Inputs')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inlineOpencodeEnabled defaults off, honors 0/false/1/true, and skips OpenCode inlining while keeping Codex inlining and disk context-index', async () => {
  const { inlineOpencodeEnabled } = await import('../skills/cross-agent-review/scripts/review.mjs');
  assert.equal(inlineOpencodeEnabled({}), false);
  assert.equal(inlineOpencodeEnabled({ DEBATE_INLINE_OPENCODE: '' }), false);
  assert.equal(inlineOpencodeEnabled({ DEBATE_INLINE_OPENCODE: '1' }), true);
  assert.equal(inlineOpencodeEnabled({ DEBATE_INLINE_OPENCODE: 'true' }), true);
  assert.equal(inlineOpencodeEnabled({ DEBATE_INLINE_OPENCODE: '0' }), false);
  assert.equal(inlineOpencodeEnabled({ DEBATE_INLINE_OPENCODE: 'false' }), false);
  assert.throws(() => inlineOpencodeEnabled({ DEBATE_INLINE_OPENCODE: 'maybe' }), /DEBATE_INLINE_OPENCODE/);

  const dir = makeTmp('debate-oc-inline-');
  try {
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'tax.mjs'), 'export function calculateVatRate(amount) {\n  return amount * 0.2;\n}\n');
    const baseSha = commitAll(repo, 'base');
    fs.writeFileSync(path.join(repo, 'src', 'tax.mjs'), 'export function calculateVatRate(amount) {\n  if (amount < 0) return 0;\n  return amount * 0.2;\n}\n');
    commitAll(repo, 'guard');

    const binDir = path.join(dir, 'bin');
    const homeDir = path.join(dir, 'home');
    const xdgDir = path.join(dir, 'xdg');
    const captureFile = path.join(dir, 'oc-captures.jsonl');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(xdgDir, 'cross-agent-review'), { recursive: true });
    fs.writeFileSync(path.join(xdgDir, 'cross-agent-review', 'config.json'), JSON.stringify({
      version: 'cross-agent-review.config.v1',
      lead: { cli: 'codex', model: 'stub-codex' },
      challenger: { cli: 'opencode', model: 'stub/model' },
    }));

    fs.writeFileSync(path.join(binDir, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
const outFile = args[args.indexOf('-o') + 1];
const brief = fs.readFileSync(0, 'utf8');
const role = brief.includes('debate-review.final.v1') ? 'final' : 'main';
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ tool: 'codex', role, brief }) + '\\n');
const reply = role === 'main'
  ? { schema: 'debate-review.findings.v1', head: 'HEAD', verdict: 'approve', summary: 'Clean.', findings: [] }
  : { schema: 'debate-review.final.v1', head: 'HEAD', verdict: 'approve', summary: 'Clean.', findings: [] };
fs.writeFileSync(outFile, '\`\`\`json\\n' + JSON.stringify(reply) + '\\n\`\`\`\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-1' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }));
`, { mode: 0o755 });

    fs.writeFileSync(path.join(binDir, 'opencode'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.17.13'); process.exit(0); }
const brief = fs.readFileSync(0, 'utf8');
const hasCtxFile = fs.existsSync(path.join(process.cwd(), '.debate-review', 'context-index.txt'));
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ tool: 'opencode', role: 'debate', hasCtxFile, brief }) + '\\n');
const reply = { schema: 'debate-review.debate.v1', head: 'HEAD', summary: 'Clean.', verdicts: [], new_findings: [] };
console.log(JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { id: 'p1', type: 'text', text: '\`\`\`json\\n' + JSON.stringify(reply) + '\\n\`\`\`\\n' } }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses_1', part: { tokens: { input: 50, output: 10 }, cost: 0.01 } }));
`, { mode: 0o755 });

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      DEBATE_HOME: homeDir,
      XDG_CONFIG_HOME: xdgDir,
      HOME: dir,
      DEBATE_CODEX_ISOLATE: '0',
    };
    delete env.DEBATE_REVIEW_CONTEXT_INDEX;
    delete env.DEBATE_INLINE_OPENCODE;
    const outDir = path.join(dir, 'out');
    const res = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--out-dir', outDir], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const caps = fs.readFileSync(captureFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const mainCap = caps.find(c => c.role === 'main');
    const debateCap = caps.find(c => c.role === 'debate');
    assert.ok(mainCap.brief.includes('## Inlined Inputs'), 'Codex main must still inline diff and context-index');
    assert.ok(mainCap.brief.includes('calculateVatRate'), 'Codex main must inline context-index content');
    assert.equal(debateCap.hasCtxFile, true, 'OpenCode debate must still have .debate-review/context-index.txt on disk');
    assert.ok(debateCap.brief.includes('.debate-review/context-index.txt'), 'OpenCode debate must still receive context-index pointer');
    assert.equal(debateCap.brief.includes('## Inlined Inputs'), false, 'default off inlineOpencode must skip brief inlining for uncached OpenCode');
    const runLog = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
    assert.equal(runLog.inlinedInputs.inlineOpencode, false);
    assert.ok(runLog.inlinedInputs.main.totalBytes > 0);
    assert.equal(runLog.inlinedInputs.debate.totalBytes, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseDiffHunks ignores in-hunk ---/+++ lines, decodes C-quoted paths, strips secret hunk headers, and prioritizes real callers over strings/refs', async () => {
  const { parseDiffHunks, buildContextIndex } = await import('../skills/cross-agent-review/scripts/lib/context-index.mjs');

  const headerVar = ['api', 'key'].join('_');
  const headerVal = ['never', 'leak', 'this', 'value'].join('-');
  const trickyDiff = [
    'diff --git a/src/my file.mjs b/src/my file.mjs',
    '--- a/src/my file.mjs\t',
    '+++ b/src/my file.mjs\t',
    `@@ -1,2 +1,2 @@ const ${headerVar} = ${JSON.stringify(headerVal)}`,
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
  ].join('\n');
  const hunks = parseDiffHunks(trickyDiff);
  assert.deepEqual([...hunks.keys()], ['src/my file.mjs', 'src/q"t\tb\\f.mjs']);
  assert.equal(hunks.get('src/my file.mjs').length, 2);
  assert.equal(hunks.get('src/my file.mjs')[0].header, '');
  assert.equal(hunks.get('src/my file.mjs')[1].start, 12);
  assert.equal(hunks.get('src/my file.mjs')[1].header, 'demo');
  assert.equal(hunks.get('src/q"t\tb\\f.mjs')[0].isDeletion, true);

  const dir = makeTmp('debate-ctx-hardening-');
  try {
    const repo = path.join(dir, 'repo');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.mjs'), 'export function secretFn() { return 1; }\n');
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const repoHeaderVal = ['private', 'header', 'sentinel', 'xyz'].join('-');
    fs.writeFileSync(path.join(repo, 'src', 'core.mjs'), [
      'export function computeTotalPrice(x) {',
      '  return x;',
      '}',
      `const ${headerVar} = ${JSON.stringify(repoHeaderVal)};`,
      'const pad1 = 1;',
      'const pad2 = 2;',
      'const pad3 = 3;',
      'const pad4 = 4;',
      'const pad5 = 5;',
    ].join('\n') + '\n');
    // 10 string/comment lines + 10 non-call identifier refs BEFORE the real invocation
    const noiseLines = [
      "import { computeTotalPrice } from './core.mjs';",
      ...Array.from({ length: 10 }, (_, i) => `const label${i} = 'computeTotalPrice'; // computeTotalPrice`),
      ...Array.from({ length: 10 }, (_, i) => `export const ref${i} = computeTotalPrice;`),
      'export const realResult = computeTotalPrice(5);',
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'src', 'caller:v1.mjs'), noiseLines);
    fs.symlinkSync(outside, path.join(repo, 'linked-dir'));
    const base = commitAll(repo, 'base');

    fs.writeFileSync(path.join(repo, 'src', 'core.mjs'), [
      'export function computeTotalPrice(x) {',
      '  return x + 1;',
      '}',
      `const ${headerVar} = ${JSON.stringify(repoHeaderVal)};`,
      'const pad1 = 1;',
      'const pad2 = 2;',
      'const pad3 = 3;',
      'const pad4 = 4;',
      'const pad5 = 99;',
    ].join('\n') + '\n');
    const head = commitAll(repo, 'bump');

    const idx = buildContextIndex({
      worktree: repo,
      range: `${base}..${head}`,
      changedFiles: ['src/core.mjs', 'linked-dir/secret.mjs', '../outside/secret.mjs'],
    });
    assert.equal(idx.text.includes(repoHeaderVal), false, 'credential-shaped hunk header must never leak into context-index');
    assert.ok(idx.text.includes('src/caller:v1.mjs:22'), 'real call site must not be displaced by string literals or non-call references');
    assert.equal(idx.text.includes('src/caller:v1.mjs:2,'), false, 'string literal lines must not appear as callers');
    assert.ok(idx.text.includes('(+3 more)'), 'overflow count must include only non-string/non-comment code matches');
    assert.equal(idx.text.includes('secretFn'), false, 'symlinked ancestor and traversal paths must never be read');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E failover: brief inlining follows the active fallback implementer in both Codex->OpenCode and OpenCode->Codex directions', () => {
  const dir = makeTmp('debate-ctx-failover-inline-');
  try {
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'tax.mjs'), 'export function calculateVatRate(amount) {\n  return amount * 0.2;\n}\n');
    const baseSha = commitAll(repo, 'base');
    fs.writeFileSync(path.join(repo, 'src', 'tax.mjs'), 'export function calculateVatRate(amount) {\n  return amount * 0.25;\n}\n');
    const headSha = commitAll(repo, 'bump');

    const fakeSkills = path.join(dir, 'skills');
    const homeDir = path.join(dir, 'debate-home');
    const xdgDir = path.join(dir, 'xdg');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(xdgDir, 'cross-agent-review'), { recursive: true });
    fs.writeFileSync(path.join(xdgDir, 'cross-agent-review', 'config.json'), JSON.stringify({
      version: 'cross-agent-review.config.v1',
      lead: { cli: 'codex', model: 'm-cx-primary', fallbacks: ['fallback-oc'] },
      challenger: { cli: 'opencode', model: 'p/m-oc-primary', fallbacks: ['fallback-cx'] },
      lanes: {
        'fallback-oc': { cli: 'opencode', model: 'p/m-oc-fallback' },
        'fallback-cx': { cli: 'codex', model: 'm-cx-fallback' },
      },
    }));

    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const tool of ['git', 'sh', 'env']) {
      const r = spawnSync('which', [tool], { encoding: 'utf8' });
      if (r.status === 0) fs.symlinkSync(r.stdout.trim(), path.join(binDir, tool));
    }
    fs.symlinkSync(process.execPath, path.join(binDir, 'node'));

    const captureFile = path.join(dir, 'captures.jsonl');
    fs.writeFileSync(path.join(binDir, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.99.0'); process.exit(0); }
const outFile = args[args.indexOf('-o') + 1];
const model = args[args.indexOf('-m') + 1] || '';
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ impl: 'codex', stage, model, hasInline: brief.includes('## Inlined Inputs') }) + '\\n');
if (model.includes('primary')) {
  process.stderr.write('HTTP 429 Too Many Requests; retry-after 30s\\n');
  process.exit(1);
}
const reply = stage === 'main'
  ? { schema: 'debate-review.findings.v1', head: ${JSON.stringify(headSha)}, verdict: 'approve', summary: 'Clean.', findings: [] }
  : { schema: 'debate-review.debate.v1', head: ${JSON.stringify(headSha)}, verdicts: [], new_findings: [] };
fs.writeFileSync(outFile, '\`\`\`json\\n' + JSON.stringify(reply) + '\\n\`\`\`\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-1' }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }));
`, { mode: 0o755 });

    fs.writeFileSync(path.join(binDir, 'opencode'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.17.13'); process.exit(0); }
const model = args[args.indexOf('--model') + 1] || '';
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
fs.appendFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ impl: 'opencode', stage, model, hasInline: brief.includes('## Inlined Inputs') }) + '\\n');
if (model.includes('primary')) {
  process.stderr.write('HTTP 429 Too Many Requests; retry-after 30s\\n');
  process.exit(1);
}
const reply = stage === 'main'
  ? { schema: 'debate-review.findings.v1', head: ${JSON.stringify(headSha)}, verdict: 'approve', summary: 'Clean.', findings: [] }
  : { schema: 'debate-review.debate.v1', head: ${JSON.stringify(headSha)}, verdicts: [], new_findings: [] };
console.log(JSON.stringify({ type: 'text', sessionID: 'ses-1', part: { id: 'p1', type: 'text', text: '\`\`\`json\\n' + JSON.stringify(reply) + '\\n\`\`\`' } }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: 'ses-1', part: { tokens: { input: 50, output: 10 }, cost: 0.01 } }));
`, { mode: 0o755 });

    const env = { ...process.env, PATH: `${binDir}:/usr/bin:/bin`, DEBATE_HOME: homeDir, XDG_CONFIG_HOME: xdgDir, DEBATE_CODEX_ISOLATE: '0' };
    delete env.DEBATE_REVIEW_CONTEXT_INDEX;
    delete env.DEBATE_INLINE_OPENCODE;
    const outDir = path.join(dir, 'out');
    const res = spawnSync(process.execPath, [CLI, 'review', '--local', '--repo-dir', repo, '--base', baseSha, '--out-dir', outDir], { encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stdout + res.stderr);

    const caps = fs.readFileSync(captureFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const mainPrimary = caps.find(c => c.stage === 'main' && c.impl === 'codex');
    const mainFallback = caps.find(c => c.stage === 'main' && c.impl === 'opencode');
    const debatePrimary = caps.find(c => c.stage === 'debate' && c.impl === 'opencode');
    const debateFallback = caps.find(c => c.stage === 'debate' && c.impl === 'codex');

    assert.equal(mainPrimary.hasInline, true, 'Codex main primary should receive inlined inputs');
    assert.equal(mainFallback.hasInline, false, 'OpenCode main fallback must NOT receive inlined inputs when inlineOpencode is off');
    assert.equal(debatePrimary.hasInline, false, 'OpenCode debate primary must NOT receive inlined inputs');
    assert.equal(debateFallback.hasInline, true, 'Codex debate fallback MUST receive inlined inputs');

    const runLog = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
    assert.equal(runLog.inlinedInputs.main.totalBytes, 0, 'runLog.inlinedInputs.main must reflect winning OpenCode fallback');
    assert.ok(runLog.inlinedInputs.debate.totalBytes > 0, 'runLog.inlinedInputs.debate must reflect winning Codex fallback');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildContextIndex marks diff unavailable on git failure, parses newline filenames cleanly without root misattribution, and honors precollected trackedFiles', async () => {
  const { buildContextIndex } = await import('../skills/cross-agent-review/scripts/lib/context-index.mjs');
  const dir = makeTmp('debate-ctx-r2-');
  try {
    const repo = path.join(dir, 'repo');
    initRepo(repo);
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'core.mjs'), 'export function computeQuota(x) {\n  return x;\n}\n');
    // Decoy root file whose basename matches the suffix after a newline in src/prefix\nother.mjs
    fs.writeFileSync(path.join(repo, 'other.mjs'), 'export const decoy = 1;\n');
    fs.writeFileSync(path.join(repo, 'src', 'prefix\nother.mjs'), 'export const hit = computeQuota(7);\n');
    fs.writeFileSync(path.join(repo, 'tests', 'core.test.mjs'), 'export const t = 1;\n');
    const base = commitAll(repo, 'base');

    fs.writeFileSync(path.join(repo, 'src', 'core.mjs'), 'export function computeQuota(x) {\n  return x + 1;\n}\n');
    const head = commitAll(repo, 'bump');

    // 1. Newline in tracked caller filename is parsed via NUL delimiters and escaped without misattributing to other.mjs
    const idx = buildContextIndex({
      worktree: repo,
      range: `${base}..${head}`,
      changedFiles: ['src/core.mjs'],
      trackedFiles: ['src/core.mjs', 'other.mjs', 'src/prefix\nother.mjs', 'tests/core.test.mjs'],
    });
    assert.ok(idx.text.includes('src/prefix\\nother.mjs:1'), 'newline filename must be parsed and escaped cleanly');
    assert.equal(/(?:^|\s)other\.mjs:1\b/.test(idx.text), false, 'newline filename must never be misattributed to root other.mjs');
    assert.ok(idx.text.includes('tests/core.test.mjs (name match)'), 'trackedFiles stem match must be discovered');

    // 2. Git diff failure explicitly marks diff unavailable instead of claiming (no hunks)
    const badIdx = buildContextIndex({
      worktree: repo,
      range: 'nonexistent-ref-aaa..nonexistent-ref-bbb',
      changedFiles: ['src/core.mjs'],
      trackedFiles: ['src/core.mjs'],
    });
    assert.ok(badIdx.text.includes('src/core.mjs: diff unavailable'), 'failed git diff must be marked unavailable');
    assert.equal(badIdx.text.includes('(no hunks)'), false, 'failed git diff must never masquerade as (no hunks)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
