// agy.mjs — native read-only Antigravity CLI reviewer runner (`agy` stream-json with explicit deny rules).
// Node built-ins only (Node 18+, macOS/Linux).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  RESULT_SCHEMA, SAFE_SHELL_MODEL, SAFE_SESSION, BARE_TOKEN,
  parseDurationMs, writeJsonAtomic, readStderrTail, gitTouchedFiles,
  findBinaryOnPath, probeVersionAsync, makeEventScanner,
  captureReadOnlyTripwire, evaluateReadOnlyTripwire,
  parseExtraArgs, runChildProcess,
} from '../runner.mjs';

/**
 * Headless agy ends the run with an empty answer when a tool would need a prompt, so reads are allowed outright.
 * Its default mode approves edits; these deny rules, which subagents inherit, are what keep a reviewer read-only.
 */
export const AGY_SETTINGS = {
  agentMode: '',
  permissions: {
    allow: ['read_file(*)'],
    deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'],
  },
};

const WORKSPACE_DIRS = ['.agents', '.agent', '_agents', '_agent'];
const WORKSPACE_LAUNCHERS = ['hooks.json', 'mcp_config.json', 'plugins'];

/**
 * Files between cwd and the repository root that make agy start commands on its own. No setting or deny rule turns
 * them off (agy 1.6.1), and it reads nothing above cwd outside a Git repository.
 */
export function agyWorkspaceLaunchers(cwd) {
  const dirs = [fs.realpathSync(cwd)];
  // Looks for .git itself: git also reports no repository when it refuses to open one.
  while (!fs.existsSync(path.join(dirs.at(-1), '.git'))) {
    const parent = path.dirname(dirs.at(-1));
    if (parent === dirs.at(-1)) { dirs.length = 1; break; }
    dirs.push(parent);
  }
  return dirs.flatMap(dir => WORKSPACE_DIRS.flatMap(name => WORKSPACE_LAUNCHERS.map(file => path.join(dir, name, file)))).filter(file => fs.existsSync(file));
}

function errorText(error) {
  if (error === null || error === undefined || error === '') return '';
  return typeof error === 'string' ? error : JSON.stringify(error);
}

function handleEvent(event, state, run) {
  if (!event || typeof event !== 'object') return;
  const step = event.step_update;
  if (event.event === 'step_update' && step?.usage) state.stepUsage.set(step.step_index, step.usage);
  if (event.event !== 'result' || !event.result) return;
  const result = event.result;
  state.sawResult = true;
  state.resultStatus = typeof result.status === 'string' ? result.status : null;
  state.sessionId = typeof result.conversation_id === 'string' && result.conversation_id ? result.conversation_id : null;
  state.finalMessage = typeof result.response === 'string' ? result.response : '';
  state.resultError = errorText(result.error);
  state.deniedActions = Array.isArray(result.denied_actions) ? result.denied_actions.map(denied => denied?.action) : [];
  state.resultUsage = result.usage && typeof result.usage === 'object' ? result.usage : null;
  state.numTurns = typeof result.num_turns === 'number' ? result.num_turns : null;
  fs.writeFileSync(run.finalPath, state.finalMessage, 'utf8');
}

/** A resumed conversation's result repeats the usage of earlier rounds, so this run's own steps are added up instead. */
function runUsage(state, resumed) {
  if (!state.stepUsage.size) return resumed ? null : state.resultUsage;
  const total = {};
  for (const usage of state.stepUsage.values()) {
    for (const [key, value] of Object.entries(usage)) if (typeof value === 'number') total[key] = (total[key] ?? 0) + value;
  }
  return total;
}

export function buildAgyArgv({ model, effort, session, settingsPath, geminiDir }) {
  const argv = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--disable-slash-commands',
    '--settings', settingsPath,
    `--gemini_dir=${geminiDir}`,
  ];
  if (model) argv.push('--model', model);
  if (effort) argv.push('--effort', effort);
  if (session) argv.push('--conversation', session);
  return argv;
}

/**
 * `geminiDir` replaces ~/.gemini, so the user's hooks, MCP servers, skills and GEMINI.md stay out. It must outlive the
 * run: conversations are stored there, and the next plan round resumes one.
 */
