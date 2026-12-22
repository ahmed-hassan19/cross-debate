// runner.mjs — shared async process engine, read-only tripwire, event scanner, and signal registry
// for cross-agent-review's native read-only reviewers (Claude, Codex, OpenCode).
// Node built-ins only (Node 18+, macOS/Linux).
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TextDecoder } from 'node:util';

export const RESULT_SCHEMA = 'delegate-relay.result.v1';
export const VERSION_PROBE_TIMEOUT_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_STDERR_TAIL_BYTES = 64 * 1024;
const MAX_BUFFERED_CHARS = 1_048_576;

export const SAFE_SESSION = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export const SAFE_SHELL_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
export const SAFE_CLAUDE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]*$/;
export const SAFE_OPENCODE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@~/#-]*$/;
export const BARE_TOKEN = /^[a-z][a-z0-9-]*$/i;

export function parseDurationMs(duration) {
  if (duration === null || duration === undefined) return null;
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(String(duration));
  if (!match || (!match[1] && !match[2] && !match[3])) return null;
  try {
    const seconds = BigInt(match[1] || 0) * 3600n + BigInt(match[2] || 0) * 60n + BigInt(match[3] || 0);
    const ms = seconds * 1000n;
    if (ms <= 0n || ms > BigInt(MAX_TIMER_MS)) return null;
    return Number(ms);
  } catch {
    return null;
  }
}

export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

export function killProcessGroup(child, signal = 'SIGTERM') {
  if (!child || !child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already exited */ }
  }
}

export function readStderrTail(stderrPath) {
  let fd;
  try {
    fd = fs.openSync(stderrPath, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - MAX_STDERR_TAIL_BYTES);
    const readStart = Math.max(0, start - 1);
    const buffer = Buffer.alloc(size - readStart);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = fs.readSync(fd, buffer, bytesRead, buffer.length - bytesRead, readStart + bytesRead);
      if (count === 0) break;
      bytesRead += count;
    }
    let offset = start - readStart;
    const partialLine = offset > 0 && buffer[0] !== 0x0a;
    while (partialLine && offset < bytesRead && (buffer[offset] & 0xc0) === 0x80) offset += 1;
    const lines = buffer.subarray(offset, bytesRead).toString('utf8')
      .split(/\r?\n/)
      .map(line => line.trimEnd());
    if (partialLine && lines[0]?.trim()) lines[0] = `[truncated; read stderrPath] ${lines[0]}`;
    return lines.filter(line => line.trim()).slice(-20);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

export function gitTouchedFiles(cwd) {
  try {
    const output = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    return output.split('\n').map(line => line.trimEnd()).filter(Boolean);
  } catch {
    return null;
  }
}

export function findBinaryOnPath(name, env = process.env, cwd = process.cwd()) {
  const pathValue = env?.PATH || '';
  if (!pathValue) return null;
  for (const entry of pathValue.split(path.delimiter)) {
    const candidate = path.join(path.resolve(cwd, entry || '.'), name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* keep searching */ }
  }
  return null;
}

export function probeVersionAsync(binary, timeoutMs, env) {
  return new Promise((resolve) => {
    execFile(binary, ['--version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      env,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ version: String(stdout || '').trim() || 'unknown', error: null });
        return;
      }
      if (error.code === 'ENOENT') {
        resolve({ version: null, error: null });
        return;
      }
      const timedOut = Boolean(error.killed && error.signal === 'SIGKILL') || error.code === 'ETIMEDOUT';
      resolve({
        version: null,
        error: {
          code: timedOut ? 'ETIMEDOUT' : error.code,
          status: Number.isInteger(error.code) ? error.code : null,
          stderr: String(stderr || ''),
          message: error.message,
        },
      });
    });
  });
}

// ---------- streaming JSON object scanner (1 MiB bounded) ----------

export function makeEventScanner(onObject) {
  let buf = '';
  let index = 0;
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  return (chunk) => {
    if (!chunk) return;
    buf += chunk;
    for (;;) {
      while (index < buf.length) {
        const ch = buf[index];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
        } else if (ch === '"') {
          if (depth > 0) inString = true;
        } else if (ch === '{') {
          if (depth === 0) start = index;
          depth += 1;
        } else if (ch === '}') {
          if (depth > 0) {
            depth -= 1;
            if (depth === 0 && start !== -1) {
              const slice = buf.slice(start, index + 1);
              try { onObject(JSON.parse(slice)); } catch { /* skip malformed */ }
              start = -1;
            }
          }
        }
        index += 1;
      }
      if (depth === 0 || start === -1 || buf.length - start <= MAX_BUFFERED_CHARS) break;
      buf = buf.slice(start + MAX_BUFFERED_CHARS);
      index = 0;
      start = -1;
      depth = 0;
      inString = false;
      escaped = false;
    }
    if (depth > 0 && start !== -1) {
      if (start > 0) {
        buf = buf.slice(start);
        index -= start;
        start = 0;
      }
    } else {
      buf = '';
      index = 0;
      start = -1;
    }
  };
}

