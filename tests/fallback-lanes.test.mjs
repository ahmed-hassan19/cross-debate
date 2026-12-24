// Offline regression suite for opt-in automatic fallback lanes on verified terminal rate limits.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..', 'skills', 'cross-agent-review');
const SCRIPTS = path.join(SKILL, 'scripts');
const CLI = path.join(SCRIPTS, 'debate.mjs');
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'debate-fallback-')));
const USER_HOME = path.join(SCRATCH, 'user-home');
const XDG = path.join(SCRATCH, 'xdg');
const HOME = path.join(SCRATCH, 'debate-home');
const BIN = path.join(SCRATCH, 'bin');

fs.mkdirSync(USER_HOME, { recursive: true });
fs.mkdirSync(path.join(XDG, 'cross-agent-review'), { recursive: true });
fs.mkdirSync(BIN, { recursive: true });

for (const name of ['DELEGATE_SKILLS_DIR', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'DEBATE', 'DEBATE_CHILD']) {
  delete process.env[name];
}
process.env.HOME = USER_HOME;
process.env.XDG_CONFIG_HOME = XDG;
process.env.DEBATE_HOME = HOME;
process.env.DEBATE_CODEX_ISOLATE = '0';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_SYSTEM = '/dev/null';

for (const tool of ['git', 'sh', 'env']) {
  const r = spawnSync('which', [tool], { encoding: 'utf8' });
  if (r.status === 0) fs.symlinkSync(r.stdout.trim(), path.join(BIN, tool));
}
fs.symlinkSync(process.execPath, path.join(BIN, 'node'));

// Build scriptable fake native CLIs (`claude`, `codex`, `opencode`) on PATH.
const FAKE_CLI_SRC = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');

const IMPL = __IMPL__;
const argv = process.argv.slice(2);
if (argv[0] === '--version' || argv.includes('--version')) {
  if (IMPL === 'opencode') console.log('2.2.5');
  else if (IMPL === 'codex') console.log('codex-cli 0.99.0');
  else console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
if (IMPL === 'opencode' && argv[0] === 'models') {
  console.log('provider/reachable-model');
  process.exit(0);
}
const arg = (flag) => {
  const i = argv.indexOf(flag);
  return i !== -1 ? argv[i + 1] : null;
};
const cd = process.cwd();
let model = 'default';
let outFile = null;
let outDir = null;
if (IMPL === 'codex') {
  model = arg('-m') || 'default';
  outFile = arg('-o');
  outDir = outFile ? path.dirname(outFile) : null;
} else if (IMPL === 'claude') {
  model = arg('--model') || 'default';
  const settings = arg('--settings');
  outDir = settings ? path.dirname(settings) : null;
} else {
  const rawModel = arg('--model') || 'default';
  model = rawModel.split('#')[0];
}
const scenarioFile = process.env.FAKE_RELAY_SCENARIO;
if (!scenarioFile || !fs.existsSync(scenarioFile)) {
  console.error('FAKE_RELAY_SCENARIO missing');
  process.exit(2);
}
const scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
const logFile = scenario.logFile;
let briefText = '';
try { briefText = fs.readFileSync(0, 'utf8'); } catch {}
const record = { impl: IMPL, model, outDir, briefPath: outDir ? path.join(outDir, 'brief.txt') : null, cd, briefHead: briefText.slice(0, 400), argv };
if (logFile) fs.appendFileSync(logFile, JSON.stringify(record) + '\\n');

// Match rule by impl:model, then impl, then default, supporting ordered queues.
const counterFile = scenario.counterFile;
let counts = {};
if (counterFile && fs.existsSync(counterFile)) {
  try { counts = JSON.parse(fs.readFileSync(counterFile, 'utf8')); } catch { counts = {}; }
}
const key = Object.hasOwn(scenario.rules || {}, IMPL + ':' + model)
  ? IMPL + ':' + model
  : (Object.hasOwn(scenario.rules || {}, IMPL) ? IMPL : '*');
const rawRule = (scenario.rules || {})[key];
let rule;
if (Array.isArray(rawRule)) {
  const idx = counts[key] || 0;
  counts[key] = idx + 1;
  if (counterFile) fs.writeFileSync(counterFile, JSON.stringify(counts));
  rule = rawRule[Math.min(idx, rawRule.length - 1)];
} else {
  rule = rawRule || { status: 'completed', finalMessage: '{}' };
}

if (rule.delayMs) {
  const end = Date.now() + rule.delayMs;
  while (Date.now() < end) { /* busy wait short ms */ }
}
if (rule.status === 'timeout') {
  setTimeout(() => process.exit(1), 30000);
  return;
}
if (rule.checkWorktreeDir && cd) {
  const walk = (dir, base = dir) => {
    const out = {};
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(base, full);
      if (entry.isDirectory()) Object.assign(out, walk(full, base));
      else if (entry.isFile()) out[rel] = fs.statSync(full).size;
    }
    return out;
  };
  if (rule.checkWorktreeOut) fs.writeFileSync(rule.checkWorktreeOut, JSON.stringify(walk(path.join(cd, rule.checkWorktreeDir))));
}
if (rule.readOnlyViolation) {
  fs.writeFileSync(path.join(cd, '.ro-violation-probe'), 'mutated\\n');
}
if (Array.isArray(rule.stderrTail)) {
  for (const line of rule.stderrTail) process.stderr.write(line + '\\n');
} else if (typeof rule.stderrTail === 'string' && rule.stderrTail) {
  process.stderr.write(rule.stderrTail + '\\n');
}

const finalMsg = typeof rule.finalMessage === 'string' ? rule.finalMessage : JSON.stringify(rule.finalMessage ?? {});
const emit = (obj) => console.log(typeof obj === 'string' ? obj : JSON.stringify(obj));

if (rule.events) {
  for (const ev of rule.events) emit(ev);
} else if (rule.writeDefaultInitEvent !== false) {
  emit({ type: 'system', subtype: 'init', model: rule.servedModel || model });
}

const ok = (rule.status ?? 'completed') === 'completed';
const sid = rule.sessionId ?? (IMPL + '-' + model + '-sess');

