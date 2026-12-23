// claude.mjs — native read-only Claude Code CLI reviewer runner (`claude -p --permission-mode plan`).
// Node built-ins only (Node 18+, macOS/Linux).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { CLAUDE_EFFORT } from '../config.mjs';
import {
  RESULT_SCHEMA, SAFE_CLAUDE_MODEL, SAFE_SESSION,
  parseDurationMs, writeJsonAtomic, readStderrTail, gitTouchedFiles,
  findBinaryOnPath, probeVersionAsync, makeEventScanner,
  captureReadOnlyTripwire, evaluateReadOnlyTripwire,
  parseExtraArgs, runChildProcess,
} from '../runner.mjs';

const EFFORT_SET = new Set(CLAUDE_EFFORT);
const READ_TOOLS = ['Read', 'Glob', 'Grep'];
const WEB_TOOLS = { off: [], search: ['WebSearch'], full: ['WebSearch', 'WebFetch'] };

function eventSessionId(event) {
  return (
    event.session_id
    ?? event.sessionId
    ?? (event.session && (event.session.id ?? event.session.session_id))
    ?? null
  );
}

function handleEvent(event, state, run) {
  if (!event || typeof event !== 'object') return;
  const sessionId = eventSessionId(event);
  if (typeof sessionId === 'string' && sessionId) state.sessionId = sessionId;

  if (event.type === 'system' && event.subtype === 'init') {
    const mode = event.permissionMode ?? event.permission_mode;
    if (typeof mode === 'string' && mode) state.permissionMode = mode;
  }

  if (event.type !== 'result') return;
  state.sawResult = true;
  state.resultSubtype = typeof event.subtype === 'string' ? event.subtype : null;
  state.resultIsError = event.is_error === true
    || (state.resultSubtype !== null && /^error(?:_|$)/i.test(state.resultSubtype));
  state.finalMessage = typeof event.result === 'string' ? event.result : '';
  state.usage = event.usage && typeof event.usage === 'object' ? event.usage : null;

  const cost = event.total_cost_usd ?? event.cost_usd;
  state.totalCostUsd = typeof cost === 'number' && Number.isFinite(cost) ? cost : null;
  const turns = event.num_turns ?? event.numTurns;
  state.numTurns = typeof turns === 'number' && Number.isFinite(turns) ? turns : null;
  fs.writeFileSync(run.finalPath, state.finalMessage, 'utf8');
}

export function buildClaudeArgv({ model, effort, session, settingsPath, web = 'off' }) {
  const argv = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--tools', [...READ_TOOLS, ...WEB_TOOLS[web]].join(','),
    ...(web === 'off' ? [] : ['--allowedTools', WEB_TOOLS[web].join(',')]), // plan mode asks before a search
    '--strict-mcp-config',
    '--disallowedTools', 'mcp__*',
    '--disable-slash-commands',
    '--settings', settingsPath,
    '--permission-mode', 'plan',
  ];
  if (session) argv.push('--resume', session);
  if (model) argv.push('--model', model);
  if (effort) argv.push('--effort', effort);
  return argv;
}

