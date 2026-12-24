import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as common from '../skills/cross-agent-review/scripts/lib/common.mjs';
import * as code from '../skills/cross-agent-review/scripts/code.mjs';
import { handleHook } from '../skills/cross-agent-review/scripts/hooks.mjs';
import { reviewerReadiness, reviewFinalReadiness } from '../skills/cross-agent-review/scripts/setup.mjs';
import { makeFakeBin, writeCrossDebateConfig } from './helpers/fake-cli.mjs';
import { commitAll, git, makeRepo, makeTmp } from './helpers/repo.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');

/** A reviewer CLI that logs its stage and dials, then answers for that stage, or fails as rules.json says. */
const stub = (implementer, version, dials, answer) => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(${JSON.stringify(version)}); process.exit(0); }
const get = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
const call = { stage, implementer: '${implementer}', effort: null, variant: null, ...${dials} };
fs.appendFileSync(process.env.CALL_LOG, JSON.stringify(call) + '\\n');
const rules = JSON.parse(fs.readFileSync(process.env.RULES_FILE, 'utf8'));
if ((rules.rateLimitModels || []).includes(call.model)) { process.stderr.write('HTTP 429 Too Many Requests; retry-after 30s\\n'); process.exit(1); }
if ((rules.failStages || []).includes(stage)) { process.stderr.write('service outage\\n'); process.exit(1); }
const text = '\`\`\`json\\n' + JSON.stringify(rules.payloads[stage]) + '\\n\`\`\`\\n';
${answer}`;
const STUBS = {
  codex: stub('codex', 'codex-cli 0.99.0', "{ model: get('-m'), effort: (args.find(a => a.startsWith('model_reasoning_effort=')) || '').split('=')[1]?.replace(/^\"|\"$/g, '') ?? null }",
    `fs.writeFileSync(get('-o'), text);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-' + stage }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }));`),
  claude: stub('claude', '2.1.0 (Claude Code)', "{ model: get('--model'), effort: get('--effort') }",
    "console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'ses-' + stage, result: text }));"),
  opencode: stub('opencode', '1.17.13', "{ model: get('--model'), variant: get('--variant') }",
    `for (const event of [{ type: 'text', part: { id: 'p1', type: 'text', text } }, { type: 'step_start', part: {} }, { type: 'step_finish', part: { cost: 0.01 } }]) console.log(JSON.stringify({ sessionID: 'ses-' + stage, ...event }));`),
};

// A blocker that the second reviewer rejects, so that the final stage always runs.
const F1 = { id: 'F1', axis: 'correctness', severity: 'blocking', confidence: 0.9, file: 'app.js', line_start: 1, line_end: 1, claim: 'b can be zero', evidence: 'no guard', recommendation: 'guard b === 0' };
const head = '0'.repeat(40);
const payloads = {
  main: { schema: 'debate-review.findings.v1', head, verdict: 'needs-attention', summary: 'Found divide-by-zero.', findings: [F1] },
  debate: { schema: 'debate-review.debate.v1', head, verdicts: [{ id: 'F1', verdict: 'refute', reason: 'b is never zero' }], new_findings: [] },
  final: { schema: 'debate-review.final.v1', head, summary: 'Agreed blocker.', findings: [{ ...F1, status: 'agreed', debate_note: 'Confirmed.' }] },
};

const savedEnv = { ...process.env };
let root, bin, home;
beforeEach(() => {
  root = makeTmp('debate-final-');
  bin = makeFakeBin(root, STUBS);
  home = path.join(root, 'state');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(root, 'home'));
  for (const name of Object.keys(process.env)) if (/^(DEBATE|DELEGATE_|CODEX_|CLAUDE|GIT_|OPENCODE_|ORCA_)/.test(name)) delete process.env[name];
  Object.assign(process.env, { HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'xdg'), DEBATE_HOME: home, DEBATE_CODEX_ISOLATE: '0', PATH: `${bin}:/usr/bin:/bin`,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', RULES_FILE: path.join(root, 'rules.json'), CALL_LOG: path.join(root, 'calls.jsonl') });
  common.resetOpencodeMajor();
  rules();
});
afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  fs.rmSync(root, { recursive: true, force: true });
});

const LEAD = { cli: 'codex', model: 'm-main', effort: 'xhigh' };
const configure = (lanes = {}, lead = LEAD) => writeCrossDebateConfig(process.env.XDG_CONFIG_HOME, { lead, challenger: { cli: 'opencode', model: 'p/m-debate', variant: 'high' }, lanes });
const rules = (extra = {}) => fs.writeFileSync(process.env.RULES_FILE, JSON.stringify({ payloads, ...extra }));
const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
/** A repository with one candidate commit after `base`. */
function candidate(name) {
  const repo = makeRepo(path.join(root, name), { 'app.js': 'export function div(a, b) { return a / b; }\n' });
  const base = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'app.js'), 'export function div(a, b) { return a / (b + 0); }\n');
  commitAll(repo, 'feat: candidate');
  return { repo, base };
}