if (IMPL === 'codex') {
  emit({ type: 'thread.started', thread_id: sid });
  if (ok) {
    if (outFile) fs.writeFileSync(outFile, finalMsg);
    emit({ type: 'turn.completed', usage: rule.usage || { input_tokens: 50, output_tokens: 10 } });
  } else if (rule.error && !rule.events) {
    process.stderr.write(rule.error + '\\n');
  }
} else if (IMPL === 'claude') {
  if (ok) {
    emit({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: finalMsg, ...(rule.usage ? { usage: rule.usage } : {}) });
  } else if (rule.error && rule.error.startsWith('claude returned an error result')) {
    emit({ type: 'result', subtype: 'success', is_error: true, session_id: sid, result: finalMsg });
  } else {
    if (rule.error) process.stderr.write(rule.error + '\\n');
  }
} else {
  if (ok) {
    emit({ type: 'text', sessionID: sid, part: { id: 'p1', type: 'text', text: finalMsg } });
    emit({ type: 'step_start', sessionID: sid, part: {} });
    emit({ type: 'step_finish', sessionID: sid, part: { cost: 0.01 } });
  } else if (rule.error && !rule.events) {
    process.stderr.write(rule.error + '\\n');
  }
}
process.exit(rule.processExit ?? (ok ? 0 : 1));
`;

for (const impl of ['claude', 'codex', 'opencode']) {
  const target = path.join(BIN, impl);
  fs.writeFileSync(target, FAKE_CLI_SRC.replace('__IMPL__', JSON.stringify(impl)), { mode: 0o755 });
}
process.env.PATH = `${BIN}:/usr/bin:/bin`;

const common = await import(path.join(SCRIPTS, 'lib', 'common.mjs'));
const recovery = await import(path.join(SCRIPTS, 'lib', 'recovery.mjs'));
const dispatchMod = await import(path.join(SCRIPTS, 'lib', 'reviewers', 'index.mjs'));
const plan = await import(path.join(SCRIPTS, 'plan.mjs'));
const code = await import(path.join(SCRIPTS, 'code.mjs'));
const setup = await import(path.join(SCRIPTS, 'setup.mjs'));

after(() => {
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

let currentLanes = {};
let currentExtra = {};

function writeConfigFile() {
  const file = path.join(XDG, 'cross-agent-review', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lanes = Object.fromEntries(Object.entries(currentLanes).map(([k, v]) => {
    const { implementer, ...rest } = v;
    return [k, { cli: v.cli ?? implementer, ...rest }];
  }));
  const doc = { version: 'cross-agent-review.config.v1', lanes, ...currentExtra };
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  return file;
}

function writeGlobalLanes(lanes) {
  currentLanes = { ...lanes };
  return writeConfigFile();
}

function writeSettings(doc) {
  const file = path.join(XDG, 'cross-agent-review', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (doc === null) {
    currentExtra = {};
    return writeConfigFile();
  }
  if (typeof doc === 'string') {
    fs.writeFileSync(file, doc);
    return file;
  }
  const normalized = { ...doc };
  if ('fallbackByImplementer' in normalized) {
    normalized.fallbackByCli = normalized.fallbackByImplementer;
    delete normalized.fallbackByImplementer;
  }
  currentExtra = normalized;
  return writeConfigFile();
}

function makeRepo(name) {
  const dir = path.join(SCRATCH, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.email', 't@example.com'],
    ['config', 'user.name', 'Test'],
    ['config', 'commit.gpgsign', 'false'],
  ]) {
    assert.equal(spawnSync('git', args, { cwd: dir }).status, 0);
  }
  fs.writeFileSync(path.join(dir, 'app.js'), 'export const value = 1;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: dir }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'chore: init'], { cwd: dir }).status, 0);
  return dir;
}

function writeProjectLanes(repo, lanes, { trust = false } = {}) {
  const file = path.join(repo, '.delegate', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify({ version: 'delegate-fleet.v1', lanes }, null, 2);
  fs.writeFileSync(file, text);
  if (trust) {
    const trustFile = path.join(repo, '.git', 'delegate-skills', 'project-config.sha256');
    fs.mkdirSync(path.dirname(trustFile), { recursive: true });
    fs.writeFileSync(trustFile, createHash('sha256').update(text).digest('hex'));
  }
}

function validPlanReview(summary = 'Looks solid.', rating = 9) {
  return JSON.stringify({
    schema: 'debate-plan.review.v1',
    round: 1,
    plan_rating: rating,
    summary,
    findings: [],
    assumptions: [],
    contests: [],
  });
}

function cleanMainFindings(head, summary = 'No issues found.') {
  return JSON.stringify({
    schema: 'debate-review.findings.v1',
    head,
    verdict: 'approve',
    summary,
    findings: [],
  });
}

function oneMainFinding(head) {
  return JSON.stringify({
    schema: 'debate-review.findings.v1',
    head,
    verdict: 'needs-attention',
    summary: 'Found one issue.',
    findings: [{
      id: 'F1',
      axis: 'correctness',
      severity: 'non-blocking',
      confidence: 0.9,
      file: 'app.js',
      line_start: 1,
      line_end: 1,
      claim: 'Return value changed without doc note',
      evidence: 'app.js:1 exports value = 2',
      fix: 'Add a short note or keep value documented',
    }],
  });
}

function debateAgree(head) {
  return JSON.stringify({
    schema: 'debate-review.debate.v1',
    head,
    verdicts: [{ id: 'F1', verdict: 'confirm', reason: 'Confirmed on app.js:1' }],
    new_findings: [],
  });
}

function debateDispute(head) {
  return JSON.stringify({
    schema: 'debate-review.debate.v1',
    head,
    verdicts: [{ id: 'F1', verdict: 'downgrade', reason: 'Borderline note on app.js:1; keep low priority' }],
    new_findings: [],
  });
}

function debateClean(head) {
  return JSON.stringify({
    schema: 'debate-review.debate.v1',
    head,
    verdicts: [],
    new_findings: [],
  });
}

function finalAgreed(head) {
  return JSON.stringify({
    schema: 'debate-review.final.v1',
    head,
    summary: 'One non-blocking finding agreed.',
    findings: [{
      id: 'F1',
      status: 'agreed',
      axis: 'correctness',
      severity: 'non-blocking',
      confidence: 0.9,
      file: 'app.js',
      line_start: 1,
      line_end: 1,
      claim: 'Return value changed without doc note',
      evidence: 'app.js:1 exports value = 2',
      fix: 'Add a short note or keep value documented',
      debate_note: 'Agreed by debate reviewer.',
    }],
  });
}

function runCli(args, env = {}, input = undefined) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: SCRATCH,
    input,
    env: { ...process.env, ...env },
  });
}

beforeEach(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
  common.ensureHome(HOME);
  writeSettings(null);
  writeGlobalLanes({
    'review-main': { implementer: 'codex', model: 'primary-codex' },
    'review-debate': { implementer: 'claude', model: 'primary-claude' },
    'review-lite': { implementer: 'claude', model: 'fallback-claude' },
    'second-review-lite': { implementer: 'codex', model: 'fallback-codex' },
    'plan-main': { implementer: 'codex', model: 'plan-codex' },
    'plan-main-opencode': { implementer: 'opencode', model: 'provider/reachable-model' },
    'plan-debate': { implementer: 'claude', model: 'plan-claude' },
    'plan-alt-claude': { implementer: 'claude', model: 'alt-claude' },
    'plan-alt-codex': { implementer: 'codex', model: 'alt-codex' },
    'opencode-unreachable': { implementer: 'opencode', model: 'provider/missing-model' },
  });
});

// ---------- 1. Settings & chain validation ----------

test('config validation: valid fallbackLanes, inline fallbacks, max-5 cap, malformed JSON, and invalid lane names fail closed', () => {
  writeSettings({ fallbackLanes: { 'review-main': ['review-lite', 'second-review-lite'] } });
  const loaded = common.readSettings(HOME);
  assert.deepEqual(loaded.fallbackLanes, { 'review-main': ['review-lite', 'second-review-lite'] });

  writeSettings({ fallbackLanes: { 'review-main': [{ cli: 'claude', model: 'inline-claude', effort: 'medium' }] } });
  assert.deepEqual(common.readSettings(HOME).fallbackLanes['review-main'], [{ cli: 'claude', model: 'inline-claude', effort: 'medium' }]);

  writeSettings({ fallbackLanes: { 'review-main': ['a', 'b', 'c', 'd', 'e', 'f'] } });
  assert.throws(() => common.readSettings(HOME), /at most 5/);

  writeSettings({ fallbackLanes: { 'bad lane': ['review-lite'] } });
  assert.throws(() => common.readSettings(HOME), /invalid lane name/);

  writeSettings({ fallbackLanes: ['not-an-object'] });
  assert.throws(() => common.readSettings(HOME), /must be an object/);

  writeSettings('{ invalid json');
  assert.throws(() => common.readSettings(HOME), /invalid JSON/);
});

test('chain resolution: seat inheritance, explicit [] opt-out, manual override no-inheritance, inline fallback objects, and dedupe/self-loop', () => {
  const repo = makeRepo('repo-chain-validation');
  // Project-local .delegate/config.json is ignored by native global-only config.
  writeProjectLanes(repo, { 'proj-only-alt': { implementer: 'claude', model: 'proj-m' } }, { trust: true });

  writeSettings({
    fallbackLanes: {
      'plan-main': ['plan-alt-claude', 'plan-main', 'plan-alt-claude', 'plan-alt-codex'],
      'review-main': ['review-lite'],
    },
  });

  // Self-loop and duplicate stripped in order.
  const chainMain = recovery.resolveFallbackChain(repo, 'plan-main', { settings: common.readSettings(HOME) });
  assert.deepEqual(chainMain.map(c => c.lane), ['plan-alt-claude', 'plan-alt-codex']);

  // Inline reviewer object in fallback list resolves directly without a named lane.
  writeSettings({
    fallbackLanes: {
      'plan-main': [{ cli: 'claude', model: 'inline-m', effort: 'high' }],
    },
  });
  const inlineChain = recovery.resolveFallbackChain(repo, 'plan-main', { settings: common.readSettings(HOME) });
  assert.equal(inlineChain.length, 1);
  assert.equal(inlineChain[0].implementer, 'claude');
  assert.equal(inlineChain[0].model, 'inline-m');
  assert.equal(inlineChain[0].effort, 'high');

  // Seat lane inherits plan-main when allowInheritance is true.
  writeSettings({ fallbackLanes: { 'plan-main': ['plan-alt-claude', 'plan-alt-codex'], 'review-main': ['review-lite'] } });
  const seatPre = plan.planPreflight('opencode', repo, null, HOME);
  assert.equal(seatPre.ok, true, seatPre.reason);
  assert.equal(seatPre.reviewers[0].lane, 'plan-main-opencode');
  assert.deepEqual(seatPre.reviewers[0].fallbacks.map(f => f.lane), ['plan-alt-claude', 'plan-alt-codex']);

  // Manual --reviewer-lane override must NOT inherit plan-main chain.
  const overridePre = plan.planPreflight('opencode', repo, 'plan-main-opencode', HOME);
  assert.equal(overridePre.ok, true, overridePre.reason);
  assert.equal(overridePre.reviewers[0].fallbacks, undefined);

  // Explicit [] disables seat-base inheritance.
  writeSettings({
    fallbackLanes: {
      'plan-main': ['plan-alt-claude'],
      'plan-main-opencode': [],
    },
  });
  const optOutPre = plan.planPreflight('opencode', repo, null, HOME);
  assert.equal(optOutPre.ok, true);
  assert.equal(optOutPre.reviewers[0].fallbacks, undefined);

  // A project-only lane is never visible to native global-only config, so referencing it fails closed as not configured.
  writeSettings({
    fallbackLanes: {
      'plan-main': ['proj-only-alt'],
      'review-main': ['proj-only-alt'],
    },
  });
  const badPlan = plan.planPreflight('claude', repo, null, HOME);
  assert.equal(badPlan.ok, false);
  assert.match(badPlan.reason, /not configured/);
  assert.throws(
    () => dispatchMod.resolveRole('main', { explicit: null, lane: 'review-main', cwd: repo, home: HOME }),
    /not configured/,
  );
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 2;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'feat: bump'], { cwd: repo }).status, 0);
  const baseSha = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  const begin = runCli(['code', 'begin', '--seat', 'codex', '--session', 'bad-lane-sess', '--cwd', repo, '--adopt', '--base', baseSha, '--reason', 'local']);
  assert.equal(begin.status, 0, begin.stderr + begin.stdout);
  const badCodeLanes = code.codePreflight(HOME, common.loadRun(HOME, JSON.parse(begin.stdout).runId));
  assert.equal(badCodeLanes.ok, false);
  assert.equal(badCodeLanes.status, 'lane_config', badCodeLanes.reason);
  assert.match(badCodeLanes.reason, /not configured/);
});

// ---------- 2. Rate-limit classification, tail-read, precedence, signal veto & injection guards ----------

test('rate-limit detection: redacted Codex events.jsonl, >4 MiB tail-read, redacted Claude result, synthetic OpenCode events, and array stderrTail', () => {
  const dir = path.join(SCRATCH, 'rl-fixtures');
  fs.mkdirSync(dir, { recursive: true });

  // (a) Real redacted Codex events-only usage limit with empty finalMessage and array stderrTail.
  const codexEvents = path.join(dir, 'codex-events.jsonl');
  fs.writeFileSync(codexEvents, [
    JSON.stringify({ type: 'thread.started', thread_id: 'th_1' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'error', message: "You’ve hit your usage limit. Upgrade to Pro or try again at 6:18 PM." }),
    JSON.stringify({ type: 'turn.failed', error: { message: "You’ve hit your usage limit. Upgrade to Pro or try again at 6:18 PM." } }),
  ].join('\n') + '\n');
  const codexDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    finalMessage: '',
    stderrTail: ['[codex] starting', 'stderr line 2'],
    eventsPath: codexEvents,
  }, 'relay', '', 'main');
  assert.equal(codexDetails.failureClass, 'rate_limited');
  assert.match(codexDetails.resetHint, /try again at 6:18 PM/);
  assert.equal(recovery.isRateLimitedFailoverEligible({ result: { status: 'failed', signal: null }, failure: 'relay', failureDetails: codexDetails }), true);

  // (b) Large Codex events.jsonl (>4 MiB of non-error progress lines before terminal error + turn.failed).
  const largeEvents = path.join(dir, 'codex-large-events.jsonl');
  const chunkLine = JSON.stringify({ type: 'item.completed', item: { text: 'x'.repeat(2000) } }) + '\n';
  const padCount = Math.ceil((4.3 * 1024 * 1024) / Buffer.byteLength(chunkLine));
  fs.writeFileSync(largeEvents, chunkLine.repeat(padCount)
    + JSON.stringify({ type: 'error', message: 'You have hit your usage limit; try again at 9:45 PM.' }) + '\n'
    + JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit; try again at 9:45 PM.' } }) + '\n');
  assert.ok(fs.statSync(largeEvents).size > 4 * 1024 * 1024);
  const largeDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    finalMessage: '',
    eventsPath: largeEvents,
  }, 'relay', '', 'main');
  assert.equal(largeDetails.failureClass, 'rate_limited');
  assert.match(largeDetails.resetHint, /try again at 9:45 PM/);

  // (c) Real redacted Claude error result envelope.
  const claudeDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    error: 'claude returned an error result (success)',
    finalMessage: "You've hit your 5-hour limit · resets 2:20pm (Africa/Cairo)",
    stderrTail: [],
  }, 'relay', '', 'debate');
  assert.equal(claudeDetails.failureClass, 'rate_limited');
  assert.match(claudeDetails.resetHint, /resets 2:20pm \(Africa\/Cairo\)/);

  // (d) Synthetic OpenCode events.jsonl fixture (explicitly marked synthetic, matching observed error envelope).
  const opencodeSyntheticEvents = path.join(dir, 'opencode-synthetic-events.jsonl');
  fs.writeFileSync(opencodeSyntheticEvents, [
    JSON.stringify({ type: 'step_start', part: { type: 'step-start' } }),
    JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'HTTP 429 Too Many Requests: quota exceeded; retry-after 120s' } }),
  ].join('\n') + '\n');
  const opencodeDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    finalMessage: '',
    eventsPath: opencodeSyntheticEvents,
  }, 'relay', '', 'primary');
  assert.equal(opencodeDetails.failureClass, 'rate_limited');
  assert.match(opencodeDetails.resetHint, /retry-after 120s/i);

  // (e) Array stderrTail normalization preserves newlines so line-based resetHint does not flatten with commas.
  const stderrArrayDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    stderrTail: ['HTTP 429 Too Many Requests', 'Please try again at 11:30 UTC', 'extra diagnostic tail'],
  }, 'relay', '', 'main');
  assert.equal(stderrArrayDetails.failureClass, 'rate_limited');
  assert.equal(stderrArrayDetails.resetHint, 'Please try again at 11:30 UTC');
});

test('historical-error precedence, injection guards, terminal-status & signal vetoes prevent false rate_limited classification', () => {
  const dir = path.join(SCRATCH, 'rl-guards');
  fs.mkdirSync(dir, { recursive: true });

  // (a) Early 429 error event -> normal progress -> terminal non-quota turn.failed -> NOT rate_limited.
  const histEvents = path.join(dir, 'historical-429.jsonl');
  fs.writeFileSync(histEvents, [
    JSON.stringify({ type: 'error', message: 'HTTP 429 Too Many Requests; retry-after 5s' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'message', text: 'continuing review' } }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'Invalid API credentials (401)' } }),
  ].join('\n') + '\n');
  const histDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    stderrTail: ['Retrying after HTTP 429 Too Many Requests (attempt 1)'],
    eventsPath: histEvents,
  }, 'relay', '', 'main');
  assert.notEqual(histDetails.failureClass, 'rate_limited');
  assert.equal(recovery.isRateLimitedFailoverEligible({ result: { status: 'failed', signal: null }, failure: 'relay', failureDetails: histDetails }), false);

  // (b) Transient retry 429 in stderrTail + terminal non-quota turn.failed -> NOT rate_limited.
  const retryEvents = path.join(dir, 'retry-then-fail.jsonl');
  fs.writeFileSync(retryEvents, JSON.stringify({ type: 'turn.failed', error: { message: 'Upstream transport disconnected' } }) + '\n');
  const retryDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    stderrTail: ['HTTP 429 Too Many Requests', 'Will retry in 2s'],
    eventsPath: retryEvents,
  }, 'relay', '', 'main');
  assert.notEqual(retryDetails.failureClass, 'rate_limited');

  // (c) Partial assistant output citing foo.py:429 and "rate limit" on failed OpenCode relay -> NOT rate_limited.
  const injectDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    error: 'opencode exited 1',
    finalMessage: 'Found bug at foo.py:429 where rate limit handling ignores quota headers.',
    stderrTail: ['process failed unexpectedly'],
  }, 'relay', '', 'main');
  assert.notEqual(injectDetails.failureClass, 'rate_limited');

  // (d) Tool output / non-error event in events.jsonl containing "429 rate limit" -> NOT rate_limited.
  const toolEvents = path.join(dir, 'tool-output-429.jsonl');
  fs.writeFileSync(toolEvents, [
    JSON.stringify({ type: 'tool_use', output: 'HTTP 429 Too Many Requests: rate limit exceeded' }),
    JSON.stringify({ type: 'text', text: 'diff line: + throw new Error("rate limit 429")' }),
  ].join('\n') + '\n');
  const toolDetails = recovery.failureDetails({
    status: 'failed',
    signal: null,
    eventsPath: toolEvents,
  }, 'relay', '', 'main');
  assert.notEqual(toolDetails.failureClass, 'rate_limited');

  // (e) Terminal-status & signal precedence vetoes.
  const quotaEvents = path.join(dir, 'quota-events.jsonl');
  fs.writeFileSync(quotaEvents, JSON.stringify({ type: 'error', message: 'You hit your usage limit; try again at 5:00 PM' }) + '\n');
  for (const [label, res, failKind, expectedClass] of [
    ['timeout + 429 event', { status: 'timeout', signal: null, eventsPath: quotaEvents }, 'timeout', 'timeout'],
    ['stalled + quota text', { status: 'stalled', signal: null, error: 'rate limit exceeded' }, 'relay', 'timeout'],
    ['codex_unavailable + quota', { status: 'codex_unavailable', signal: null, error: 'quota exceeded' }, 'relay', 'cli_unavailable'],
    ['bad_output completed', { status: 'completed', signal: null, finalMessage: 'rate limit exceeded' }, 'bad_output', 'bad_output'],
    ['SIGKILL + 429 event', { status: 'failed', signal: 'SIGKILL', eventsPath: quotaEvents }, 'relay', 'worker_died'],
    ['SIGTERM + 429 event', { status: 'failed', signal: 'SIGTERM', eventsPath: quotaEvents }, 'relay', 'worker_died'],
  ]) {
    const det = recovery.failureDetails(res, failKind, '', 'main');
    assert.equal(det.failureClass, expectedClass, label);
    assert.equal(recovery.isRateLimitedFailoverEligible({ result: res, failure: failKind, failureDetails: det }), false, label);
  }
});

test('unconfigured installation classifies Codex events-only usage limit as rate_limited with zero automatic failover', () => {
  const dir = path.join(SCRATCH, 'unconfigured-codex');
  fs.mkdirSync(dir, { recursive: true });
  const eventsPath = path.join(dir, 'events.jsonl');
  fs.writeFileSync(eventsPath, [
    JSON.stringify({ type: 'error', message: 'You have hit your usage limit. Try again at 7:00 PM.' }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit. Try again at 7:00 PM.' } }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({
    status: 'failed', signal: null, exitCode: 1, finalMessage: '', stderrTail: ['stderr info'], eventsPath,
  }));

  // No settings.json exists.
  const run = common.createRun(HOME, {
    schema: common.RUN_SCHEMA, runId: randomUUID(), kind: 'plan', seat: 'claude', sessionId: 'sess-unconf',
    cwd: SCRATCH, status: 'new', createdAt: common.nowIso(), finishedAt: null, outcome: null, stopReason: null,
    retryUsed: false, timeout: '20m', preflight: null,
    plan: { sourcePath: null, origin: 'stdin', receipt: null, firstFinishedAt: null }, rounds: [], warnings: [],
  });
  plan.startRound(HOME, run.runId, '# Plan\n\nBody.\n');
  plan.startAttempt(HOME, run.runId, [{ implementer: 'codex', lane: 'plan-main', model: 'plan-codex', role: 'primary' }]);
  const ingested = plan.ingestPlanReview(HOME, run.runId, 1, 1, dir);
  assert.equal(ingested.status, 'stopped');
  assert.equal(ingested.retryUsed, true);
  assert.equal(ingested.rounds[0].attempts[0].failovers, undefined);
  assert.equal(ingested.rounds[0].attempts[0].failureDetails.failureClass, 'rate_limited');
  assert.match(ingested.warnings.join('\n'), /7:00 PM/);
});

// ---------- 3. dispatch.mjs / review.mjs / code.mjs ----------

/** A pull request on a fake GitHub. `gh` is a script that answers reads, and saves a posted review to `postedFile`. */
function fakePullRequest(name) {
  const origin = makeRepo(`repo-pr-${name}`);
  const git = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const baseSha = git(origin, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(origin, 'app.js'), 'export const value = 2;\n');
  git(origin, 'commit', '-qam', 'feat: update value');
  const head = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'update-ref', 'refs/pull/7/head', head);
  git(SCRATCH, 'clone', '-q', origin, path.join(USER_HOME, '.cache', 'debate-review', 'clones', `github__github.com__up__${name}`));
  const url = `https://github.com/up/${name}/pull/7`, gh = path.join(BIN, 'gh'), postedFile = path.join(SCRATCH, `pr-${name}-posted.json`);
  const pr = JSON.stringify({ title: 'feat: update value', body: '', url, headRefOid: head, headRefName: 'topic', baseRefName: 'main' });
  fs.writeFileSync(gh, `#!/bin/sh\ncase "$*" in *"pr view"*) echo '${pr}';; *.base.sha*) echo ${baseSha};; *"--method POST"*) cat > '${postedFile}'; echo '{"id":1,"html_url":"${url}#review"}';; esac\n`, { mode: 0o755 });
  writeGlobalLanes({ 'review-main': { implementer: 'claude', model: 'fallback-claude' }, 'review-debate': { implementer: 'claude', model: 'primary-claude' } });
  const logFile = path.join(SCRATCH, `pr-${name}-calls.jsonl`), scenarioFile = path.join(SCRATCH, `pr-${name}-scenario.json`), outDir = path.join(SCRATCH, `pr-${name}-out`);
  const review = ({ args = [], final = finalAgreed(head) } = {}) => {
    fs.writeFileSync(scenarioFile, JSON.stringify({ logFile, counterFile: path.join(SCRATCH, `pr-${name}-${randomUUID()}.json`), rules: {
      'claude:fallback-claude': [{ finalMessage: oneMainFinding(head) }, { finalMessage: final }],
      'claude:primary-claude': { finalMessage: debateDispute(head) },
    } }));
    return runCli(['review', url, ...args, '--out-dir', outDir], { FAKE_RELAY_SCENARIO: scenarioFile });
  };
  return { head, review, logFile, postedFile, outDir, remove: () => fs.rmSync(gh) };
}