export async function runClaude({
  dials = {},
  briefPath,
  brief,
  cwd,
  outDir,
  timeout = null,
  extraArgs = [],
  web = 'off',
  env = process.env,
  inheritStderr = false,
}) {
  const started = Date.now();
  const startedAt = new Date().toISOString();
  const extra = parseExtraArgs(extraArgs);
  const model = dials.model ?? null;
  const effort = dials.effort ?? null;
  const session = extra.session;

  if (model !== null && !SAFE_CLAUDE_MODEL.test(model)) {
    throw new Error('--model contains unsupported characters (allowed: letters, digits, . _ : @ / [ ] -)');
  }
  if (effort !== null && !EFFORT_SET.has(effort)) {
    throw new Error(`invalid --effort "${effort}" (expected: ${CLAUDE_EFFORT.join(', ')})`);
  }
  if (session !== null && !SAFE_SESSION.test(session)) {
    throw new Error('--session contains unsupported characters (allowed: letters, digits, . _ : -)');
  }
  const timeoutMs = timeout === null || timeout === undefined ? null : parseDurationMs(timeout);
  if (timeout !== null && timeout !== undefined && timeoutMs === null) {
    throw new Error(`--timeout "${timeout}" is invalid or too long; use a positive h/m/s duration no longer than about 24 days`);
  }

  const briefText = brief !== undefined ? brief : fs.readFileSync(briefPath, 'utf8');
  if (!briefText.trim()) throw new Error('empty brief');

  fs.mkdirSync(outDir, { recursive: true });
  const run = {
    startedAt,
    outDir,
    briefPath: path.join(outDir, 'brief.txt'),
    eventsPath: path.join(outDir, 'events.jsonl'),
    finalPath: path.join(outDir, 'final.txt'),
    stderrPath: path.join(outDir, 'stderr.txt'),
    settingsPath: path.join(outDir, 'profile.json'),
    resultPath: path.join(outDir, 'result.json'),
  };
  fs.writeFileSync(run.briefPath, briefText, 'utf8');
  fs.writeFileSync(run.eventsPath, '', 'utf8');
  fs.writeFileSync(run.finalPath, '', 'utf8');
  fs.writeFileSync(run.stderrPath, '', 'utf8');
  fs.writeFileSync(run.settingsPath, `${JSON.stringify({ disableClaudeAiConnectors: true, permissions: { deny: [] } }, null, 2)}\n`, 'utf8');

  const excludedPaths = [run.briefPath, run.eventsPath, run.finalPath, run.stderrPath, run.settingsPath, run.resultPath];
  const tripwire = captureReadOnlyTripwire(cwd, excludedPaths);

  const childEnv = { ...env };
  delete childEnv.CLAUDECODE;

  const state = {
    sessionId: null,
    permissionMode: null,
    sawResult: false,
    resultSubtype: null,
    resultIsError: false,
    finalMessage: '',
    usage: null,
    totalCostUsd: null,
    numTurns: null,
  };

  let claudeVersion = null;
  const writeResult = (extraFields) => {
    const doc = {
      schema: RESULT_SCHEMA,
      lane: null,
      laneSource: null,
      tool: 'claude',
      workdir: cwd,
      model,
      effort,
      maxTurns: null,
      maxBudgetUsd: null,
      timeout,
      readOnly: true,
      resumed: Boolean(session),
      resumeLast: false,
      permissionMode: state.permissionMode || 'plan',
      toolSurface: [...READ_TOOLS, ...WEB_TOOLS[web]],
      shellSandbox: 'not-applicable',
      dangerouslySkipPermissions: false,
      claudeVersion,
      sessionId: state.sessionId,
      resultSubtype: state.resultSubtype,
      numTurns: state.numTurns,
      usage: state.usage,
      totalCostUsd: state.totalCostUsd,
      startedAt: run.startedAt,
      finishedAt: new Date().toISOString(),
      briefPath: run.briefPath,
      eventsPath: run.eventsPath,
      finalPath: run.finalPath,
      stderrPath: run.stderrPath,
      settingsPath: run.settingsPath,
      ...extraFields,
      readOnlyViolation: evaluateReadOnlyTripwire(tripwire, cwd),
    };
    writeJsonAtomic(run.resultPath, doc);
    return doc;
  };

  const binary = findBinaryOnPath('claude', childEnv, cwd);
  if (!binary) {
    const result = writeResult({
      status: 'claude_unavailable',
      exitCode: 127,
      signal: null,
      finalMessage: '',
      touchedFiles: gitTouchedFiles(cwd),
    });
    const msg = 'relay: `claude` not found on PATH. Install Claude Code and run `claude auth login`.\n';
    if (inheritStderr) process.stderr.write(msg);
    return { exitCode: 127, signal: null, stderrTail: msg.trim(), result, seconds: Math.round((Date.now() - started) / 1000) };
  }

  const probe = await probeVersionAsync(binary, 15_000, childEnv);
  if (!probe.version && !probe.error) {
    const result = writeResult({
      status: 'claude_unavailable',
      exitCode: 127,
      signal: null,
      finalMessage: '',
      touchedFiles: gitTouchedFiles(cwd),
    });
    return { exitCode: 127, signal: null, stderrTail: '', result, seconds: Math.round((Date.now() - started) / 1000) };
  }
  claudeVersion = probe.version || 'unknown';

  const argv = buildClaudeArgv({ model, effort, session, settingsPath: run.settingsPath, web });
  const stdoutDecoder = new StringDecoder('utf8');
  const scan = makeEventScanner((event) => handleEvent(event, state, run));

  const outcome = await runChildProcess({
    binary,
    argv,
    cwd,
    env: childEnv,
    brief: briefText,
    timeoutMs,
    stderrPath: run.stderrPath,
    inheritStderr,
    onStdoutChunk(chunk) {
      fs.appendFileSync(run.eventsPath, chunk);
      scan(stdoutDecoder.write(chunk));
    },
    onAbortBuild(sig, exitCode) {
      writeResult({
        status: 'aborted',
        exitCode,
        signal: sig,
        finalMessage: state.finalMessage,
        touchedFiles: gitTouchedFiles(cwd),
        stderrTail: readStderrTail(run.stderrPath),
        error: `the relay was killed by ${sig}; claude was terminated with it — inspect the working tree before re-dispatching`,
      });
    },
    onErrorBuild(err) {
      const unavailable = err && err.code === 'ENOENT';
      const tail = unavailable ? [] : readStderrTail(run.stderrPath);
      const exitCode = unavailable ? 127 : 1;
      const result = writeResult({
        status: unavailable ? 'claude_unavailable' : 'failed',
        exitCode,
        signal: null,
        finalMessage: state.finalMessage,
        touchedFiles: gitTouchedFiles(cwd),
        ...(unavailable ? {} : { stderrTail: tail }),
        error: String(err?.message ?? err),
      });
      return { exitCode, signal: null, stderrTail: tail.join('\n'), result };
    },
    onCloseBuild({ code, signal, watchdogFired }) {
      scan(stdoutDecoder.end());
      const missingResult = !state.sawResult;
      const terminalError = state.resultIsError || missingResult;
      const succeeded = code === 0 && !watchdogFired && !terminalError;
      const mapped = code ?? (signal && os.constants.signals[signal] ? 128 + os.constants.signals[signal] : 1);
      const exitCode = succeeded ? 0 : (mapped === 0 ? 1 : mapped);
      const status = succeeded ? 'completed' : (watchdogFired ? 'timeout' : 'failed');
      let error = null;
      if (watchdogFired) {
        error = `claude did not finish within --timeout ${timeout}; killed by the relay watchdog`;
      } else if (missingResult) {
        error = 'claude exited without a terminal result event; inspect events.jsonl and stderr.txt';
      } else if (state.resultIsError) {
        error = `claude returned an error result${state.resultSubtype ? ` (${state.resultSubtype})` : ''}`;
      }
      const tail = succeeded ? [] : readStderrTail(run.stderrPath);
      const result = writeResult({
        status,
        exitCode,
        signal,
        finalMessage: state.finalMessage,
        touchedFiles: gitTouchedFiles(cwd),
        ...(succeeded ? {} : { stderrTail: tail }),
        ...(error ? { error } : {}),
      });
      return { exitCode, signal, stderrTail: tail.join('\n'), result };
    },
  });

  return { ...outcome, seconds: Math.round((Date.now() - started) / 1000) };
}