const FINAL_LANES = {
  'review-final': { cli: 'codex', model: 'm-final', effort: 'high', fallbacks: ['fallback-final'] },
  'alt-main': { cli: 'claude', model: 'm-alt-main' },
  'alt-final': { cli: 'opencode', model: 'p/m-alt-final', variant: 'medium' },
  'fallback-main': { cli: 'claude', model: 'm-fb-main' },
  'fallback-final': { cli: 'claude', model: 'm-fb-final' },
};
const LEAD_WITH_FALLBACK = { ...LEAD, fallbacks: ['fallback-main'] };

test('review runs the final stage on review-final when it is configured, and otherwise on whichever reviewer did the main stage', () => {
  const { repo, base } = candidate('repo');
  const { 'review-final': _, ...withoutFinal } = FINAL_LANES;
  const manual = ['--main-lane', 'alt-main', '--debate-lane', 'review-debate'];
  for (const [label, { lanes = FINAL_LANES, limits = [], args = [] }, stages, finalWho] of [
    ['not configured, after the lead failed over', { lanes: withoutFinal, limits: ['m-main'] },
      ['main codex m-main xhigh', 'main claude m-fb-main', 'debate opencode p/m-debate high', 'final claude m-fb-main'], [undefined, 'fallback-main']],
    ['configured', { args: ['--global-lanes-only'] }, ['main codex m-main xhigh', 'debate opencode p/m-debate high', 'final codex m-final high'], ['review-final', 'review-final']],
    ['configured, with its own fallback chain', { limits: ['m-main', 'm-final'] },
      ['main codex m-main xhigh', 'main claude m-fb-main', 'debate opencode p/m-debate high', 'final codex m-final high', 'final claude m-fb-final'], ['review-final', 'fallback-final']],
    ['a CLI named with --main keeps the final stage', { args: ['--main', 'claude', '--debate', 'codex'] }, ['main claude', 'debate codex', 'final claude'], [undefined, null]],
    ['a lane named with --main-lane keeps the final stage', { args: manual }, ['main claude m-alt-main', 'debate opencode p/m-debate high', 'final claude m-alt-main'], [undefined, 'alt-main']],
    ['--final-lane wins over --main-lane', { args: [...manual, '--final-lane', 'alt-final'] }, ['main claude m-alt-main', 'debate opencode p/m-debate high', 'final opencode p/m-alt-final medium'], ['alt-final', 'alt-final']],
  ]) {
    configure(lanes, LEAD_WITH_FALLBACK);
    rules({ rateLimitModels: limits });
    fs.rmSync(process.env.CALL_LOG, { force: true });
    const outDir = path.join(root, 'out');
    const r = runCli('review', '--local', '--repo-dir', repo, '--base', base, '--out-dir', outDir, ...args);
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    const calls = fs.readFileSync(process.env.CALL_LOG, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.map(c => [c.stage, c.implementer, c.model, c.effort, c.variant].filter(Boolean).join(' ')), stages, label);
    const { who, stages: ran } = JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
    assert.deepEqual([who.final?.lane, ran.final.who.lane], finalWho, label);
  }
});

test('review refuses a final lane that is malformed or not configured', () => {
  const { repo, base } = candidate('repo');
  const review = (...args) => runCli('review', '--local', '--repo-dir', repo, '--base', base, '--out-dir', path.join(root, 'out'), ...args);
  configure({ 'review-final': { cli: 'opencode' } });
  const malformed = review();
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /opencode requires model/i);
  configure();
  const missing = review('--final-lane', 'no-such-final');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /lane "no-such-final" is not configured/);
  assert.doesNotMatch(missing.stderr, /--final\s+<implementer>/, 'there is no such flag');
});

/** Begin a candidate review and return helpers for its run. */
function codeRun(session) {
  const { repo, base } = candidate(session);
  const begin = runCli('code', 'begin', '--cwd', repo, '--seat', 'claude', '--session', session, '--adopt', '--base', base, '--reason', 'local unpushed branch');
  assert.equal(begin.status, 0, begin.stderr);
  const { runId } = JSON.parse(begin.stdout);
  const load = () => common.loadRun(home, runId);
  const succeed = (...args) => { const r = runCli('code', ...args, '--run', runId); assert.equal(r.status, 0, r.stderr); return load().rounds[0].attempts.at(-1); };
  return {
    repo, runId, load,
    review: (...args) => succeed('review', ...args),
    resume: (...lane) => succeed('resume', '--seat', 'claude', '--session', session, '--reason', 'user authorized: use another lane', ...lane),
  };
}
const finalAgent = attempt => attempt.agents.find(a => a.stage === 'final');