test('a GitHub pull request review gets web search only, in every role', () => {
  const pr = fakePullRequest('web');
  try {
    const review = pr.review({ args: ['--dry-run'] });
    assert.equal(review.status, 0, review.stderr + review.stdout);
    assert.equal(fs.existsSync(pr.postedFile), false, 'a dry run posts nothing');
  } finally { pr.remove(); }
  const calls = fs.readFileSync(pr.logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.length, 3);
  for (const call of calls) assert.ok(call.argv.includes('Read,Glob,Grep,WebSearch'), call.argv.join(' '));
});

test('the secret scan knows the tokens that command line tools keep in local files', () => {
  // Assembled from fragments so that this file never contains a credential-shaped literal.
  const text = n => 'aB3dE5gH1j'.repeat(10).slice(0, n);
  const secrets = [['gho_', text(36)], ['ghu_', text(36)], ['ghs_', text(36)], ['ghr_', text(36)], ['sk-proj-', `${text(20)}-${text(20)}`], ['sk-svcacct-', text(40)], ['sk-or-v1-', '0a1b2c3d'.repeat(8)],
    ['npm_', text(36)], ['xoxb-', `1234567890-${text(24)}`], ['ya29.', text(60)], ['1//0', text(60)], ['ASIA', 'C'.repeat(16)], ['aws_secret_access_key = ', text(40)], ['"aws_secret_access_key": "', `${text(40)}"`]];
  for (const [prefix, rest] of secrets) assert.equal(common.secretKinds(`The file says ${prefix}${rest}.`).length, 1, prefix);
  for (const ordinary of ['npm_config_registry=https://registry.npmjs.org', 'sk-project-settings', 'see http://example.com/1//0', 'aws_secret_access_key = os.environ["AWS_SECRET_ACCESS_KEY"]', 'gho_ and sk-proj- are prefixes',
    'test_weekly_highs_and_lows_are_computed_for_each_ticker', 'kiosk-admin-device-registration-form']) assert.deepEqual(common.secretKinds(ordinary), [], ordinary);
});

// Assembled from fragments so that this file never contains a credential-shaped literal.
const KEY = 'api_' + 'key';

/** Scan one hunk made of these diff lines. */
function scan(lines) {
  const count = mark => lines.filter(l => l[0] === mark || l[0] === ' ').length;
  return common.scanDiffForSecrets(`diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,${count('-')} +1,${count('+')} @@\n${lines.join('\n')}\n`);
}

test('an obvious placeholder API key does not trip the secret scan', () => {
  for (const value of ['test', 'TEST', 'dummy', 'fake-key', 'test-api-key', 'example', 'YOUR_API_KEY', 'your-openai-api-key', 'your_api_key_here', 'yourApiKey', 'YOUR_APIKEY',
    'replace with your key', 'changeme', 'change-me', '<YOUR_API_KEY>', '<api-key>', 'xxx', 'XXXXXXXX', '********', '...', '${API_KEY}', '${{ secrets.API_KEY }}']) {
    for (const line of [`${KEY}="${value}"`, `apiKey: '${value}',`, `const API_KEY = "${value}"; // comment`, `Client(${KEY}="${value}")`, `Set \`${KEY}="${value}"\` first`, `${KEY} = "${value}"\r`]) {
      assert.deepEqual(common.secretKinds(line), [], line);
      for (const mark of ['+', '-', ' ']) assert.deepEqual(common.scanDiffForSecrets(`--- a/a.js\n+++ b/a.js\n${mark}${line}\n`), [], line);
    }
  }
  for (const next of ['More review text', '', 'const x = 1;', 'if ready:', 'if (ready) {', 'else:', '} else {', '});', '[section]', '- name: x', '# note', '// note', '* more', '</Client>', '```', 'order = 1']) {
    assert.deepEqual(common.secretKinds(`${KEY}="test"\n${next}`), [], next);
    assert.deepEqual(scan([`+${KEY}="test"`, `+${next}`]), [], next);
  }
  // A removed line does not continue an added one, and the next hunk is other code.
  assert.deepEqual(scan([`+${KEY}="test"`, '-"old"', '+done()']), []);
  assert.deepEqual(common.scanDiffForSecrets(`--- a/a.js\n+++ b/a.js\n@@ -1,0 +1,1 @@\n+${KEY}="test"\n@@ -9,0 +10,1 @@\n+"text"\n`), []);
});