export async function runAgy({
  dials = {},
  briefPath,
  brief,
  cwd,
  outDir,
  geminiDir,
  timeout = null,
  extraArgs = [],
  env: hostEnv = process.env,
  inheritStderr = false,
}) {
  // An Antigravity host hands its own session's ID and server access to the commands it runs; a reviewer starts apart.
  const env = Object.fromEntries(Object.entries(hostEnv).filter(([name]) => !name.startsWith('ANTIGRAVITY_')));
  const started = Date.now();
  const startedAt = new Date().toISOString();
  const { session } = parseExtraArgs(extraArgs);
  const model = dials.model ?? null;
  const effort = dials.effort ?? null;

  if (model !== null && !SAFE_SHELL_MODEL.test(model)) {
    throw new Error('--model contains unsupported characters (allowed: letters, digits, . _ : / -)');
  }
  if (effort !== null && !BARE_TOKEN.test(effort)) throw new Error(`invalid --effort "${effort}" (expected a bare token)`);
  if (session !== null && !SAFE_SESSION.test(session)) {
    throw new Error('--session contains unsupported characters (allowed: letters, digits, . _ : -)');
  }
  const timeoutMs = timeout === null || timeout === undefined ? null : parseDurationMs(timeout);
  if (timeout !== null && timeout !== undefined && timeoutMs === null) {
    throw new Error(`--timeout "${timeout}" is invalid or too long; use a positive h/m/s duration no longer than about 24 days`);
  }
  const briefText = brief !== undefined ? brief : fs.readFileSync(briefPath, 'utf8');
  if (!briefText.trim()) throw new Error('empty brief');

  const launchers = agyWorkspaceLaunchers(cwd);
  if (launchers.length) {
    throw new Error(`agy refused: it would run this repository's own hooks, MCP servers or plugins, and has no way to turn them off (${launchers.join(', ')}). Use another reviewer here.`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(geminiDir, { recursive: true, mode: 0o700 });
  const run = {
    startedAt,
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
  fs.writeFileSync(run.settingsPath, `${JSON.stringify(AGY_SETTINGS, null, 2)}\n`, 'utf8');

  const tripwire = captureReadOnlyTripwire(cwd, [run.briefPath, run.eventsPath, run.finalPath, run.stderrPath, run.settingsPath, run.resultPath]);

  const state = {
    sessionId: null,
    sawResult: false,
    resultStatus: null,
    resultError: '',
    deniedActions: [],
    finalMessage: '',
    stepUsage: new Map(),
    resultUsage: null,
    numTurns: null,
  };

  let agyVersion = null;
  const writeResult = (extraFields) => {
    const doc = {
      schema: RESULT_SCHEMA,
      lane: null,
      laneSource: null,
      tool: 'agy',
      workdir: cwd,
      model,
      effort,
      timeout,
      readOnly: true,
      resumed: Boolean(session),
      agyVersion,
      sessionId: state.sessionId,
      resultStatus: state.resultStatus,
      deniedActions: state.deniedActions,
      numTurns: state.numTurns,
      usage: runUsage(state, Boolean(session)),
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
  const elapsed = () => Math.round((Date.now() - started) / 1000);

  const binary = findBinaryOnPath('agy', env, cwd);
  const probe = binary ? await probeVersionAsync(binary, 15_000, env) : null;
  if (!binary || (!probe.version && !probe.error)) {
    const result = writeResult({ status: 'agy_unavailable', exitCode: 127, signal: null, finalMessage: '', touchedFiles: gitTouchedFiles(cwd) });
    const msg = binary ? '' : 'relay: `agy` not found on PATH. Install the Antigravity CLI and run `agy` once to sign in.\n';
    if (inheritStderr && msg) process.stderr.write(msg);
    return { exitCode: 127, signal: null, stderrTail: msg.trim(), result, seconds: elapsed() };
  }
  agyVersion = probe.version || 'unknown';

  const stdoutDecoder = new StringDecoder('utf8');
  const scan = makeEventScanner((event) => handleEvent(event, state, run));

  const outcome = await runChildProcess({
    binary,
    argv: buildAgyArgv({ model, effort, session, settingsPath: run.settingsPath, geminiDir }),
    cwd,
    env,
    brief: `${JSON.stringify({ event: 'user', message: { content: briefText } })}\n`,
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
        error: `the relay was killed by ${sig}; agy was terminated with it — inspect the working tree before re-dispatching`,
      });
    },
    onErrorBuild(err) {
      const unavailable = err && err.code === 'ENOENT';
      const tail = unavailable ? [] : readStderrTail(run.stderrPath);
      const exitCode = unavailable ? 127 : 1;
      const result = writeResult({
        status: unavailable ? 'agy_unavailable' : 'failed',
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
      let error = null;
      if (watchdogFired) {
        error = `agy did not finish within --timeout ${timeout}; killed by the relay watchdog`;
      } else if (!state.sawResult) {
        error = 'agy exited without a terminal result event; inspect events.jsonl and stderr.txt';
      } else if (state.resultStatus !== 'SUCCESS' || state.resultError) {
        error = `agy returned status ${state.resultStatus}${state.resultError ? `: ${state.resultError}` : ''}`;
      } else if (!state.finalMessage.trim()) {
        error = `agy returned an empty response${state.deniedActions.length ? `; denied actions: ${state.deniedActions.join(', ')}` : ''}`;
      }
      const succeeded = code === 0 && error === null;
      const mapped = code ?? (signal && os.constants.signals[signal] ? 128 + os.constants.signals[signal] : 1);
      const exitCode = succeeded ? 0 : (mapped === 0 ? 1 : mapped);
      const tail = succeeded ? [] : readStderrTail(run.stderrPath);
      const result = writeResult({
        status: succeeded ? 'completed' : (watchdogFired ? 'timeout' : 'failed'),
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

  return { ...outcome, seconds: elapsed() };
}
