// opencode.mjs — native read-only OpenCode CLI reviewer runner (`opencode run --agent plan`).
// Node built-ins only (Node 18+, macOS/Linux).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  RESULT_SCHEMA, VERSION_PROBE_TIMEOUT_MS,
  SAFE_SHELL_MODEL, SAFE_OPENCODE_MODEL,
  parseDurationMs, writeJsonAtomic, readStderrTail, gitTouchedFiles,
  captureReadOnlyTripwire, evaluateReadOnlyTripwire,
  probeVersionAsync, makeEventScanner, parseExtraArgs, runChildProcess,
} from '../runner.mjs';

const INHERITED_CONFIG_VARS = new Set([
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG_PROJECT_DISABLE',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_DISABLE_PROJECT_CONFIG',
  'OPENCODE_DISABLE_CLAUDE_CODE',
]);

export function opencodeJoinsVariant(version) {
  const match = /(\d+)(?:\.\d+)*/.exec(String(version || ''));
  return match !== null && Number(match[1]) >= 2;
}

export function validateKeptPlugins(keepPlugins, isolated) {
  if (!keepPlugins.length) return;
  if (!isolated) throw new Error('--keep-plugin needs --isolated; without it every user plugin already loads');
  const names = new Set();
  for (const file of keepPlugins) {
    if (!path.isAbsolute(file)) throw new Error(`--keep-plugin needs an absolute path: ${file}`);
    if (!['.js', '.ts'].includes(path.extname(file))) {
      throw new Error(`--keep-plugin takes a .js or .ts plugin file (OpenCode loads no other): ${file}`);
    }
    let isFile = false;
    try { isFile = fs.statSync(file).isFile(); fs.accessSync(file, fs.constants.R_OK); } catch { isFile = false; }
    if (!isFile) throw new Error(`--keep-plugin is not a readable regular file: ${file}`);
    const lower = path.basename(file).toLowerCase();
    if (names.has(lower)) throw new Error(`--keep-plugin names two files called ${path.basename(file)}`);
    names.add(lower);
  }
}

export function buildOpenCodeArgv({ model, variant, session, isolated, version }) {
  const argv = ['run', '--format', 'json'];
  if (isolated) argv.push('--standalone');
  if (session) argv.push('--session', session);
  argv.push('--agent', 'plan');
  const joinsVariant = Boolean(model && variant) && opencodeJoinsVariant(version);
  if (model) argv.push('--model', joinsVariant ? `${model}#${variant}` : model);
  if (variant && !joinsVariant) argv.push('--variant', variant);
  return argv;
}

/** The plan agent allows everything but edits. Its shell has no sandbox, so denying page fetches alone would leave curl.
 * Its subagents may edit, even outside the checkout, unless edits are denied for every agent. */
const DENIED_TOOLS = { full: [], search: ['edit', 'webfetch', 'shell'], off: ['edit', 'webfetch', 'websearch', 'shell'] };

/** Add the denials to an OpenCode 1.x permission value, last because the last matching rule wins. */
function denyLast(rules, denials) {
  const own = typeof rules === 'string' ? { '*': rules } : rules ?? {};
  return { ...Object.fromEntries(Object.entries(own).filter(([tool]) => !(tool in denials))), ...denials };
}