test('a value that could be a real API key still trips the secret scan', () => {
  const random = 'q7Rk2mZx' + '9LpW4vTn';
  for (const value of [random, `test-${random}`, `test_${random}`, `your-${random}`, `YOUR_API_KEY_${random}`, `<${random}>`, `\${API_KEY:-${random}}`, `xxx${random}`, `...${random}`, 'deadbeef'.repeat(4),
    'qwertyuiopasdfgh', 'correct-horse-battery', 'my-secret', 'api-key', 'secret', 'top', 'old', 'test123', 'contest', 'latest', 'xx', 'prod-key', ' ']) {
    assert.deepEqual(common.secretKinds(`${KEY}="${value}"`), ['API key'], value);
  }
  for (const line of [`${KEY}="test", ${KEY}="${random}"`, `${KEY}="test"\n${KEY}="${random}"`, `${KEY} = "test" + "${random}"`, `${KEY} = "test" "${random}"`, `${KEY} = "test" || "${random}"`,
    `${KEY} = "test" if local else "${random}"`, `${KEY} = "test'${random}"`, `${KEY} = "test".concat("${random}")`]) {
    assert.deepEqual(common.secretKinds(line), ['API key'], line);
  }
  const split = [`+ "${random}"`, `"${random}"`, `|| "${random}"`, `?? '${random}'`, `.concat("${random}")`, `? a : "${random}"`, `or "${random}"`, `if local else "${random}"`, `else "${random}"`, `/* open\n"${random}"`];
  for (const next of split) {
    for (const between of ['\n', '\n\n', ' // note\n', ' # note\n', ' /* note */\n', '\n  // note\n', '\r\n']) {
      const text = `${KEY} = "test"${between}  ${next}`;
      assert.deepEqual(common.secretKinds(text), ['API key'], text);
      for (const mark of ['+', '-', ' ']) assert.equal(scan(text.split('\n').map(l => mark + l)).length, 1, text);
    }
  }
  assert.deepEqual(common.secretKinds(`${KEY} = "test" /* note */ + "${random}"`), ['API key']);
  // Added code can continue an unchanged line, with a removed line in between.
  assert.equal(scan([` ${KEY} = "test"`, '-;', `+  + "${random}"`]).length, 1);
  assert.equal(scan([`+${KEY} = "test"`, '\\ No newline at end of file', `+  + "${random}"`]).length, 1);
  // The rules for known formats take no exemption, whatever words the value contains.
  for (const [value, name] of [['AKIA' + 'EXAMPLE'.repeat(3).slice(0, 16), 'AWS Access Key'], ['ghp_' + 'test'.repeat(9), 'GitHub PAT'], ['sk-' + 'test'.repeat(6), 'OpenAI API key']]) {
    assert.deepEqual(common.secretKinds(`${KEY}="${value}"`), [name, 'API key']);
    assert.deepEqual(common.secretKinds(`token ${value}`), [name]);
  }
});

test('a pull request review that quotes a secret is not posted, wherever the secret is', () => {
  const pr = fakePullRequest('secret');
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  const quoting = (change) => { const doc = JSON.parse(finalAgreed(pr.head)); change(doc); return JSON.stringify(doc); };
  try {
    for (const [where, final] of [
      ['summary', quoting(doc => { doc.summary = `The notes file says ${secret}.`; })],
      ['inline comment', quoting(doc => { doc.findings[0].claim = `The value should be ${secret}`; })],
      ['finding without a line in the diff', quoting(doc => { Object.assign(doc.findings[0], { file: 'other.js', claim: `Found ${secret}` }); })],
    ]) {
      const refused = pr.review({ final });
      assert.notEqual(refused.status, 0, where);
      assert.equal(fs.existsSync(pr.postedFile), false, `${where}: nothing reached GitHub`);
      assert.match(refused.stderr, /nothing was posted.*GitHub PAT.*run\.json/s, where);
      assert.equal((refused.stdout + refused.stderr).includes(secret), false, `${where}: the message does not repeat it`);
    }
    const posted = pr.review();
    assert.equal(posted.status, 0, posted.stderr + posted.stdout);
    assert.match(fs.readFileSync(pr.postedFile, 'utf8'), /Return value changed without doc note/, 'an ordinary review is still posted');
  } finally { pr.remove(); }
});

test('code + review failover: main fails over to fallback #1, final starts on winner, both agents ingested, and round 2 resets to primary', () => {
  const repo = makeRepo('repo-code-failover');
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 2;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'feat: update value'], { cwd: repo }).status, 0);
  const head1 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  const baseSha = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo, encoding: 'utf8' }).stdout.trim();

  writeSettings({ fallbackLanes: { 'review-main': ['review-lite'] }, options: { codeReviewJudge: true } });
  const logFile = path.join(SCRATCH, 'code-failover-calls.jsonl');
  const counterFile = path.join(SCRATCH, 'code-failover-counts.json');
  const scenarioFile = path.join(SCRATCH, 'code-failover-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    logFile,
    counterFile,
    rules: {
      'codex:primary-codex': {
        status: 'failed',
        events: [
          { type: 'error', message: 'You have hit your usage limit; try again at 4:00 PM.' },
          { type: 'turn.failed', error: { message: 'You have hit your usage limit; try again at 4:00 PM.' } },
        ],
        finalMessage: '',
        stderrTail: ['codex stderr'],
      },
      'claude:fallback-claude': [
        { status: 'completed', finalMessage: oneMainFinding(head1), servedModel: 'fallback-claude-served' },
        { status: 'completed', finalMessage: finalAgreed(head1), servedModel: 'fallback-claude-served' },
      ],
      'claude:primary-claude': {
        status: 'completed', finalMessage: debateDispute(head1).replace('downgrade', 'refute'), servedModel: 'primary-claude-served',
      },
    },
  }));

  const begin = runCli(['code', 'begin', '--seat', 'codex', '--session', 'cf-sess', '--cwd', repo, '--adopt', '--base', baseSha, '--reason', 'local test commit']);
  assert.equal(begin.status, 0, begin.stderr);
  const runId = JSON.parse(begin.stdout).runId;

  const rev = runCli(['code', 'review', '--run', runId, '--timeout', '5m'], { FAKE_RELAY_SCENARIO: scenarioFile });
  assert.equal(rev.status, 0, rev.stderr + rev.stdout);
  const doc = JSON.parse(rev.stdout);
  assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
  assert.equal(doc.failovers.length, 1);
  assert.equal(doc.failovers[0].stage, 'main');
  assert.equal(doc.failovers[0].fromLane, 'review-main');
  assert.equal(doc.failovers[0].toLane, 'review-lite');
  assert.match(doc.failovers[0].resetHint, /4:00 PM/);
  assert.ok(doc.warnings.some(w => /review-main hit rate limit.*fell back to review-lite/.test(w)));

  // Check archived failover directory exists and final started directly on fallback-claude (never re-hit codex:primary-codex).
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(calls.map(c => `${c.impl}:${c.model}`), [
    'codex:primary-codex',
    'claude:fallback-claude',
    'claude:primary-claude',
    'claude:fallback-claude',
  ]);
  for (const call of calls.filter(c => c.impl === 'claude')) assert.ok(call.argv.includes('Read,Glob,Grep,WebSearch,WebFetch'), 'reviewers of a local commit may open pages');
  const stored = common.loadRun(HOME, runId);
  const attempt = stored.rounds[0].attempts[0];
  const superseded = attempt.agents.filter(a => a.supersededByFailover);
  assert.equal(superseded.length, 1);
  assert.equal(superseded[0].stage, 'main');
  assert.equal(superseded[0].lane, 'review-main');
  assert.ok(fs.existsSync(path.join(attempt.backend.dir, 'main.failovers')));
  assert.equal(stored.rounds[0].review.findings[0].lane, 'review-lite');

  // Record verdict with fix + amend, then run Round 2 to verify primary lane is tried first again (no cross-round stickiness).
  fs.writeFileSync(path.join(repo, 'app.js'), '// updated\nexport const value = 2;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '--amend', '--no-edit', '-q'], { cwd: repo }).status, 0);
  const head2 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  const verdictFile = path.join(SCRATCH, 'cf-verdict-r1.json');
  fs.writeFileSync(verdictFile, JSON.stringify({
    review_rating: 8,
    no_further_review: false,
    verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'added comment', evidence: 'app.js:1', change: 'added doc note', fixed: true }],
    contest_rulings: [],
    assumptions: [],
    missed: [],
    checks: [{ command: 'npm test', result: 'passed' }],
  }));
  const vd = runCli(['code', 'verdict', '--run', runId, '--round', '1', '--verdicts', verdictFile]);
  assert.equal(vd.status, 0, vd.stderr + vd.stdout);

  const logFile2 = path.join(SCRATCH, 'code-failover-r2-calls.jsonl');
  const scenarioFile2 = path.join(SCRATCH, 'code-failover-r2-scenario.json');
  fs.writeFileSync(scenarioFile2, JSON.stringify({
    logFile: logFile2,
    rules: {
      'codex:primary-codex': { status: 'completed', finalMessage: cleanMainFindings(head2) },
      'claude:primary-claude': { status: 'completed', finalMessage: debateClean(head2) },
    },
  }));
  const rev2 = runCli(['code', 'review', '--run', runId, '--timeout', '5m'], { FAKE_RELAY_SCENARIO: scenarioFile2 });
  assert.equal(rev2.status, 0, rev2.stderr + rev2.stdout);
  const calls2 = fs.readFileSync(logFile2, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(calls2.map(c => `${c.impl}:${c.model}`), ['codex:primary-codex', 'claude:primary-claude']);
});

test('code + review failover: fallback completes with malformed JSON retains stage who & failovers in runLog and ingests both agents', () => {
  const repo = makeRepo('repo-bad-output-after-failover');
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 3;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'feat: v3'], { cwd: repo }).status, 0);
  const baseSha = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo, encoding: 'utf8' }).stdout.trim();

  writeSettings({ fallbackLanes: { 'review-main': ['review-lite'] } });
  const scenarioFile = path.join(SCRATCH, 'bad-json-after-failover.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    rules: {
      'codex:primary-codex': {
        status: 'failed',
        events: [{ type: 'turn.failed', error: { message: 'usage limit reached; try again at 8:00 PM' } }],
        finalMessage: '',
      },
      'claude:fallback-claude': {
        status: 'completed',
        finalMessage: 'not valid json at all',
      },
    },
  }));
  const begin = runCli(['code', 'begin', '--seat', 'codex', '--session', 'bo-sess', '--cwd', repo, '--adopt', '--base', baseSha, '--reason', 'local']);
  const runId = JSON.parse(begin.stdout).runId;
  const rev = runCli(['code', 'review', '--run', runId, '--timeout', '5m'], { FAKE_RELAY_SCENARIO: scenarioFile });
  assert.equal(rev.status, 0, rev.stderr + rev.stdout);
  const doc = JSON.parse(rev.stdout);
  assert.equal(doc.runStatus, 'review_failed', JSON.stringify(doc));
  assert.equal(doc.failureDetails.failureClass, 'bad_output');
  assert.equal(doc.retryAvailable, true);
  assert.equal(doc.failovers.length, 1);
  const stored = common.loadRun(HOME, runId);
  const attempt = stored.rounds[0].attempts[0];
  assert.equal(attempt.agents.length, 2);
  assert.equal(attempt.agents[0].supersededByFailover, true);
  assert.equal(attempt.agents[0].lane, 'review-main');
  assert.equal(attempt.agents[1].supersededByFailover, undefined);
  assert.equal(attempt.agents[1].lane, 'review-lite');
  const backendRun = JSON.parse(fs.readFileSync(path.join(attempt.backend.dir, 'run.json'), 'utf8'));
  assert.equal(backendRun.stages.main.who.lane, 'review-lite');
  assert.equal(backendRun.stages.main.failed, true);
  assert.equal(backendRun.stages.main.failovers.length, 1);
});