test('code review records review-final as the final reviewer, also when it fails, and fails its preflight closed when the lane is malformed', () => {
  configure(FINAL_LANES);
  const run = codeRun('sess-final');
  const refused = runCli('code', 'review', '--run', run.runId, '--final-lane', 'alt-final');
  assert.equal(refused.status, 2);
  assert.match(refused.stdout, /lane overrides require a user-authorized resume/);

  configure({ 'review-final': { cli: 'opencode' } });
  const preflight = code.codePreflight(home, run.load());
  assert.equal(preflight.ok, false);
  assert.equal(preflight.status, 'lane_config');
  assert.match(preflight.reason, /opencode requires model/i);

  configure({ 'review-final': { cli: 'codex', model: 'm-final', effort: 'high' } });
  rules({ failStages: ['final'] });
  assert.equal(finalAgent(run.review()).lane, 'review-final', 'a failed final stage is not attributed to main');
  rules();
  const attempt = run.review('--retry');
  assert.equal(attempt.reviewers.final.lane, 'review-final');
  const { lane, model, dials } = finalAgent(attempt);
  assert.deepEqual([lane, model, dials.effort], ['review-final', 'm-final', 'high']);
});

test('code resume --final-lane replaces the final reviewer, and the Stop hook accepts that flag on resume only', () => {
  configure(FINAL_LANES);
  const run = codeRun('sess-resume-final');
  rules({ failStages: ['final'] });
  run.review();
  run.review('--retry');
  assert.equal(run.load().status, 'stopped');

  const stop = command => handleHook('claude', 'Stop', { session_id: 'sess-resume-final', cwd: run.repo,
    background_tasks: [{ id: 'bg-1', type: 'shell', status: 'running', command: `node ${JSON.stringify(common.CLI)} code ${command} --final-lane alt-final` }] }, { home, env: { ...process.env } });
  const passed = stop(`resume --run ${run.runId} --seat claude --session sess-resume-final --reason "user authorized: use alt final"`);
  assert.equal(passed.note, 'background review resume starting');
  assert.equal(passed.output, null);
  const blocked = stop(`review --run ${run.runId}`);
  assert.notEqual(blocked.note, 'background review resume starting');
  assert.ok(blocked.output, 'an invalid command does not satisfy the hook');

  rules();
  const attempt = run.resume('--final-lane', 'alt-final');
  assert.equal(run.load().status, 'awaiting_verdict');
  assert.equal(attempt.reviewers.final.lane, 'alt-final');
  assert.deepEqual([finalAgent(attempt).lane, finalAgent(attempt).model], ['alt-final', 'p/m-alt-final']);
});

test('code resume --main-lane alone also moves the final stage to that lane, although review-final is configured', () => {
  configure(FINAL_LANES);
  const run = codeRun('sess-resume-main');
  rules({ failStages: ['main'] });
  run.review();
  run.review('--retry');
  rules();
  const attempt = run.resume('--main-lane', 'alt-main');
  assert.equal(attempt.reviewers.final, undefined);
  assert.deepEqual([finalAgent(attempt).lane, finalAgent(attempt).model], ['alt-main', 'm-alt-main']);
});

test('setup leaves out an unconfigured review-final, reports a configured one, and only warns when its CLI is missing', async () => {
  const { repo } = candidate('repo');
  const lead = { cli: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh' };
  const readiness = async (reviewFinal) => {
    writeCrossDebateConfig(process.env.XDG_CONFIG_HOME, { lead, challenger: { cli: 'claude' }, ...(reviewFinal ? { lanes: { 'review-final': reviewFinal } } : {}) });
    const ready = await reviewerReadiness(repo, { seats: ['claude'] });
    assert.equal(ready.ok, true);
    assert.equal(ready.optionalChecks[0].lane, 'plan-judge');
    return ready.optionalChecks.slice(1);
  };
  const doctor = (line) => {
    const r = runCli('setup', 'doctor', '--agent', 'claude', '--cwd', repo);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, line);
  };
  assert.deepEqual(await readiness(null), []);
  assert.equal(reviewFinalReadiness(repo), null);

  const [configured] = await readiness({ cli: 'codex', model: 'gpt-6.3-astra', effort: 'high' });
  assert.deepEqual([configured.lane, configured.ok, configured.entry.effort], ['review-final', true, 'high']);
  doctor(/✓ optional lane review-final: codex gpt-6\.3-astra effort=high/);

  fs.rmSync(path.join(bin, 'opencode'));
  const [missing] = await readiness({ cli: 'opencode', model: 'p/m-final' });
  assert.deepEqual([missing.lane, missing.ok], ['review-final', false]);
  assert.match(missing.error, /not on PATH/i);
  doctor(/! optional lane review-final:/);
});