function prepareOpenCodeEnv(baseEnv, cwd, isolated, keepPlugins, web) {
  const env = { ...baseEnv, PWD: cwd };
  const denied = DENIED_TOOLS[web];
  if (!isolated) {
    if (denied.length) {
      // Subagents follow their own rules, so they are denied as well.
      const denials = Object.fromEntries(['task', ...denied].map(tool => [tool === 'shell' ? 'bash' : tool, 'deny']));
      env.OPENCODE_PERMISSION = JSON.stringify(denyLast(JSON.parse(env.OPENCODE_PERMISSION || '{}'), denials));
      // A plan-agent rule in the user's own config outranks that; the inline config outranks both.
      const inline = JSON.parse(env.OPENCODE_CONFIG_CONTENT || '{}');
      const plan = inline.agent?.plan;
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ ...inline, agent: { ...inline.agent, plan: { ...plan, permission: denyLast(plan?.permission, denials) } } });
    }
    return { env, cleanup: () => {} };
  }
  for (const key of Object.keys(env)) {
    if (INHERITED_CONFIG_VARS.has(key.toUpperCase())) delete env[key];
  }
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-isolated-'));
  const cleanup = () => { try { fs.rmSync(configDir, { recursive: true, force: true }); } catch { /* best effort */ } };
  try {
    if (denied.length) fs.writeFileSync(path.join(configDir, 'opencode.json'), JSON.stringify({ permissions: denied.map(action => ({ action, resource: '*', effect: 'deny' })) }));
    if (keepPlugins.length > 0) fs.mkdirSync(path.join(configDir, 'plugins'), { mode: 0o700 });
    for (const file of keepPlugins) {
      fs.copyFileSync(file, path.join(configDir, 'plugins', path.basename(file)));
    }
  } catch (err) {
    cleanup();
    throw err;
  }
  return {
    env: {
      ...env,
      OPENCODE_CONFIG_DIR: configDir,
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
    },
    cleanup,
  };
}