test('review: stage 3 (final) fails over cleanly while renderBody names stage-1 main + debate winners with zero failover disclosure', () => {
  const repo = makeRepo('repo-stage3-failover');
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 4;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'feat: v4'], { cwd: repo }).status, 0);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  const baseSha = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo, encoding: 'utf8' }).stdout.trim();

  writeSettings({ fallbackLanes: { 'review-main': ['review-lite'] } });
  const outDir = path.join(SCRATCH, 'review-stage3-out');
  const counterFile = path.join(SCRATCH, 'review-stage3-counts.json');
  const scenarioFile = path.join(SCRATCH, 'review-stage3-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    counterFile,
    rules: {
      'codex:primary-codex': [
        { status: 'completed', finalMessage: oneMainFinding(head) },
        { status: 'failed', events: [{ type: 'turn.failed', error: { message: 'You hit your usage limit; try again at 5:30 PM' } }], finalMessage: '' },
      ],
      'claude:primary-claude': { status: 'completed', finalMessage: debateDispute(head) },
      'claude:fallback-claude': { status: 'completed', finalMessage: finalAgreed(head) },
    },
  }));
  const res = runCli(['review', '--local', '--repo-dir', repo, '--base', baseSha, '--out-dir', outDir],
    { FAKE_RELAY_SCENARIO: scenarioFile });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /<!-- debate-review head=[0-9a-f]+ main=codex debate=claude /);
  assert.match(res.stdout, /main `codex`, second `claude`/);
  assert.doesNotMatch(res.stdout, /failover|review-lite|5:30 PM|rate limit/i);

  const runLog = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
  assert.equal(runLog.stages.main.who.lane, 'review-main');
  assert.equal(runLog.stages.final.who.lane, 'review-lite');
  assert.equal(runLog.failovers.length, 1);
  assert.equal(runLog.failovers[0].stage, 'final');
});

test('dispatchWithFallback: same-head rerun clears <role>.failovers without colliding or deleting unrelated sibling dirs; non-rate-limit failures never fail over', async () => {
  const repo = makeRepo('repo-dispatch-rerun');
  const outDir = path.join(SCRATCH, 'custom-dispatch-out');
  const unrelatedDir = path.join(outDir, 'main-failover-notes');
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.writeFileSync(path.join(unrelatedDir, 'keep.txt'), 'keep me');

  const chain = [
    { implementer: 'codex', lane: 'review-main', dials: { model: 'primary-codex' } },
    { implementer: 'claude', lane: 'review-lite', dials: { model: 'fallback-claude' } },
  ];
  const scenarioFile = path.join(SCRATCH, 'dispatch-rerun-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    rules: {
      'codex:primary-codex': {
        status: 'failed',
        events: [{ type: 'turn.failed', error: { message: 'HTTP 429 Too Many Requests; retry-after 30s' } }],
        finalMessage: '',
      },
      'claude:fallback-claude': { status: 'completed', finalMessage: '{"ok":true}' },
    },
  }));
  const prevScenario = process.env.FAKE_RELAY_SCENARIO;
  process.env.FAKE_RELAY_SCENARIO = scenarioFile;
  try {
    const first = await dispatchMod.dispatchWithFallback({ role: 'main', chain, brief: 'b', cwd: repo, outDir, timeout: '5m' });
    assert.equal(first.who.lane, 'review-lite');
    assert.equal(first.failovers.length, 1);
    assert.ok(fs.existsSync(path.join(outDir, 'main.failovers', 'attempt-1-review-main', 'result.json')));

    // Rerun on same outDir must not collide and must preserve unrelated sibling directory.
    const second = await dispatchMod.dispatchWithFallback({ role: 'main', chain, brief: 'b', cwd: repo, outDir, timeout: '5m' });
    assert.equal(second.who.lane, 'review-lite');
    assert.equal(fs.readFileSync(path.join(unrelatedDir, 'keep.txt'), 'utf8'), 'keep me');

    // Non-rate-limit failures (read_only_violation, timeout, sandbox_denied) must NEVER fail over.
    const claudeChain = [
      { implementer: 'claude', lane: 'review-debate', dials: { model: 'primary-claude' } },
      { implementer: 'codex', lane: 'second-review-lite', dials: { model: 'fallback-codex' } },
    ];
    for (const [label, useChain, key, rule, timeout] of [
      ['read_only_violation', claudeChain, 'claude:primary-claude', { status: 'completed', readOnlyViolation: true, finalMessage: '{}' }, '1m'],
      ['timeout', chain, 'codex:primary-codex', { status: 'timeout', error: 'rate limit timeout' }, '1s'],
      ['sandbox_denied', chain, 'codex:primary-codex', { status: 'failed', stderrTail: ['permission requested: external_directory (/x); auto-rejecting'] }, '1m'],
    ]) {
      const logFile = path.join(SCRATCH, `no-failover-${label}.jsonl`);
      fs.writeFileSync(scenarioFile, JSON.stringify({
        logFile,
        rules: {
          [key]: rule,
          'claude:fallback-claude': { status: 'completed', finalMessage: '{"shouldNotRun":true}' },
          'codex:fallback-codex': { status: 'completed', finalMessage: '{"shouldNotRun":true}' },
        },
      }));
      await assert.rejects(() => dispatchMod.dispatchWithFallback({ role: 'main', chain: useChain, brief: 'b', cwd: repo, outDir, timeout }), Error, label);
      const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      assert.equal(calls.length, 1, `${label} must not invoke fallback`);
    }
  } finally {
    if (prevScenario === undefined) delete process.env.FAKE_RELAY_SCENARIO; else process.env.FAKE_RELAY_SCENARIO = prevScenario;
  }
});

test('code: all fallbacks exhausted on rate_limited spends retry immediately and preserves all reset hints', () => {
  const repo = makeRepo('repo-code-exhausted');
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 5;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'feat: v5'], { cwd: repo }).status, 0);
  const baseSha = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo, encoding: 'utf8' }).stdout.trim();

  writeSettings({ fallbackLanes: { 'review-main': ['review-lite'] } });
  const scenarioFile = path.join(SCRATCH, 'code-exhausted.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    rules: {
      'codex:primary-codex': {
        status: 'failed',
        events: [{ type: 'turn.failed', error: { message: 'usage limit reached; try again at 1:00 PM' } }],
        finalMessage: '',
      },
      'claude:fallback-claude': {
        status: 'failed',
        error: 'claude returned an error result (success)',
        finalMessage: "You've hit your 5-hour limit · resets 2:30pm (UTC)",
      },
    },
  }));
  const begin = runCli(['code', 'begin', '--seat', 'codex', '--session', 'ex-sess', '--cwd', repo, '--adopt', '--base', baseSha, '--reason', 'local']);
  const runId = JSON.parse(begin.stdout).runId;
  const rev = runCli(['code', 'review', '--run', runId, '--timeout', '5m'], { FAKE_RELAY_SCENARIO: scenarioFile });
  assert.equal(rev.status, 0, rev.stderr + rev.stdout);
  const doc = JSON.parse(rev.stdout);
  assert.equal(doc.runStatus, 'stopped', JSON.stringify(doc));
  assert.equal(doc.retryAvailable, false);
  assert.equal(doc.needsUserDecision, true);
  const allWarnings = doc.warnings.join('\n');
  assert.match(allWarnings, /1:00 PM/);
  assert.match(allWarnings, /2:30pm/);
});

// ---------- 4. plan.mjs ----------

test('plan parallel failover: primary fails over independently without rerunning secondary, rebuilds brief tooling, preserves attribution & plan-file hygiene', () => {
  const repo = makeRepo('repo-plan-failover');
  writeSettings({ fallbackLanes: { 'plan-main': ['plan-alt-claude'] } });
  const logFile = path.join(SCRATCH, 'plan-failover-calls.jsonl');
  const scenarioFile = path.join(SCRATCH, 'plan-failover-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    logFile,
    rules: {
      'codex:plan-codex': {
        status: 'failed',
        events: [{ type: 'turn.failed', error: { message: 'You hit your usage limit; try again at 6:18 PM.' } }],
        finalMessage: '',
      },
      'claude:plan-claude': {
        status: 'completed',
        sessionId: 'sec-winner-sess',
        servedModel: 'plan-claude-served',
        finalMessage: validPlanReview('Secondary approves.', 9),
      },
      'claude:alt-claude': {
        status: 'completed',
        sessionId: 'pri-fallback-winner-sess',
        servedModel: 'alt-claude-served',
        finalMessage: validPlanReview('Fallback primary approves.', 8),
      },
    },
  }));

  const planFile = path.join(SCRATCH, 'feature-plan.md');
  fs.writeFileSync(planFile, '# Feature Plan\n\nImplement clean failover.\n');
  const res = runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 'pf-sess', '--cwd', repo, '--plan', planFile], { FAKE_RELAY_SCENARIO: scenarioFile });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.runStatus, 'awaiting_verdict', JSON.stringify(doc));
  assert.equal(doc.reviewerCount, 2);
  assert.equal(doc.reviewer.lane, 'plan-alt-claude');
  assert.deepEqual(doc.reviewers.map(r => r.lane), ['plan-alt-claude', 'plan-debate']);
  assert.equal(doc.failovers.length, 1);
  assert.equal(doc.failovers[0].role, 'primary');
  assert.equal(doc.failovers[0].fromLane, 'plan-main');
  assert.equal(doc.failovers[0].toLane, 'plan-alt-claude');
  assert.equal(doc.reviewerFailures.length, 1);
  assert.equal(doc.reviewerFailures[0].supersededByFailover, true);

  // Secondary ran exactly once; fallback brief used Claude tooling instead of Codex tooling.
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.filter(c => c.model === 'plan-claude').length, 1);
  const fallbackCall = calls.find(c => c.model === 'alt-claude');
  assert.ok(fallbackCall);
  assert.match(fs.readFileSync(fallbackCall.briefPath, 'utf8'), /Read, Glob, Grep, plus WebSearch and WebFetch when offered \(plan mode, no shell\)/);
  for (const call of calls.filter(c => c.impl === 'claude')) assert.ok(call.argv.includes('Read,Glob,Grep,WebSearch,WebFetch'), 'plan reviewers may open pages');

  const stored = common.loadRun(HOME, doc.runId);
  assert.equal(stored.rounds[0].attempts[0].reviewerSessionId, 'pri-fallback-winner-sess');

  // Verdict + finish: finished plan handoff must NOT disclose failover, lane names, models, or reset hints.
  const verdictFile = path.join(SCRATCH, 'pf-verdict.json');
  fs.writeFileSync(verdictFile, JSON.stringify({
    review_rating: 9, no_further_review: false, verdicts: [], contest_rulings: [], assumptions: [], missed: [],
  }));
  assert.equal(runCli(['plan', 'verdict', '--run', doc.runId, '--round', '1', '--plan', planFile, '--verdicts', verdictFile]).status, 0);
  const fin = runCli(['plan', 'finish', '--run', doc.runId, '--plan', planFile]);
  assert.equal(fin.status, 0, fin.stderr + fin.stdout);
  const finDoc = JSON.parse(fin.stdout);
  assert.doesNotMatch(finDoc.reviewSection, /plan-alt-claude|plan-main|alt-claude|6:18 PM|failover|fell back/i);
  const finishedPlanText = fs.readFileSync(planFile, 'utf8');
  assert.doesNotMatch(finishedPlanText, /plan-alt-claude|plan-main|alt-claude|6:18 PM|fell back/i);
});