// ---------- process-wide signal registry (single listener set for parallel runs) ----------

const activeRuns = new Set();
const signalHandlers = new Map();
let aborting = false;

function handleProcessSignal(sig) {
  if (aborting) return;
  aborting = true;
  const exitCode = 128 + (os.constants.signals[sig] || 15);
  const runs = [...activeRuns];
  for (const entry of runs) {
    try { entry.onAbortStart(sig, exitCode); } catch { /* best effort */ }
  }
  const timer = setTimeout(() => {
    for (const entry of runs) {
      try { entry.onAbortFinish(sig, exitCode); } catch { /* best effort */ }
    }
    process.exit(exitCode);
  }, 2000);
  if (typeof timer.unref === 'function') timer.unref();
}

function attachSignalHandlers() {
  if (signalHandlers.size) return;
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    const fn = () => handleProcessSignal(sig);
    signalHandlers.set(sig, fn);
    process.on(sig, fn);
  }
}

function detachSignalHandlers() {
  if (activeRuns.size > 0 || !signalHandlers.size) return;
  for (const [sig, fn] of signalHandlers) process.off(sig, fn);
  signalHandlers.clear();
}

export function registerActiveRun(entry) {
  activeRuns.add(entry);
  attachSignalHandlers();
  return () => {
    activeRuns.delete(entry);
    detachSignalHandlers();
  };
}

// ---------- read-only dirty-worktree + index fingerprinting tripwire ----------

const FINGERPRINT_UNREADABLE = '<unreadable>';
const FINGERPRINT_DIRECTORY = '<directory>';