export async function runOpenCode({
  dials = {},
  briefPath,
  brief,
  cwd,
  outDir,
  timeout = null,
  extraArgs = [],
  web = 'off',
  isolated: isolatedOption = null,
  keepPlugins: keepPluginsOption = null,
  env = process.env,
  inheritStderr = false,
}) {
  const started = Date.now();
  const startedAt = new Date().toISOString();
  const extra = parseExtraArgs(extraArgs);
  const model = dials.model ?? null;
  const variant = dials.variant ?? null;
  const session = extra.session;
  const isolated = isolatedOption !== null ? Boolean(isolatedOption) : Boolean(extra.isolated);
  const keepPlugins = keepPluginsOption !== null ? [...keepPluginsOption] : extra.keepPlugins;

  if (model !== null && !SAFE_OPENCODE_MODEL.test(model)) {
    throw new Error('--model contains unsupported characters (allowed: letters, digits, . _ : @ ~ / # -)');
  }
  if (variant !== null && !SAFE_SHELL_MODEL.test(variant)) {
    throw new Error('--variant contains unsupported characters (allowed: letters, digits, . _ : / -)');
  }
  if (session !== null && !SAFE_SHELL_MODEL.test(session)) {
    throw new Error('--session contains unsupported characters (allowed: letters, digits, . _ : / -)');
  }
  if (model !== null && model.includes('#') && variant !== null) {
    throw new Error('--model already carries a variant (provider/model#variant); pass either that or --model plus --variant, not both');
  }
  if (!model && !session) {
    throw new Error('no model given: pass --model provider/model — opencode has no safe default');
  }
  const timeoutMs = timeout === null || timeout === undefined ? null : parseDurationMs(timeout);
  if (timeout !== null && timeout !== undefined && timeoutMs === null) {
    throw new Error(`--timeout "${timeout}" is invalid or too long; use a positive h/m/s duration no longer than about 24 days`);
  }
  validateKeptPlugins(keepPlugins, isolated);

  const briefText = brief !== undefined ? brief : fs.readFileSync(briefPath, 'utf8');
  if (!briefText.trim()) throw new Error('empty brief');

  fs.mkdirSync(outDir, { recursive: true });
  const run = {
    startedAt,
    eventsPath: path.join(outDir, 'events.jsonl'),
    finalPath: path.join(outDir, 'final.txt'),
    briefPath: path.join(outDir, 'brief.txt'),
    stderrPath: path.join(outDir, 'stderr.txt'),
    resultPath: path.join(outDir, 'result.json'),
  };
  fs.writeFileSync(run.briefPath, briefText, 'utf8');
  fs.writeFileSync(run.eventsPath, '', 'utf8');
  fs.writeFileSync(run.stderrPath, '', 'utf8');

  const excludedPaths = [run.briefPath, run.eventsPath, run.finalPath, run.stderrPath, run.resultPath];
  const tripwire = captureReadOnlyTripwire(cwd, excludedPaths);

  const probeTimeoutMs = timeoutMs === null ? VERSION_PROBE_TIMEOUT_MS : Math.min(timeoutMs, VERSION_PROBE_TIMEOUT_MS);
  const probe = await probeVersionAsync('opencode', probeTimeoutMs, env);

  const writeResult = (extraFields) => {
    const doc = {
      schema: RESULT_SCHEMA,
      lane: null,
      laneSource: null,
      tool: 'opencode',
      workdir: cwd,
      agent: 'plan',
      model,
      variant,
      auto: false,
      resumed: Boolean(session),
      resumeLast: false,
      isolated,
      keptPlugins: keepPlugins,
      opencodeVersion: probe.version,
      stallTimeout: null,
      startedAt: run.startedAt,
      finishedAt: new Date().toISOString(),
      briefPath: run.briefPath,
      eventsPath: run.eventsPath,
      finalPath: fs.existsSync(run.finalPath) ? run.finalPath : null,
      stderrPath: run.stderrPath,
      ...extraFields,
      readOnlyViolation: evaluateReadOnlyTripwire(tripwire, cwd),
    };
    writeJsonAtomic(run.resultPath, doc);
    return doc;
  };

  if (!probe.version && !probe.error) {
    const result = writeResult({
      status: 'opencode_unavailable',
      exitCode: 127,
      signal: null,
      sessionId: null,
      finalMessage: '',
      touchedFiles: null,
      cost: null,
    });
    const msg = 'relay: `opencode` not found on PATH. Install it (npm i -g opencode-ai) and run `opencode auth login`.\n';
    if (inheritStderr) process.stderr.write(msg);
    return { exitCode: 127, signal: null, stderrTail: msg.trim(), result, seconds: Math.round((Date.now() - started) / 1000) };
  }

  if (probe.error) {
    const timedOut = probe.error.code === 'ETIMEDOUT';
    const stderr = String(probe.error.stderr || '').trim();
    if (stderr) fs.writeFileSync(run.stderrPath, `${stderr}\n`, 'utf8');
    const message = timedOut
      ? `opencode --version preflight timed out after ${probeTimeoutMs}ms; OpenCode was not dispatched`
      : `opencode --version preflight failed${Number.isInteger(probe.error.status) ? ` with exit ${probe.error.status}` : ''}; OpenCode was not dispatched`;
    const exitCode = timedOut ? 124 : (Number.isInteger(probe.error.status) ? probe.error.status : 1);
    const result = writeResult({
      status: timedOut ? 'timeout' : 'failed',
      exitCode,
      signal: null,
      sessionId: null,
      finalMessage: '',
      touchedFiles: gitTouchedFiles(cwd),
      cost: null,
      stderrTail: readStderrTail(run.stderrPath),
      error: message,
    });
    if (inheritStderr) process.stderr.write(`relay: ${message}\n`);
    return { exitCode, signal: null, stderrTail: result.stderrTail.join('\n'), result, seconds: Math.round((Date.now() - started) / 1000) };
  }

  if (variant && !model && opencodeJoinsVariant(probe.version)) {
    throw new Error('--variant needs --model on opencode 2.x: the variant joins the model value as provider/model#variant');
  }
  if (isolated && !opencodeJoinsVariant(probe.version)) {
    throw new Error('--isolated needs opencode 2.x; on 1.x isolation is unavailable');
  }

  const argv = buildOpenCodeArgv({ model, variant, session, isolated, version: probe.version });
  const prepared = prepareOpenCodeEnv(env, cwd, isolated, keepPlugins, web);

  let sessionId = session || null;
  let totalCost = 0;
  let sawCost = false;
  let stepsStarted = 0;
  let stepsFinished = 0;
  const reportedCost = () => (sawCost && stepsFinished >= stepsStarted ? Number(totalCost.toFixed(6)) : null);
  const textParts = new Map();
  const textOrder = [];

  const scan = makeEventScanner((event) => {
    const sid = event.sessionID || event.session_id;
    if (sid) sessionId = sid;
    if (event.type === 'text' && event.part && event.part.type === 'text') {
      const id = event.part.id || `anon-${textOrder.length}`;
      if (!textParts.has(id)) textOrder.push(id);
      textParts.set(id, event.part.text ?? '');
    }
    if (event.type === 'step_start') stepsStarted += 1;
    if (event.type === 'step_finish') stepsFinished += 1;
    if (event.type === 'step_finish' && event.part && typeof event.part.cost === 'number') {
      totalCost += event.part.cost;
      sawCost = true;
    }
  });

  const assembleFinal = () => {
    const message = textOrder.map(id => textParts.get(id)).join('').trim();
    if (message) fs.writeFileSync(run.finalPath, message, 'utf8');
    return message;
  };

  const stdoutDecoder = new StringDecoder('utf8');
  try {
    const outcome = await runChildProcess({
      binary: 'opencode',
      argv,
      cwd,
      env: prepared.env,
      brief: briefText,
      timeoutMs,
      stderrPath: run.stderrPath,
      inheritStderr,
      onStdoutChunk(chunk) {
        fs.appendFileSync(run.eventsPath, chunk);
        scan(stdoutDecoder.write(chunk));
      },
      onAbortBuild(sig, exitCode, final) {
        writeResult({
          status: 'aborted',
          exitCode,
          signal: sig,
          sessionId,
          finalMessage: assembleFinal(),
          touchedFiles: gitTouchedFiles(cwd),
          cost: reportedCost(),
          stderrTail: readStderrTail(run.stderrPath),
          error: `the relay was killed by ${sig}; opencode was terminated with it — inspect the working tree before re-dispatching`,
        });
        if (final) prepared.cleanup();
      },
      onErrorBuild(err) {
        const tail = readStderrTail(run.stderrPath);
        const result = writeResult({
          status: 'failed',
          exitCode: 1,
          signal: null,
          sessionId,
          finalMessage: assembleFinal(),
          touchedFiles: gitTouchedFiles(cwd),
          cost: reportedCost(),
          stderrTail: tail,
          error: String(err?.message ?? err),
        });
        return { exitCode: 1, signal: null, stderrTail: tail.join('\n'), result };
      },
      onCloseBuild({ code, signal, watchdogFired }) {
        scan(stdoutDecoder.end());
        const finalMessage = assembleFinal();
        const succeeded = code === 0 && !watchdogFired;
        const mapped = code ?? (signal && os.constants.signals[signal] ? 128 + os.constants.signals[signal] : 1);
        const exitCode = succeeded ? 0 : (mapped === 0 ? 1 : mapped);
        const tail = succeeded ? [] : readStderrTail(run.stderrPath);
        const result = writeResult({
          status: succeeded ? 'completed' : (watchdogFired ? 'timeout' : 'failed'),
          exitCode,
          signal,
          sessionId,
          finalMessage,
          touchedFiles: gitTouchedFiles(cwd),
          cost: reportedCost(),
          ...(succeeded ? {} : { stderrTail: tail }),
          ...(watchdogFired ? { error: `opencode did not finish within --timeout ${timeout}; killed by the relay watchdog` } : {}),
        });
        return { exitCode, signal, stderrTail: tail.join('\n'), result };
      },
    });
    return { ...outcome, seconds: Math.round((Date.now() - started) / 1000) };
  } finally {
    prepared.cleanup();
  }
}