test('plan in-worktree DEBATE_HOME detached _worker keeps checkout untouched and worker.log byte-identical during parallel failover', () => {
  const repo = makeRepo('repo-in-worktree-plan');
  const inWorktreeHome = path.join(repo, '.debate-state');
  common.ensureHome(inWorktreeHome);
  writeSettings({ fallbackLanes: { 'plan-main': ['plan-alt-claude'] } }, inWorktreeHome);

  const checkOut = path.join(SCRATCH, 'in-worktree-check.json');
  const scenarioFile = path.join(SCRATCH, 'in-worktree-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    rules: {
      'codex:plan-codex': {
        status: 'failed',
        events: [{ type: 'turn.failed', error: { message: 'usage limit reached; try again at 3:00 PM' } }],
        finalMessage: '',
      },
      'claude:alt-claude': {
        status: 'completed',
        finalMessage: validPlanReview('Fallback ok.', 9),
      },
      'claude:plan-claude': {
        status: 'completed',
        delayMs: 250,
        checkWorktreeDir: '.debate-state',
        checkWorktreeOut: checkOut,
        finalMessage: validPlanReview('Slow sibling ok.', 9),
      },
    },
  }));

  const planFile = path.join(SCRATCH, 'wt-plan.md');
  fs.writeFileSync(planFile, '# In-Worktree Plan\n\nZero writes during Promise.all.\n');
  const env = { DEBATE_HOME: inWorktreeHome, FAKE_RELAY_SCENARIO: scenarioFile };
  const start = runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 'wt-sess', '--cwd', repo, '--plan', planFile, '--detach'], env);
  assert.equal(start.status, 0, start.stderr + start.stdout);
  const runId = JSON.parse(start.stdout).runId;

  const wait = runCli(['plan', 'wait', '--run', runId, '--max-wait', '30s'], env);
  assert.equal(wait.status, 0, wait.stderr + wait.stdout);
  const waited = JSON.parse(wait.stdout);
  assert.equal(waited.runStatus, 'awaiting_verdict', JSON.stringify(waited));
  assert.equal(waited.failovers.length, 1);
  const compact = JSON.parse(runCli(['plan', 'wait', '--run', runId, '--compact'], env).stdout);
  assert.deepEqual(compact.failovers, waited.failovers);
  assert.deepEqual(compact.reviewerFailures, waited.reviewerFailures);
  assert.deepEqual(compact.reviews.map(r => r.reviewer), waited.reviews.map(r => r.reviewer));

  // During Promise.all (observed by the slow sibling after primary already failed over), no fallback files existed in-worktree and worker.log had 0 bytes.
  const midFlight = JSON.parse(fs.readFileSync(checkOut, 'utf8'));
  const attemptRel = `runs/${runId}/round-1/attempt-1`;
  assert.equal(midFlight[`${attemptRel}/worker.log`], 0, 'worker.log must stay 0 bytes while Promise.all is in flight');
  assert.equal(Object.keys(midFlight).some(k => k.includes('fallback')), false, 'no fallback brief or relay artifacts may be written inside the checkout during Promise.all');

  const workerLogPath = path.join(inWorktreeHome, 'runs', runId, 'round-1', 'attempt-1', 'worker.log');
  assert.equal(fs.readFileSync(workerLogPath, 'utf8'), '', 'worker.log must remain byte-identical after completion');
  assert.ok(fs.existsSync(path.join(inWorktreeHome, 'runs', runId, 'round-1', 'attempt-1', 'brief-fallback-1.md')));
  assert.ok(fs.existsSync(path.join(inWorktreeHome, 'runs', runId, 'round-1', 'attempt-1', 'relay-fallback-1', 'result.json')));

  // Archive failure on a superseded or winning candidate invalidates the attempt cleanly.
  const runArchiveFail = common.createRun(HOME, {
    schema: common.RUN_SCHEMA, runId: randomUUID(), kind: 'plan', seat: 'claude', sessionId: 'af-sess',
    cwd: repo, status: 'new', createdAt: common.nowIso(), finishedAt: null, outcome: null, stopReason: null,
    retryUsed: false, timeout: '20m', preflight: null,
    plan: { sourcePath: null, origin: 'stdin', receipt: null, firstFinishedAt: null }, rounds: [], warnings: [],
  });
  plan.startRound(HOME, runArchiveFail.runId, '# Archive Failure Plan\n\nBody.\n');
  const r1 = { implementer: 'codex', lane: 'plan-main', model: 'plan-codex', role: 'primary' };
  const r1Alt = { implementer: 'claude', lane: 'plan-alt-claude', model: 'alt-claude', role: 'primary' };
  const r2 = { implementer: 'claude', lane: 'plan-debate', model: 'plan-claude', role: 'secondary-1' };
  plan.startAttempt(HOME, runArchiveFail.runId, [r1, r2]);
  const afBase = path.join(common.runDir(HOME, runArchiveFail.runId), 'round-1', 'attempt-1');
  const afSup = path.join(afBase, 'relay');
  const afWin = path.join(afBase, 'relay-fallback-1');
  const afSec = path.join(afBase, 'relay-secondary-1');
  fs.mkdirSync(afSup, { recursive: true });
  fs.mkdirSync(afWin, { recursive: true });
  fs.mkdirSync(afSec, { recursive: true });
  fs.writeFileSync(path.join(afSup, 'result.json'), JSON.stringify({ status: 'failed', error: 'rate limit' }));
  fs.writeFileSync(path.join(afWin, 'result.json'), JSON.stringify({ status: 'completed', readOnlyViolation: false, finalMessage: validPlanReview('win', 9) }));
  fs.writeFileSync(path.join(afSec, 'result.json'), JSON.stringify({ status: 'completed', readOnlyViolation: false, finalMessage: validPlanReview('sec', 9) }));
  const afIngested = plan.ingestPlanReview(HOME, runArchiveFail.runId, 1, 1, [
    { role: 'primary', reviewer: r1, relayDir: afSup, supersededByFailover: true, archiveError: 'artifacts retained at /tmp/staged: EEXIST', exitCode: 1 },
    { role: 'primary', reviewer: r1Alt, relayDir: afWin, exitCode: 0 },
    { role: 'secondary-1', reviewer: r2, relayDir: afSec, exitCode: 0 },
  ]);
  assert.equal(afIngested.status, 'review_failed');
  assert.equal(afIngested.rounds[0].attempts[0].failure, 'internal');
  assert.equal(afIngested.rounds[0].review, null);
});

test('plan: fallback timeout stops failover and preserves retry; superseded tamper & mixed read_only_violation take precedence over rate_limited', () => {
  const repo = makeRepo('repo-plan-edge-cases');
  writeSettings({ fallbackLanes: { 'plan-main': ['plan-alt-claude', 'plan-alt-codex'] } });

  // (a) primary rate-limited -> fallback #1 times out -> stops failover (does not try fallback #2), preserves 1 automatic retry.
  const logFile = path.join(SCRATCH, 'plan-timeout-calls.jsonl');
  const scenarioFile = path.join(SCRATCH, 'plan-timeout-scenario.json');
  fs.writeFileSync(scenarioFile, JSON.stringify({
    logFile,
    rules: {
      'codex:plan-codex': { status: 'failed', events: [{ type: 'turn.failed', error: { message: 'usage limit reached; try again at 10:00 PM' } }], finalMessage: '' },
      'claude:alt-claude': { status: 'timeout', error: 'relay timed out' },
      'codex:alt-codex': { status: 'completed', finalMessage: validPlanReview('Should not run', 9) },
      'claude:plan-claude': { status: 'completed', finalMessage: validPlanReview('Secondary ok', 9) },
    },
  }));
  const planFile = path.join(SCRATCH, 'timeout-plan.md');
  fs.writeFileSync(planFile, '# Timeout Plan\n\nBody.\n');
  const res = runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 'to-sess', '--cwd', repo, '--plan', planFile, '--timeout', '1s'], { FAKE_RELAY_SCENARIO: scenarioFile });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const doc = JSON.parse(res.stdout);
  assert.equal(doc.runStatus, 'review_failed', JSON.stringify(doc));
  assert.equal(doc.retryAvailable, true);
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls.some(c => c.model === 'alt-codex'), false, 'must not try second fallback after timeout');

  // (b) Post-exit tampering of a superseded candidate's result.json rejects the entire attempt as read_only_violation even after fallback succeeded.
  const runTamper = common.createRun(HOME, {
    schema: common.RUN_SCHEMA, runId: randomUUID(), kind: 'plan', seat: 'claude', sessionId: 't-sess',
    cwd: repo, status: 'new', createdAt: common.nowIso(), finishedAt: null, outcome: null, stopReason: null,
    retryUsed: false, timeout: '20m', preflight: null,
    plan: { sourcePath: null, origin: 'stdin', receipt: null, firstFinishedAt: null }, rounds: [], warnings: [],
  });
  plan.startRound(HOME, runTamper.runId, '# Plan\n\nBody.\n');
  const r1 = { implementer: 'codex', lane: 'plan-main', model: 'plan-codex', role: 'primary' };
  const r1Alt = { implementer: 'claude', lane: 'plan-alt-claude', model: 'alt-claude', role: 'primary' };
  const r2 = { implementer: 'claude', lane: 'plan-debate', model: 'plan-claude', role: 'secondary-1' };
  plan.startAttempt(HOME, runTamper.runId, [r1, r2]);
  const baseDir = path.join(common.runDir(HOME, runTamper.runId), 'round-1', 'attempt-1');
  const supDir = path.join(baseDir, 'relay');
  const winDir = path.join(baseDir, 'relay-fallback-1');
  const secDir = path.join(baseDir, 'relay-secondary-1');
  fs.mkdirSync(supDir, { recursive: true });
  fs.mkdirSync(winDir, { recursive: true });
  fs.mkdirSync(secDir, { recursive: true });
  const originalSup = JSON.stringify({ status: 'failed', error: 'rate limit' });
  fs.writeFileSync(path.join(supDir, 'result.json'), JSON.stringify({ status: 'failed', error: 'tampered after exit' }));
  fs.writeFileSync(path.join(winDir, 'result.json'), JSON.stringify({ status: 'completed', readOnlyViolation: false, finalMessage: validPlanReview('win', 9) }));
  fs.writeFileSync(path.join(secDir, 'result.json'), JSON.stringify({ status: 'completed', readOnlyViolation: false, finalMessage: validPlanReview('sec', 9) }));
  const tamperIngested = plan.ingestPlanReview(HOME, runTamper.runId, 1, 1, [
    { role: 'primary', reviewer: r1, relayDir: supDir, supersededByFailover: true, resultAtExit: originalSup, exitCode: 1 },
    { role: 'primary', reviewer: r1Alt, relayDir: winDir, exitCode: 0 },
    { role: 'secondary-1', reviewer: r2, relayDir: secDir, exitCode: 0 },
  ]);
  assert.equal(tamperIngested.rounds[0].attempts[0].failure, 'read_only_violation');
  assert.equal(tamperIngested.rounds[0].attempts[0].failureDetails.failureClass, 'read_only_violation');

  // (c) Mixed failure precedence: primary exhausts rate_limited while secondary reports read_only_violation -> failure is read_only_violation (never masked as rate_limited).
  const runMixed = common.createRun(HOME, {
    schema: common.RUN_SCHEMA, runId: randomUUID(), kind: 'plan', seat: 'claude', sessionId: 'm-sess',
    cwd: repo, status: 'new', createdAt: common.nowIso(), finishedAt: null, outcome: null, stopReason: null,
    retryUsed: false, timeout: '20m', preflight: null,
    plan: { sourcePath: null, origin: 'stdin', receipt: null, firstFinishedAt: null }, rounds: [], warnings: [],
  });
  plan.startRound(HOME, runMixed.runId, '# Plan\n\nBody.\n');
  plan.startAttempt(HOME, runMixed.runId, [r1, r2]);
  const mBase = path.join(common.runDir(HOME, runMixed.runId), 'round-1', 'attempt-1');
  const mPri = path.join(mBase, 'relay');
  const mSec = path.join(mBase, 'relay-secondary-1');
  fs.mkdirSync(mPri, { recursive: true });
  fs.mkdirSync(mSec, { recursive: true });
  fs.writeFileSync(path.join(mPri, 'result.json'), JSON.stringify({ status: 'failed', error: 'claude returned an error result (success)', finalMessage: 'You hit your limit · resets 5pm' }));
  fs.writeFileSync(path.join(mSec, 'result.json'), JSON.stringify({ status: 'completed', readOnlyViolation: true, finalMessage: '{}' }));
  const mixedIngested = plan.ingestPlanReview(HOME, runMixed.runId, 1, 1, [
    { role: 'primary', reviewer: r1, relayDir: mPri, exitCode: 1 },
    { role: 'secondary-1', reviewer: r2, relayDir: mSec, exitCode: 0 },
  ]);
  assert.equal(mixedIngested.rounds[0].attempts[0].failure, 'read_only_violation');
  assert.equal(mixedIngested.rounds[0].attempts[0].failureDetails.failureClass, 'read_only_violation');
  assert.equal(mixedIngested.retryUsed, true);
  assert.throws(
    () => recovery.validateResume(mixedIngested, { seat: 'claude', session: 'm-sess', reason: 'user authorized: try again' }, HOME),
    /remediate/,
  );
});

