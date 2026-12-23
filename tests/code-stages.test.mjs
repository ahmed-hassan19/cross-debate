// Which reviewer stages a candidate review runs, end to end with stub reviewers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { loadRun } from '../skills/cross-agent-review/scripts/lib/common.mjs';

const CLI = path.resolve('skills/cross-agent-review/scripts/debate.mjs');
const SESSION = 'stages';
const HEAD = '0'.repeat(40);
const NOTE = { id: 'F1', axis: 'correctness', severity: 'non-blocking', confidence: 0.9, file: 'app.js', line_start: 1, line_end: 1, claim: 'b can be zero', evidence: 'no guard', recommendation: 'guard b' };

const payloads = (finding, verdict = 'confirm') => ({
  main: { schema: 'debate-review.findings.v1', head: HEAD, verdict: 'needs-attention', summary: 'One finding.', findings: [finding] },
  debate: { schema: 'debate-review.debate.v1', head: HEAD, verdicts: [{ id: 'F1', verdict, reason: 'checked' }], new_findings: [] },
  final: { schema: 'debate-review.final.v1', head: HEAD, summary: 'One finding.', findings: [{ ...finding, suggestion: undefined, status: 'agreed' }] },
});

/** Both stubs log their stage and model, then answer from rules.json: an answer, a crash, or a rate limit. */
const stub = (name) => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('${name === 'codex' ? 'codex-cli 0.99.0' : '2.1.0 (Claude Code)'}'); process.exit(0); }
const model = args[args.indexOf('${name === 'codex' ? '-m' : '--model'}') + 1];
const brief = fs.readFileSync(0, 'utf8');
const stage = brief.includes('debate-review.final.v1') ? 'final' : brief.includes('debate-review.debate.v1') ? 'debate' : 'main';
fs.appendFileSync(process.env.CALL_LOG, stage + ':' + model + '\\n');
const rules = JSON.parse(fs.readFileSync(process.env.RULES_FILE, 'utf8'));
if ((rules.limited || []).includes(model)) { process.stderr.write('HTTP 429 Too Many Requests\\n'); process.exit(1); }
if ((rules.crash || []).includes(stage)) { process.stderr.write('service outage\\n'); process.exit(1); }
const answer = '\`\`\`json\\n' + JSON.stringify(rules.payloads[stage]) + '\\n\`\`\`';
${name === 'codex' ? `fs.writeFileSync(args[args.indexOf('-o') + 1], answer);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-' + stage }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }));`
    : `console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's-' + stage, usage: { input_tokens: 7, output_tokens: 3 }, result: answer }));`}
`;

const CONFIG = { lead: { cli: 'codex', model: 'lead' }, challenger: { cli: 'claude', model: 'rival' }, lanes: { spare: { cli: 'codex', model: 'spare' } } };

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'code-stages-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  const repo = at('repo');
  const home = at('home');
  for (const dir of [repo, home, at('bin'), at('xdg', 'cross-agent-review')]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(process.execPath, at('bin', 'node'));
  for (const name of ['codex', 'claude']) fs.writeFileSync(at('bin', name), stub(name), { mode: 0o755 });
  const env = { ...process.env, PATH: `${at('bin')}:/usr/bin:/bin`, DEBATE_HOME: home, XDG_CONFIG_HOME: at('xdg'), DEBATE_CODEX_ISOLATE: '0', RULES_FILE: at('rules.json'), CALL_LOG: at('calls.txt'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  for (const name of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'DEBATE', 'DEBATE_CHILD']) delete env[name];
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', env }).trim();
  const commit = (text, ...args) => { fs.writeFileSync(path.join(repo, 'app.js'), text); git('add', '-A'); git('commit', '-q', ...args); };
  const configure = extra => fs.writeFileSync(at('xdg', 'cross-agent-review', 'config.json'), JSON.stringify({ version: 'cross-agent-review.config.v1', ...CONFIG, ...extra }));
  const rules = doc => fs.writeFileSync(at('rules.json'), JSON.stringify(doc));
  const cli = (args, extraEnv = {}) => {
    const res = spawnSync(process.execPath, [CLI, 'code', ...args], { encoding: 'utf8', env: { ...env, ...extraEnv } });
    return { ...res, doc: res.status === 0 ? JSON.parse(res.stdout) : null };
  };
  git('init', '-q', '-b', 'main');
  commit('export const div = (a, b) => a;\n', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  commit('export const div = (a, b) => a / b;\n', '-m', 'candidate');
  configure();
  const begun = cli(['begin', '--cwd', repo, '--seat', 'claude', '--session', SESSION, '--adopt', '--base', base, '--reason', 'local only']);
  assert.equal(begun.status, 0, begun.stderr);
  const { runId } = begun.doc;
  /** Run one review command and report which reviewers it started. */
  const review = (args = [], extraEnv) => {
    fs.writeFileSync(at('calls.txt'), '');
    const command = args[0] === 'resume' ? ['resume', '--run', runId, '--seat', 'claude', '--session', SESSION, '--reason', 'user authorized: try again', ...args.slice(1)] : ['review', '--run', runId, ...args];
    const res = cli(command, extraEnv);
    return { ...res, calls: fs.readFileSync(at('calls.txt'), 'utf8').split('\n').filter(Boolean) };
  };
  return { repo, home, runId, configure, rules, commit, review, run: () => loadRun(home, runId) };
}

test('a patch on a minor, confirmed finding does not start the final stage of a candidate review', (t) => {
  const s = setup(t);
  s.rules({ payloads: payloads({ ...NOTE, suggestion: 'export const div = (a, b) => (b ? a / b : 0);' }) });
  const { doc, calls } = s.review();
  assert.deepEqual(calls, ['main:lead', 'debate:rival']);
  assert.equal(doc.runStatus, 'awaiting_verdict');
  assert.deepEqual(doc.findings.map(f => [f.id, f.status, f.severity, f.recommendation]), [['R1:F1', 'agreed', 'non-blocking', 'guard b']]);
  assert.doesNotMatch(JSON.stringify(doc), /suggestion|a \/ b : 0/, 'the agent never gets the patch');
});

test('a patch still gets the final stage when the finding blocks or the reviewers disagree', (t) => {
  const patched = { ...NOTE, suggestion: 'export const div = null;' };
  for (const answers of [payloads({ ...patched, severity: 'blocking' }), payloads(patched, 'downgrade')]) {
    const s = setup(t);
    s.rules({ payloads: answers });
    assert.deepEqual(s.review().calls, ['main:lead', 'debate:rival', 'final:lead']);
  }
});