function gitRevParse(cwd, ...args) {
  try {
    return execFileSync('git', ['rev-parse', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\n$/, '') || null;
  } catch {
    return null;
  }
}

const gitRepoRoot = cwd => gitRevParse(cwd, '--show-toplevel');
/** The commit and the branch, which `git status` does not compare. */
const gitHead = cwd => gitRevParse(cwd, 'HEAD', '--symbolic-full-name', 'HEAD');

function gitStatusEntries(cwd) {
  try {
    const output = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
      cwd,
      timeout: 10_000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    const fields = new TextDecoder('utf-8', { fatal: true }).decode(output)
      .split('\0').filter(field => field.length > 0);
    const entries = [];
    for (let i = 0; i < fields.length; i += 1) {
      const entry = fields[i];
      const status = entry.slice(0, 2);
      const filePath = entry.slice(3);
      const renamed = status.includes('R');
      const copied = status.includes('C');
      let origin = null;
      if (renamed || copied) {
        i += 1;
        origin = fields[i] ?? null;
      }
      entries.push({ status, path: filePath, origin });
    }
    return entries;
  } catch {
    return null;
  }
}

function asciiFold(value) {
  return value.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

function canonicalFilePath(filePath) {
  const absolute = path.resolve(filePath);
  let parent;
  try { parent = fs.realpathSync.native(path.dirname(absolute)); } catch { return absolute; }
  const leaf = path.basename(absolute);
  const canonical = path.join(parent, leaf);
  try { fs.lstatSync(canonical); } catch { return canonical; }
  try {
    const entries = fs.readdirSync(parent);
    if (entries.includes(leaf)) return canonical;
    const matches = entries.filter(entry => asciiFold(entry) === asciiFold(leaf));
    return path.join(parent, matches.length === 1 ? matches[0] : leaf);
  } catch {
    return canonical;
  }
}

function gitPathKey(root, filePath) {
  let canonicalRoot;
  try { canonicalRoot = fs.realpathSync.native(root); } catch { canonicalRoot = path.resolve(root); }
  return path.relative(canonicalRoot, canonicalFilePath(filePath));
}

function gitPathIsExcluded(root, relPath, excluded, foldedExcluded) {
  return excluded.has(relPath)
    || (foldedExcluded.has(asciiFold(relPath)) && excluded.has(gitPathKey(root, path.join(root, relPath))));
}

function gitTripwireState(cwd, excludedPaths) {
  const root = gitRepoRoot(cwd);
  if (root === null) return null;
  const entries = gitStatusEntries(cwd);
  if (entries === null) return null;
  const excluded = new Set(excludedPaths.map(p => gitPathKey(root, p)));
  const foldedExcluded = new Set([...excluded].map(asciiFold));
  return entries.flatMap(entry => [
    [entry.status, 'path', entry.path],
    ...(entry.origin === null ? [] : [[entry.status.replace(/[^RC]/g, ' '), 'origin', entry.origin]]),
  ].filter(([, , p]) => !gitPathIsExcluded(root, p, excluded, foldedExcluded)));
}

function pathFingerprint(absolutePath) {
  let stats;
  try {
    stats = fs.lstatSync(absolutePath);
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'absent' : FINGERPRINT_UNREADABLE;
  }
  if (stats.isSymbolicLink()) {
    try {
      return `symlink:${fs.readlinkSync(absolutePath, { encoding: 'buffer' }).toString('hex')}`;
    } catch {
      return FINGERPRINT_UNREADABLE;
    }
  }
  if (stats.isDirectory()) return FINGERPRINT_DIRECTORY;
  if (!stats.isFile()) return FINGERPRINT_UNREADABLE;
  let fd;
  try {
    const hash = createHash('sha256');
    fd = fs.openSync(absolutePath, 'r');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
    return `file:${(stats.mode & 0o7777).toString(8)}:${hash.digest('hex')}`;
  } catch {
    return FINGERPRINT_UNREADABLE;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function gitIndexFingerprints(root, paths) {
  if (paths.length === 0) return new Map();
  try {
    const output = execFileSync('git', ['ls-files', '--stage', '-z'], {
      cwd: root,
      timeout: 10_000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 64 * 1024 * 1024,
    });
    const wanted = new Set(paths);
    const prints = new Map(paths.map(p => [p, []]));
    for (const field of new TextDecoder('utf-8', { fatal: true }).decode(output).split('\0')) {
      if (!field) continue;
      const separator = field.indexOf('\t');
      if (separator === -1) return null;
      const rel = field.slice(separator + 1);
      if (wanted.has(rel)) prints.get(rel).push(field.slice(0, separator));
    }
    return prints;
  } catch {
    return null;
  }
}

function fingerprintPaths(root, paths) {
  const indexPrints = gitIndexFingerprints(root, paths);
  const prints = new Map();
  let complete = indexPrints !== null;
  for (const rel of paths) {
    const file = pathFingerprint(path.join(root, rel));
    if (file === FINGERPRINT_UNREADABLE || file === FINGERPRINT_DIRECTORY) complete = false;
    prints.set(rel, { file, index: indexPrints?.get(rel) ?? null });
  }
  return { prints, complete };
}

export function captureReadOnlyTripwire(cwd, excludedPaths) {
  const root = gitRepoRoot(cwd);
  const beforeTree = gitTripwireState(cwd, excludedPaths);
  if (root === null) return { beforeTree, beforeFingerprints: null, excludedPaths };
  const entries = gitStatusEntries(cwd);
  if (entries === null) return { beforeTree, beforeFingerprints: null, excludedPaths };
  const paths = [];
  for (const entry of entries) {
    paths.push(entry.path);
    if (entry.status.includes('R') && entry.origin !== null) paths.push(entry.origin);
  }
  const excluded = new Set(excludedPaths.map(p => gitPathKey(root, p)));
  const foldedExcluded = new Set([...excluded].map(asciiFold));
  const filtered = paths.filter(p => !gitPathIsExcluded(root, p, excluded, foldedExcluded));
  return {
    beforeTree,
    beforeFingerprints: { root, ...fingerprintPaths(root, filtered) },
    excludedPaths,
  };
}

export function evaluateReadOnlyTripwire(snapshot, cwd) {
  const afterTree = gitTripwireState(cwd, snapshot.excludedPaths);
  const before = snapshot.beforeFingerprints;
  let changed = [];
  let complete = false;
  if (before) {
    const now = fingerprintPaths(before.root, [...before.prints.keys()]);
    complete = before.complete && now.complete;
    for (const [rel, print] of before.prints) {
      const current = now.prints.get(rel);
      const fileKnown = print.file !== FINGERPRINT_UNREADABLE && current.file !== FINGERPRINT_UNREADABLE;
      const fileChanged = fileKnown
        && !(print.file === FINGERPRINT_DIRECTORY && current.file === FINGERPRINT_DIRECTORY)
        && current.file !== print.file;
      const indexChanged = print.index !== null && current.index !== null
        && JSON.stringify(current.index) !== JSON.stringify(print.index);
      if (fileChanged || indexChanged) changed.push(rel);
    }
  }
  const porcelainMoved = snapshot.beforeTree !== null && afterTree !== null
    && JSON.stringify(snapshot.beforeTree) !== JSON.stringify(afterTree);
  if (porcelainMoved || changed.length > 0) return true;
  if (snapshot.beforeTree === null || afterTree === null || !complete) return null;
  return false;
}

/** Watch several trees as one: the returned check is true when any of them changed, or got another commit or branch, null when one can't be compared, else false. */
export function watchTrees(dirs, excludedPaths = []) {
  const trees = dirs.map(dir => ({ dir, head: gitHead(dir), snapshot: captureReadOnlyTripwire(dir, excludedPaths) }));
  return () => {
    const changed = trees.map(({ dir, head, snapshot }) => gitHead(dir) !== head || evaluateReadOnlyTripwire(snapshot, dir));
    return changed.includes(true) ? true : changed.includes(null) ? null : false;
  };
}

// ---------- shared extraArgs parser ----------

export function parseExtraArgs(extraArgs = []) {
  const parsed = { session: null, skipGitRepoCheck: false, isolated: null, keepPlugins: [] };
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg === '--session') { parsed.session = extraArgs[++i] ?? null; continue; }
    if (arg.startsWith('--session=')) { parsed.session = arg.slice('--session='.length); continue; }
    if (arg === '--skip-git-repo-check') { parsed.skipGitRepoCheck = true; continue; }
    if (arg === '--isolated') { parsed.isolated = true; continue; }
    if (arg === '--keep-plugin') { const v = extraArgs[++i]; if (v) parsed.keepPlugins.push(v); continue; }
  }
  return parsed;
}

// ---------- shared child-process lifecycle ----------

/**
 * Spawn one CLI reviewer child process with watchdog, 500ms grandchild drain grace,
 * process-wide signal abort handling, and buffered-or-live stderr capture.
 */
export function runChildProcess({
  binary,
  argv,
  cwd,
  env,
  brief,
  timeoutMs,
  stderrPath,
  inheritStderr = false,
  onStdoutChunk,
  onStderrChunk,
  onAbortBuild,
  onCloseBuild,
  onErrorBuild,
}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, argv, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (err) {
      resolve(onErrorBuild(err));
      return;
    }

    let settled = false;
    let watchdogFired = false;
    let watchdogTimer = null;
    let sigkillTimer = null;

    const clearWatchdog = () => {
      if (watchdogTimer) clearTimeout(watchdogTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
    };

    const unregister = registerActiveRun({
      onAbortStart(sig, exitCode) {
        if (settled) return;
        settled = true;
        clearWatchdog();
        child.once('exit', () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
        });
        onAbortBuild(sig, exitCode, false);
        killProcessGroup(child, 'SIGTERM');
      },
      onAbortFinish(sig, exitCode) {
        killProcessGroup(child, 'SIGKILL');
        onAbortBuild(sig, exitCode, true);
      },
    });

    const finish = (outcome) => {
      clearWatchdog();
      unregister();
      resolve(outcome);
    };

    if (timeoutMs !== null) {
      watchdogTimer = setTimeout(() => {
        watchdogFired = true;
        child.once('exit', () => {
          child.stdout?.destroy();
          child.stderr?.destroy();
        });
        killProcessGroup(child, 'SIGTERM');
        sigkillTimer = setTimeout(() => {
          if (!settled) killProcessGroup(child, 'SIGKILL');
        }, 10_000);
        if (typeof sigkillTimer.unref === 'function') sigkillTimer.unref();
      }, timeoutMs);
    }

    child.stdout.on('data', (chunk) => {
      onStdoutChunk(chunk);
    });

    child.stderr.on('data', (chunk) => {
      if (inheritStderr) process.stderr.write(chunk);
      if (stderrPath) fs.appendFileSync(stderrPath, chunk);
      if (onStderrChunk) onStderrChunk(chunk);
    });

    // Grandchild pipe-drain guard: once the direct child exits, clear watchdog and drop pipes after 500ms.
    child.once('exit', () => {
      if (!watchdogFired) clearWatchdog();
      const drain = setTimeout(() => {
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 500);
      if (typeof drain.unref === 'function') drain.unref();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      finish(onErrorBuild(err));
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (watchdogFired) killProcessGroup(child, 'SIGKILL');
      finish(onCloseBuild({ code, signal: signal ?? null, watchdogFired }));
    });

    child.stdin.on('error', () => {});
    child.stdin.end(brief);
  });
}