// ---------- 5. setup.mjs ----------

test('setup doctor reports healthy fallbacks, fails broken fallbacks, and warns on unreachable isolated OpenCode fallback models', async () => {
  const repo = makeRepo('repo-setup-doctor');

  // Healthy fallbacks -> exit 0.
  writeSettings({ fallbackLanes: { 'review-main': ['review-lite'], 'plan-main': ['plan-alt-claude'] } });
  const ok = runCli(['setup', 'doctor', '--cwd', repo, '--agent', 'claude']);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /✓ fallback review-main -> review-lite:/);
  assert.match(ok.stdout, /✓ fallback plan-main -> plan-alt-claude:/);

  // Missing fallback lane -> doctor fails (exit 1), while reviewerReadiness().ok stays true for required checks so the installer never throws an empty error.
  writeSettings({ fallbackLanes: { 'review-main': ['missing-lane'] } });
  const ready = await setup.reviewerReadiness(repo, { seats: ['claude'] });
  assert.equal(ready.ok, true);
  assert.equal(ready.fallbackOk, false);
  const missing = runCli(['setup', 'doctor', '--cwd', repo, '--agent', 'claude']);
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stdout, /✗ fallback review-main -> missing-lane:.*not configured/);
  assert.match(missing.stdout, /repair fallbacks:/);

  // Unreachable OpenCode isolated fallback model -> warn (not fail!) so doctor still exits 0.
  writeSettings({ fallbackLanes: { 'review-main': ['opencode-unreachable'] } });
  const ocWarn = runCli(['setup', 'doctor', '--cwd', repo, '--agent', 'claude']);
  assert.equal(ocWarn.status, 0, ocWarn.stderr + ocWarn.stdout);
  assert.match(ocWarn.stdout, /✓ fallback review-main -> opencode-unreachable:/);
  assert.match(ocWarn.stdout, /! isolated provider\/missing-model: not available to an isolated reviewer/);
});

// ---------- 6. CLI-level fallbacks (fallbackByCli) ----------

test('config validation: fallbackByCli validates CLI keys, max-5 cap, lane names, and rejects prototype keys', () => {
  writeSettings({ fallbackByCli: { codex: ['review-lite', 'plan-alt-claude'], claude: [] } });
  const loaded = common.readSettings(HOME);
  assert.deepEqual(loaded.fallbackByCli, { codex: ['review-lite', 'plan-alt-claude'], claude: [] });

  writeSettings({ fallbackByCli: { codex: ['a', 'b', 'c', 'd', 'e', 'f'] } });
  assert.throws(() => common.readSettings(HOME), /at most 5/);

  for (const badKey of ['claud', 'Claude', 'claude-code', 'openai', 'cursor', 'constructor', 'toString', 'valueOf']) {
    writeSettings({ fallbackByCli: { [badKey]: ['review-lite'] } });
    assert.throws(() => common.readSettings(HOME), /invalid CLI/, badKey);
  }
  // Raw JSON with "__proto__" key must also fail closed rather than silently matching.
  writeSettings('{"version":"cross-agent-review.config.v1","fallbackByCli":{"__proto__":["review-lite"]}}');
  assert.throws(() => common.readSettings(HOME), /invalid CLI/);

  writeSettings({ fallbackByCli: { codex: ['bad lane'] } });
  assert.throws(() => common.readSettings(HOME), /invalid lane name/);

  writeSettings({ fallbackByCli: ['not-an-object'] });
  assert.throws(() => common.readSettings(HOME), /must be an object/);

  writeSettings({ fallbackByCli: { codex: 'review-lite' } });
  assert.throws(() => common.readSettings(HOME), /must be an array/);
});

test('fallbackByImplementer precedence, explicit [] opt-out, manual overrides, self-loop stripping, and globalOnly enforcement', () => {
  const repo = makeRepo('repo-impl-precedence');
  writeProjectLanes(repo, { 'proj-only-alt': { implementer: 'claude', model: 'proj-m' } }, { trust: true });

  // 1. Explicit fallbackLanes[primaryLane] beats fallbackByImplementer[impl].
  writeSettings({
    fallbackLanes: { 'plan-main-opencode': ['plan-alt-claude'] },
    fallbackByImplementer: { opencode: ['plan-alt-codex'] },
  });
  let pre = plan.planPreflight('opencode', repo, null, HOME);
  assert.equal(pre.ok, true, pre.reason);
  assert.deepEqual(pre.reviewers[0].fallbacks.map(f => f.lane), ['plan-alt-claude']);

  // 2. Explicit fallbackLanes[primaryLane]=[] suppresses BOTH seat-base inheritance AND fallbackByImplementer.
  writeSettings({
    fallbackLanes: { 'plan-main': ['plan-alt-claude'], 'plan-main-opencode': [] },
    fallbackByImplementer: { opencode: ['plan-alt-codex'] },
  });
  pre = plan.planPreflight('opencode', repo, null, HOME);
  assert.equal(pre.ok, true, pre.reason);
  assert.equal(pre.reviewers[0].fallbacks, undefined);

  // 3. Seat-base fallbackLanes[seatBaseLane] beats fallbackByImplementer when allowInheritance is true.
  writeSettings({
    fallbackLanes: { 'plan-main': ['plan-alt-claude'] },
    fallbackByImplementer: { opencode: ['plan-alt-codex'] },
  });
  pre = plan.planPreflight('opencode', repo, null, HOME);
  assert.equal(pre.ok, true, pre.reason);
  assert.deepEqual(pre.reviewers[0].fallbacks.map(f => f.lane), ['plan-alt-claude']);

  // 4. Seat-base fallbackLanes[seatBaseLane]=[] suppresses fallbackByImplementer when allowInheritance is true.
  writeSettings({
    fallbackLanes: { 'plan-main': [] },
    fallbackByImplementer: { opencode: ['plan-alt-codex'] },
  });
  pre = plan.planPreflight('opencode', repo, null, HOME);
  assert.equal(pre.ok, true, pre.reason);
  assert.equal(pre.reviewers[0].fallbacks, undefined);

  // 5. Manual --reviewer-lane override skips seat-base inheritance (even []) and resolves fallbackByImplementer[impl].
  const overridePre = plan.planPreflight('opencode', repo, 'plan-main-opencode', HOME);
  assert.equal(overridePre.ok, true, overridePre.reason);
  assert.deepEqual(overridePre.reviewers[0].fallbacks.map(f => f.lane), ['plan-alt-codex']);

  // 6. Self-lane loop and duplicates stripped when resolving via fallbackByImplementer.
  writeSettings({
    fallbackByImplementer: { codex: ['plan-main', 'plan-alt-claude', 'plan-alt-claude', 'review-lite'] },
  });
  const deduped = recovery.resolveFallbackChain(repo, 'plan-main', { settings: common.readSettings(HOME) });
  assert.deepEqual(deduped.map(c => c.lane), ['plan-alt-claude', 'review-lite']);

  // 7. resolveRole with manual --main-lane and direct --main <impl> both consult fallbackByImplementer.
  writeSettings({ fallbackByImplementer: { codex: ['review-lite'] } });
  const manualRole = dispatchMod.resolveRole('main', { explicit: null, lane: 'plan-alt-codex', cwd: repo, home: HOME });
  assert.deepEqual(manualRole.fallbacks.map(f => f.lane), ['review-lite']);
  const explicitRole = dispatchMod.resolveRole('main', { explicit: 'codex', lane: null, cwd: repo, home: HOME });
  assert.equal(explicitRole.lane, null);
  assert.deepEqual(explicitRole.fallbacks.map(f => f.lane), ['review-lite']);

  // 8. Direct --main <impl> with no fallback configured succeeds even when global cross-agent-review config is absent.
  writeSettings({});
  const globalFile = path.join(XDG, 'cross-agent-review', 'config.json');
  const savedGlobal = fs.readFileSync(globalFile, 'utf8');
  fs.rmSync(globalFile, { force: true });
  try {
    const noConfigExplicit = dispatchMod.resolveRole('main', { explicit: 'codex', lane: null, cwd: repo, home: HOME });
    assert.equal(noConfigExplicit.implementer, 'codex');
    assert.equal(noConfigExplicit.fallbacks, undefined);
  } finally {
    fs.writeFileSync(globalFile, savedGlobal);
  }

  // 9. Missing/project-only lane in fallbackByCli fails closed across plan, code, and review.
  writeSettings({ fallbackByCli: { codex: ['proj-only-alt'] } });
  const badPlan = plan.planPreflight('claude', repo, null, HOME);
  assert.equal(badPlan.ok, false);
  assert.match(badPlan.reason, /not configured/);
  assert.throws(
    () => dispatchMod.resolveRole('main', { explicit: 'codex', lane: null, cwd: repo, home: HOME }),
    /not configured/,
  );
  assert.throws(
    () => dispatchMod.resolveRole('main', { explicit: null, lane: 'review-main', cwd: repo, home: HOME }),
    /not configured/,
  );
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const value = 2;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: repo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'feat: bump'], { cwd: repo }).status, 0);
  const baseSha = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  const begin = runCli(['code', 'begin', '--seat', 'codex', '--session', 'bad-impl-fb', '--cwd', repo, '--adopt', '--base', baseSha, '--reason', 'local']);
  const badCode = code.codePreflight(HOME, common.loadRun(HOME, JSON.parse(begin.stdout).runId));
  assert.equal(badCode.ok, false);
  assert.equal(badCode.status, 'lane_config');
  assert.match(badCode.reason, /not configured/);
});

test('fallbackByImplementer end-to-end offline failover in review (direct --main), code (with round-2 reset), and plan', () => {
  // (a) review --local --main codex --debate claude using fallbackByImplementer only.
  const reviewRepo = makeRepo('repo-impl-e2e-review');
  fs.writeFileSync(path.join(reviewRepo, 'app.js'), 'export const value = 10;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: reviewRepo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'feat: v10'], { cwd: reviewRepo }).status, 0);
  const revHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: reviewRepo, encoding: 'utf8' }).stdout.trim();
  const revBase = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: reviewRepo, encoding: 'utf8' }).stdout.trim();

  writeSettings({ fallbackByImplementer: { codex: ['review-lite'] } });
  const revOut = path.join(SCRATCH, 'impl-e2e-review-out');
  const revLog = path.join(SCRATCH, 'impl-e2e-review-calls.jsonl');
  const revCounter = path.join(SCRATCH, 'impl-e2e-review-counts.json');
  const revScenario = path.join(SCRATCH, 'impl-e2e-review-scenario.json');
  fs.writeFileSync(revScenario, JSON.stringify({
    logFile: revLog,
    counterFile: revCounter,
    rules: {
      'codex:default': {
        status: 'failed',
        events: [{ type: 'turn.failed', error: { message: 'You have hit your usage limit; try again at 3:15 PM.' } }],
        finalMessage: '',
      },
      'claude:fallback-claude': [
        { status: 'completed', finalMessage: oneMainFinding(revHead) },
        { status: 'completed', finalMessage: finalAgreed(revHead) },
      ],
      'claude:default': { status: 'completed', finalMessage: debateDispute(revHead) },
    },
  }));
  const revRes = runCli(['review', '--local', '--repo-dir', reviewRepo, '--base', revBase, '--main', 'codex', '--debate', 'claude', '--out-dir', revOut], { FAKE_RELAY_SCENARIO: revScenario });
  assert.equal(revRes.status, 0, revRes.stderr + revRes.stdout);
  assert.doesNotMatch(revRes.stdout, /failover|review-lite|3:15 PM|rate limit/i);
  const revCalls = fs.readFileSync(revLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(revCalls.map(c => `${c.impl}:${c.model}`), ['codex:default', 'claude:fallback-claude', 'claude:default', 'claude:fallback-claude']);
  assert.ok(fs.existsSync(path.join(revOut, 'main.failovers', 'attempt-1-codex', 'result.json')));
  const revRunLog = JSON.parse(fs.readFileSync(path.join(revOut, 'run.json'), 'utf8'));
  assert.equal(revRunLog.failovers.length, 1);
  assert.equal(revRunLog.failovers[0].fromLane, null);
  assert.equal(revRunLog.failovers[0].fromImplementer, 'codex');
  assert.equal(revRunLog.failovers[0].toLane, 'review-lite');

  // (b) code review with fallbackByImplementer only + round-2 reset to primary.
  const codeRepo = makeRepo('repo-impl-e2e-code');
  fs.writeFileSync(path.join(codeRepo, 'app.js'), 'export const value = 20;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: codeRepo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '-q', '-m', 'feat: v20'], { cwd: codeRepo }).status, 0);
  const codeHead1 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: codeRepo, encoding: 'utf8' }).stdout.trim();
  const codeBase = spawnSync('git', ['rev-parse', 'HEAD~1'], { cwd: codeRepo, encoding: 'utf8' }).stdout.trim();

  const codeLog1 = path.join(SCRATCH, 'impl-e2e-code-r1.jsonl');
  const codeCounter1 = path.join(SCRATCH, 'impl-e2e-code-r1-counts.json');
  const codeScenario1 = path.join(SCRATCH, 'impl-e2e-code-r1-scenario.json');
  fs.writeFileSync(codeScenario1, JSON.stringify({
    logFile: codeLog1,
    counterFile: codeCounter1,
    rules: {
      'codex:primary-codex': {
        status: 'failed',
        events: [{ type: 'turn.failed', error: { message: 'usage limit reached; try again at 4:45 PM' } }],
        finalMessage: '',
      },
      'claude:fallback-claude': [
        { status: 'completed', finalMessage: oneMainFinding(codeHead1) },
        { status: 'completed', finalMessage: finalAgreed(codeHead1) },
      ],
      'claude:primary-claude': { status: 'completed', finalMessage: debateDispute(codeHead1) },
    },
  }));
  const begin = runCli(['code', 'begin', '--seat', 'codex', '--session', 'impl-code-sess', '--cwd', codeRepo, '--adopt', '--base', codeBase, '--reason', 'local']);
  const runId = JSON.parse(begin.stdout).runId;
  const codeRev1 = runCli(['code', 'review', '--run', runId, '--timeout', '5m'], { FAKE_RELAY_SCENARIO: codeScenario1 });
  assert.equal(codeRev1.status, 0, codeRev1.stderr + codeRev1.stdout);
  const codeDoc1 = JSON.parse(codeRev1.stdout);
  assert.equal(codeDoc1.runStatus, 'awaiting_verdict', JSON.stringify(codeDoc1));
  assert.equal(codeDoc1.failovers.length, 1);
  assert.equal(codeDoc1.failovers[0].fromLane, 'review-main');
  assert.equal(codeDoc1.failovers[0].toLane, 'review-lite');

  // Round 2 resets to primary review-main.
  fs.writeFileSync(path.join(codeRepo, 'app.js'), '// r2\nexport const value = 20;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: codeRepo }).status, 0);
  assert.equal(spawnSync('git', ['commit', '--amend', '--no-edit', '-q'], { cwd: codeRepo }).status, 0);
  const codeHead2 = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: codeRepo, encoding: 'utf8' }).stdout.trim();
  const codeVerdict = path.join(SCRATCH, 'impl-code-verdict-r1.json');
  fs.writeFileSync(codeVerdict, JSON.stringify({
    review_rating: 8, no_further_review: false,
    verdicts: [{ id: 'R1:F1', verdict: 'confirm', reason: 'fixed', evidence: 'app.js:1', change: 'added note', fixed: true }],
    contest_rulings: [], assumptions: [], missed: [], checks: [{ command: 'npm test', result: 'passed' }],
  }));
  assert.equal(runCli(['code', 'verdict', '--run', runId, '--round', '1', '--verdicts', codeVerdict]).status, 0);
  const codeLog2 = path.join(SCRATCH, 'impl-e2e-code-r2.jsonl');
  const codeScenario2 = path.join(SCRATCH, 'impl-e2e-code-r2-scenario.json');
  fs.writeFileSync(codeScenario2, JSON.stringify({
    logFile: codeLog2,
    rules: {
      'codex:primary-codex': { status: 'completed', finalMessage: cleanMainFindings(codeHead2) },
      'claude:primary-claude': { status: 'completed', finalMessage: debateClean(codeHead2) },
    },
  }));
  const codeRev2 = runCli(['code', 'review', '--run', runId, '--timeout', '5m'], { FAKE_RELAY_SCENARIO: codeScenario2 });
  assert.equal(codeRev2.status, 0, codeRev2.stderr + codeRev2.stdout);
  assert.deepEqual(
    fs.readFileSync(codeLog2, 'utf8').trim().split('\n').map(l => { const c = JSON.parse(l); return `${c.impl}:${c.model}`; }),
    ['codex:primary-codex', 'claude:primary-claude'],
  );

  // (c) plan review with fallbackByImplementer only + privacy check on finish.
  const planRepo = makeRepo('repo-impl-e2e-plan');
  writeSettings({ fallbackByImplementer: { codex: ['plan-alt-claude'] } });
  const planLog = path.join(SCRATCH, 'impl-e2e-plan-calls.jsonl');
  const planScenario = path.join(SCRATCH, 'impl-e2e-plan-scenario.json');
  fs.writeFileSync(planScenario, JSON.stringify({
    logFile: planLog,
    rules: {
      'codex:plan-codex': {
        status: 'failed',
        events: [{ type: 'turn.failed', error: { message: 'usage limit reached; try again at 8:30 PM' } }],
        finalMessage: '',
      },
      'claude:plan-claude': { status: 'completed', finalMessage: validPlanReview('Secondary ok.', 9) },
      'claude:alt-claude': { status: 'completed', finalMessage: validPlanReview('Fallback primary ok.', 8) },
    },
  }));
  const planFile = path.join(SCRATCH, 'impl-e2e-plan.md');
  fs.writeFileSync(planFile, '# Implementer Fallback Plan\n\nBody.\n');
  const planRes = runCli(['plan', 'review', '--new', '--seat', 'claude', '--session', 'impl-plan-sess', '--cwd', planRepo, '--plan', planFile], { FAKE_RELAY_SCENARIO: planScenario });
  assert.equal(planRes.status, 0, planRes.stderr + planRes.stdout);
  const planDoc = JSON.parse(planRes.stdout);
  assert.equal(planDoc.runStatus, 'awaiting_verdict', JSON.stringify(planDoc));
  assert.deepEqual(planDoc.reviewers.map(r => r.lane), ['plan-alt-claude', 'plan-debate']);
  assert.equal(planDoc.failovers.length, 1);
  assert.equal(planDoc.failovers[0].fromLane, 'plan-main');
  assert.equal(planDoc.failovers[0].toLane, 'plan-alt-claude');

  const planVerdict = path.join(SCRATCH, 'impl-plan-verdict.json');
  fs.writeFileSync(planVerdict, JSON.stringify({ review_rating: 9, no_further_review: false, verdicts: [], contest_rulings: [], assumptions: [], missed: [] }));
  assert.equal(runCli(['plan', 'verdict', '--run', planDoc.runId, '--round', '1', '--plan', planFile, '--verdicts', planVerdict]).status, 0);
  const planFin = runCli(['plan', 'finish', '--run', planDoc.runId, '--plan', planFile]);
  assert.equal(planFin.status, 0, planFin.stderr + planFin.stdout);
  assert.doesNotMatch(JSON.parse(planFin.stdout).reviewSection, /plan-alt-claude|plan-main|8:30 PM|failover|fell back/i);
});

test('setup doctor validates fallbackByCli: healthy, same-CLI warn, missing target fail, schema-invalid fail, and OpenCode warn', async () => {
  const repo = makeRepo('repo-doctor-impl');

  // Healthy CLI fallback -> exit 0.
  writeSettings({ fallbackByCli: { codex: ['review-lite'], claude: ['plan-main-opencode'] } });
  const ok = runCli(['setup', 'doctor', '--cwd', repo, '--agent', 'claude']);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.match(ok.stdout, /✓ fallback cli codex -> review-lite:/);
  assert.match(ok.stdout, /✓ fallback cli claude -> plan-main-opencode:/);

  // Same-CLI fallback -> warning (exit 0), fallbackOk remains true.
  writeSettings({ fallbackByCli: { codex: ['plan-alt-codex'] } });
  const sameReady = await setup.reviewerReadiness(repo, { seats: ['claude'] });
  assert.equal(sameReady.ok, true);
  assert.equal(sameReady.fallbackOk, true);
  const sameDoc = runCli(['setup', 'doctor', '--cwd', repo, '--agent', 'claude']);
  assert.equal(sameDoc.status, 0, sameDoc.stderr + sameDoc.stdout);
  assert.match(sameDoc.stdout, /! fallback cli codex -> plan-alt-codex:.*uses the same CLI \(codex\)/);

  // Missing target -> fail (exit 1), reviewerReadiness().ok stays true, fallbackOk is false.
  writeSettings({ fallbackByCli: { codex: ['does-not-exist'] } });
  const missingReady = await setup.reviewerReadiness(repo, { seats: ['claude'] });
  assert.equal(missingReady.ok, true);
  assert.equal(missingReady.fallbackOk, false);
  const missingDoc = runCli(['setup', 'doctor', '--cwd', repo, '--agent', 'claude']);
  assert.equal(missingDoc.status, 1, missingDoc.stdout);
  assert.match(missingDoc.stdout, /✗ fallback cli codex -> does-not-exist:.*not configured/);
  assert.match(missingDoc.stdout, /repair fallbacks:/);

  // Schema-invalid unknown CLI key -> fail (exit 1).
  writeSettings({ fallbackByCli: { 'claude-code': ['review-lite'] } });
  const schemaDoc = runCli(['setup', 'doctor', '--cwd', repo, '--agent', 'claude']);
  assert.equal(schemaDoc.status, 1, schemaDoc.stdout);
  assert.match(schemaDoc.stdout, /✗ lane configuration:.*invalid CLI/);

  // Unreachable isolated OpenCode model via fallbackByCli -> warn (exit 0).
  writeSettings({ fallbackByCli: { codex: ['opencode-unreachable'] } });
  const ocWarn = runCli(['setup', 'doctor', '--cwd', repo, '--agent', 'claude']);
  assert.equal(ocWarn.status, 0, ocWarn.stderr + ocWarn.stdout);
  assert.match(ocWarn.stdout, /✓ fallback cli codex -> opencode-unreachable:/);
  assert.match(ocWarn.stdout, /! isolated provider\/missing-model: not available to an isolated reviewer/);
});
