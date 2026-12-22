// Deterministic, zero-dependency context index for code reviews (.debate-review/context-index.txt).
// Emits only file paths, line numbers, symbol names, and sanitized hunk headers — never raw code bodies.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { diffPath } from './diff.mjs';
export { reviewContextIndexEnabled } from './common.mjs';

export const DEFAULT_CONTEXT_INDEX_MAX_BYTES = 8 * 1024;
export const DEFAULT_MAX_SYMBOLS = 20;
export const DEFAULT_MAX_CALLERS_PER_SYMBOL = 8;
export const DEFAULT_MAX_TEST_FILES = 12;

const MAX_SOURCE_BYTES = 512 * 1024;
const GENERIC_SYMBOLS = new Set([
  'main', 'init', 'test', 'setup', 'teardown', 'run', 'exec', 'get', 'set', 'has', 'add',
  'delete', 'remove', 'create', 'update', 'read', 'write', 'parse', 'format', 'render',
  'build', 'load', 'save', 'close', 'open', 'start', 'stop', 'send', 'next', 'done',
  'error', 'warn', 'info', 'debug', 'log', 'index', 'default', 'constructor', 'toString',
  'valueOf', 'render', 'apply', 'call', 'bind', 'keys', 'values', 'entries', 'length',
  'push', 'pop', 'shift', 'map', 'filter', 'reduce', 'find', 'some', 'every', 'join',
  'split', 'slice', 'match', 'replace', 'trim', 'sort', 'clone', 'copy', 'reset', 'clear',
]);
const GENERIC_STEMS = new Set([
  'index', 'main', 'mod', 'lib', 'init', '__init__', 'utils', 'util', 'common', 'helpers',
  'helper', 'types', 'constants', 'config', 'app', 'server', 'client',
]);
const JS_CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'try', 'finally', 'with', 'new', 'typeof', 'throw',
]);

function langForPath(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'].includes(ext)) return 'js';
  if (['.py', '.pyi'].includes(ext)) return 'py';
  if (ext === '.go') return 'go';
  if (ext === '.rs') return 'rs';
  if (['.sh', '.bash', '.zsh'].includes(ext)) return 'sh';
  if (['.rb', '.java', '.kt', '.cs', '.c', '.cc', '.cpp', '.h', '.hpp', '.php', '.swift'].includes(ext)) return 'generic';
  return 'other';
}

function stripStringsAndLineComments(line, { hashComments = false, placeholder = '' } = {}) {
  let out = '';
  let quote = null;
  let prevSig = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (hashComments && ch === '#') break;
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      out += ' ';
      i = end + 1;
      continue;
    }
    // Skip JS/TS regex literal (only after expression-start tokens to avoid treating division as regex).
    if (!hashComments && ch === '/' && (!prevSig || '([,=:;!&|?{}+-*~^%<>'.includes(prevSig))) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < line.length) {
        const c = line[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; break; }
        j++;
      }
      if (closed) {
        out += placeholder || ' ';
        i = j;
        prevSig = '/';
        continue;
      }
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      if (ch === '`') {
        // Keep template-literal string contents stripped while ignoring nested braces inside ${...}
        let j = i + 1;
        let exprDepth = 0;
        let closed = false;
        while (j < line.length) {
          const c = line[j];
          if (c === '\\') { j += 2; continue; }
          if (c === '$' && line[j + 1] === '{') { exprDepth++; j += 2; continue; }
          if (c === '}' && exprDepth > 0) { exprDepth--; j++; continue; }
          if (c === '`' && exprDepth === 0) { closed = true; break; }
          j++;
        }
        if (closed) { out += placeholder || ' '; i = j; prevSig = '`'; continue; }
      }
      out += placeholder || ' ';
      quote = ch;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) prevSig = ch;
  }
  return out;
}

function findBraceBlockEnd(lines, startIdx, { skipParams = false, startOffset = 0 } = {}) {
  let depth = 0;
  let opened = false;
  let inParams = skipParams;
  let sawParamOpen = false;
  let parenDepth = 0;
  const maxOpenLookahead = Math.min(lines.length - 1, startIdx + 5);
  for (let i = startIdx; i < lines.length; i++) {
    const rawLine = i === startIdx && startOffset > 0 ? lines[i].slice(startOffset) : lines[i];
    const clean = stripStringsAndLineComments(rawLine);
    for (const ch of clean) {
      if (inParams) {
        if (ch === '(') { parenDepth++; sawParamOpen = true; continue; }
        if (ch === ')' && sawParamOpen) {
          parenDepth--;
          if (parenDepth === 0) inParams = false;
          continue;
        }
        if (sawParamOpen) continue;
        if (ch === '{') { inParams = false; depth++; opened = true; continue; }
        continue;
      }
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}' && opened) {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    if (!opened && !inParams && i >= maxOpenLookahead) return startIdx + 1;
  }
  return opened ? lines.length : startIdx + 1;
}

function findArrowFunctionEnd(lines, startIdx) {
  const rawFirst = lines[startIdx];
  const arrowIdx = rawFirst.indexOf('=>');
  if (arrowIdx === -1) return startIdx + 1;
  const afterRaw = rawFirst.slice(arrowIdx + 2);
  let startLine = startIdx;
  let firstSeg = stripStringsAndLineComments(afterRaw, { placeholder: ' _ ' });
  let trimmed = firstSeg.trimStart();
  if (!trimmed) {
    for (let j = startIdx + 1; j < Math.min(lines.length, startIdx + 3); j++) {
      const nextSeg = stripStringsAndLineComments(lines[j], { placeholder: ' _ ' }).trimStart();
      if (!nextSeg) continue;
      startLine = j;
      firstSeg = nextSeg;
      trimmed = nextSeg;
      break;
    }
  }
  if (trimmed.startsWith('{')) {
    return findBraceBlockEnd(lines, startLine, { startOffset: startLine === startIdx ? arrowIdx + 2 : 0 });
  }
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const maxEnd = Math.min(lines.length - 1, startLine + 25);
  for (let i = startLine; i <= maxEnd; i++) {
    const seg = i === startLine ? firstSeg : stripStringsAndLineComments(lines[i], { placeholder: ' _ ' });
    for (const ch of seg) {
      if (ch === '(') paren++;
      else if (ch === ')' && paren > 0) paren--;
      else if (ch === '[') bracket++;
      else if (ch === ']' && bracket > 0) bracket--;
      else if (ch === '{') brace++;
      else if (ch === '}' && brace > 0) brace--;
      else if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) return i + 1;
    }
    const trimEnd = seg.trimEnd();
    if (paren === 0 && bracket === 0 && brace === 0 && trimEnd && !/[?:+\-*/,&|=]$/.test(trimEnd)) {
      let continued = false;
      for (let k = i + 1; k <= maxEnd; k++) {
        const nextTrim = stripStringsAndLineComments(lines[k], { placeholder: ' _ ' }).trimStart();
        if (!nextTrim) continue;
        if (/^(?:\?\.|\?|:|&&|\|\||\?\?|\.|[+\-*/%&|^]=?|===?|!==?|<=|>=|<|>)/.test(nextTrim)) {
          continued = true;
        }
        break;
      }
      if (!continued) return i + 1;
    }
  }
  return startLine + 1;
}

function findPythonBlockEnd(lines, startIdx, baseIndent) {
  let headerEnd = startIdx;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = startIdx; i < lines.length; i++) {
    const clean = stripStringsAndLineComments(lines[i], { hashComments: true });
    for (const ch of clean) {
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    }
    headerEnd = i;
    if (parenDepth === 0 && bracketDepth === 0 && clean.trimEnd().endsWith(':')) break;
  }
  let lastBody = headerEnd + 1;
  for (let i = headerEnd + 1; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    const indent = raw.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent && !raw.trim().startsWith('#')) break;
    lastBody = i + 1;
  }
  return lastBody;
}

function extractJsSymbols(lines) {
  const symbols = [];
  let braceDepth = 0;
  let classEndLine = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const lineNo = i + 1;
    if (lineNo > classEndLine) classEndLine = 0;
    const trimmed = raw.trim();
    if (trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')) {
      let match;
      if ((match = raw.match(/^\s*(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/))) {
        symbols.push({
          name: match[2],
          kind: 'function',
          line: lineNo,
          endLine: findBraceBlockEnd(lines, i, { skipParams: true }),
          shared: Boolean(match[1]) || braceDepth === 0,
          exported: Boolean(match[1]),
        });
      } else if ((match = raw.match(/^\s*(export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/))) {
        const endLine = findBraceBlockEnd(lines, i);
        symbols.push({
          name: match[2],
          kind: 'class',
          line: lineNo,
          endLine,
          shared: Boolean(match[1]) || braceDepth === 0,
          exported: Boolean(match[1]),
        });
        if (braceDepth === 0) classEndLine = endLine;
      } else if ((match = raw.match(/^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/))) {
        symbols.push({
          name: match[2],
          kind: 'function',
          line: lineNo,
          endLine: findArrowFunctionEnd(lines, i),
          shared: Boolean(match[1]) || braceDepth === 0,
          exported: Boolean(match[1]),
        });
      } else if (
        braceDepth === 1
        && lineNo <= classEndLine
        && (match = raw.match(/^\s+(?:public\s+|protected\s+|private\s+)?(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*\{/))
        && !JS_CONTROL_KEYWORDS.has(match[1])
        && match[1] !== 'constructor'
      ) {
        symbols.push({
          name: match[1],
          kind: 'method',
          line: lineNo,
          endLine: findBraceBlockEnd(lines, i, { skipParams: true }),
          shared: !raw.includes('private ') && !match[1].startsWith('_'),
          exported: false,
        });
      }
    }
    const clean = stripStringsAndLineComments(raw);
    for (const ch of clean) {
      if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0) braceDepth--;
    }
  }
  return symbols;
}

function extractPythonSymbols(lines) {
  const symbols = [];
  const classStack = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.match(/^(\s*)/)[1].length;
    while (classStack.length && indent <= classStack[classStack.length - 1].indent) classStack.pop();
    let match;
    if ((match = raw.match(/^(\s*)class\s+([A-Za-z_][\w]*)\b/))) {
      const name = match[2];
      const shared = indent === 0 && !name.startsWith('_');
      symbols.push({ name, kind: 'class', line: i + 1, endLine: findPythonBlockEnd(lines, i, indent), shared, exported: shared });
      classStack.push({ indent, shared });
    } else if ((match = raw.match(/^(\s*)(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/))) {
      const name = match[2];
      const inPublicClass = classStack.length > 0 && classStack[classStack.length - 1].shared;
      const shared = !name.startsWith('_') && (indent === 0 || inPublicClass);
      symbols.push({
        name,
        kind: classStack.length ? 'method' : 'function',
        line: i + 1,
        endLine: findPythonBlockEnd(lines, i, indent),
        shared,
        exported: indent === 0 && !name.startsWith('_'),
      });
    }
  }
  return symbols;
}

function extractGoSymbols(lines) {
  const symbols = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    let match;
    if ((match = raw.match(/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/))) {
      const name = match[1];
      const exported = /^[A-Z]/.test(name);
      symbols.push({ name, kind: 'function', line: i + 1, endLine: findBraceBlockEnd(lines, i, { skipParams: true }), shared: exported, exported });
    } else if ((match = raw.match(/^type\s+([A-Za-z_][\w]*)\s+(?:struct|interface)\b/))) {
      const name = match[1];
      const exported = /^[A-Z]/.test(name);
      symbols.push({ name, kind: 'type', line: i + 1, endLine: findBraceBlockEnd(lines, i), shared: exported, exported });
    }
  }
  return symbols;
}

function extractRustSymbols(lines) {
  const symbols = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    let match;
    if ((match = raw.match(/^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\b/))) {
      const exported = Boolean(match[1]);
      symbols.push({ name: match[2], kind: 'function', line: i + 1, endLine: findBraceBlockEnd(lines, i, { skipParams: true }), shared: exported, exported });
    } else if ((match = raw.match(/^\s*(pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_][\w]*)\b/))) {
      const exported = Boolean(match[1]);
      symbols.push({ name: match[2], kind: 'type', line: i + 1, endLine: findBraceBlockEnd(lines, i), shared: exported, exported });
    }
  }
  return symbols;
}

function extractGenericSymbols(lines, lang) {
  const symbols = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    let match;
    if (lang === 'sh' && (match = raw.match(/^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\s*\)\s*\{/))) {
      symbols.push({ name: match[1], kind: 'function', line: i + 1, endLine: findBraceBlockEnd(lines, i), shared: true, exported: false });
    } else if (lang === 'generic' && (match = raw.match(/^\s*(?:public\s+|protected\s+|export\s+)?(?:static\s+)?(?:class|interface|struct|def|func|function)\s+([A-Za-z_][\w]*)\b/))) {
      symbols.push({ name: match[1], kind: 'symbol', line: i + 1, endLine: findBraceBlockEnd(lines, i), shared: !match[1].startsWith('_'), exported: false });
    }
  }
  return symbols;
}

/** Extract top-level and member symbol declarations with approximate line spans. */
export function extractSymbols(relPath, content) {
  const lang = langForPath(relPath);
  if (lang === 'other') return [];
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n');
  if (lang === 'js') return extractJsSymbols(lines);
  if (lang === 'py') return extractPythonSymbols(lines);
  if (lang === 'go') return extractGoSymbols(lines);
  if (lang === 'rs') return extractRustSymbols(lines);
  return extractGenericSymbols(lines, lang);
}

function extractHunkHeaderSymbol(raw) {
  const cleaned = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!cleaned) return '';
  const patterns = [
    /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\b/,
    /\b(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/,
    /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    /\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/,
    /\b(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/,
    /\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*\(/,
    /\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\b/,
    /\b(?:type|struct|enum|interface|trait|impl)\s+([A-Za-z_][\w]*)\b/,
  ];
  for (const re of patterns) {
    const m = cleaned.match(re);
    if (m) return m[1];
  }
  return '';
}

/** Parse `git diff -U0` output into a map of `relPath -> [{ start, end, count, isDeletion, header }]`. */
export function parseDiffHunks(diffText) {
  const hunksByFile = new Map();
  let currentFile = null;
  let expectingPlusHeader = false;
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const rawLine of String(diffText ?? '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (oldRemaining > 0 || newRemaining > 0) {
      if (line.startsWith('-')) { oldRemaining = Math.max(0, oldRemaining - 1); continue; }
      if (line.startsWith('+')) { newRemaining = Math.max(0, newRemaining - 1); continue; }
      if (line.startsWith(' ')) { oldRemaining = Math.max(0, oldRemaining - 1); newRemaining = Math.max(0, newRemaining - 1); continue; }
      if (line.startsWith('\\')) continue;
      oldRemaining = 0;
      newRemaining = 0;
    }
    if (line.startsWith('diff --git ')) {
      currentFile = null;
      expectingPlusHeader = false;
      continue;
    }
    if (line.startsWith('--- ')) {
      expectingPlusHeader = true;
      continue;
    }
    if (expectingPlusHeader && line.startsWith('+++ ')) {
      expectingPlusHeader = false;
      const target = diffPath(line.slice(4));
      currentFile = target === '/dev/null' ? null : target;
      if (currentFile && !hunksByFile.has(currentFile)) hunksByFile.set(currentFile, []);
      continue;
    }
    expectingPlusHeader = false;
    if (!currentFile || !line.startsWith('@@ ')) continue;
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s*(.*))?$/);
    if (!m) continue;
    oldRemaining = m[2] === undefined ? 1 : Number(m[2]);
    const start = Number(m[3]);
    const count = m[4] === undefined ? 1 : Number(m[4]);
    newRemaining = count;
    const isDeletion = count === 0;
    const end = isDeletion ? start : start + count - 1;
    hunksByFile.get(currentFile).push({
      start,
      end,
      count,
      isDeletion,
      header: extractHunkHeaderSymbol(m[5] || ''),
    });
  }
  return hunksByFile;
}

/** Resolve symbols overlapped by any diff hunk; collect allowlisted declaration-only fallbacks when no symbol matches. */
export function findTouchedSymbols(symbols, hunks) {
  const matched = new Map();
  const fallbacks = [];
  for (const h of hunks || []) {
    const isDeletion = h.isDeletion === true || h.count === 0;
    const overlapping = isDeletion
      ? symbols.filter(s => h.start >= s.line && h.start < s.endLine)
      : symbols.filter(s => h.start <= s.endLine && h.end >= s.line);
    const safeHeader = /^[A-Za-z_$][\w$]*$/.test(String(h.header ?? '')) ? h.header : extractHunkHeaderSymbol(h.header);
    if (overlapping.length > 0) {
      for (const s of overlapping) matched.set(`${s.name}:${s.line}`, s);
    } else if (isDeletion) {
      const loc = h.start <= 0 ? 'deleted at top of file' : `deleted after L${h.start}`;
      fallbacks.push(safeHeader ? `${loc} (${safeHeader})` : loc);
    } else {
      const loc = h.start === h.end ? `L${h.start}` : `L${h.start}-${h.end}`;
      fallbacks.push(safeHeader ? `${loc} (${safeHeader})` : loc);
    }
  }
  return {
    symbols: [...matched.values()].sort((a, b) => a.line - b.line),
    fallbacks: [...new Set(fallbacks)],
  };
}

export function isTestFile(relPath) {
  const p = String(relPath ?? '').replace(/\\/g, '/');
  return /(?:^|\/)(?:tests?|__tests__|spec|specs)\//i.test(p)
    || /(?:\.|_)(?:test|spec)\.[^/]+$/i.test(p)
    || /(?:^|\/)(?:test|spec)_[^/]+$/i.test(p);
}

function normalizedStem(relPath) {
  const base = path.posix.basename(String(relPath ?? '').replace(/\\/g, '/'));
  const noExt = base.replace(/\.[^.]+$/, '');
  return noExt
    .replace(/(?:\.|_)(?:test|spec)$/i, '')
    .replace(/^(?:test|spec)_/i, '')
    .toLowerCase();
}

function isDocFile(relPath) {
  const ext = path.extname(String(relPath ?? '')).toLowerCase();
  return ['.md', '.markdown', '.txt', '.rst', '.adoc'].includes(ext);
}

function isCommentOnlyLine(line) {
  return /^\s*(?:\/\/|#|\/\*|\*|--|<!--)/.test(line);
}

function isPureImportLine(line) {
  if (/^\s*(?:import\b|from\s+\S+\s+import\b|require\s*\(|use\s+[A-Za-z0-9_:]+\s*;)/.test(line)) return true;
  // Continuation line inside a multi-line `import { foo, bar } from '...'` block (bare identifiers/aliases only).
  if (/^\s*[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?(?:\s*,\s*[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?)*\s*,?\s*$/.test(line)) return true;
  return false;
}

function isSafeWorktreeFile(worktree, relPath, worktreeReal = null) {
  if (!relPath || path.isAbsolute(relPath) || relPath.startsWith('.debate-review/') || relPath === '.debate-review') return false;
  const segments = relPath.replace(/\\/g, '/').split('/');
  if (segments.some(seg => seg === '..' || seg === '.git')) return false;
  const rootReal = worktreeReal || fs.realpathSync(worktree);
  const full = path.resolve(worktree, relPath);
  const relFromRoot = path.relative(path.resolve(worktree), full);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) return false;
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const realParent = fs.realpathSync(path.dirname(full));
    const parentRel = path.relative(rootReal, realParent);
    return parentRel === '' || (!parentRel.startsWith('..') && !path.isAbsolute(parentRel));
  } catch {
    return false;
  }
}

function runGit(worktree, args) {
  return spawnSync('git', ['-C', worktree, '-c', 'core.quotePath=false', ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function escapeIndexPath(relPath) {
  return String(relPath ?? '').replace(/[\r\n\t\x00-\x1f]/g, ch => JSON.stringify(ch).slice(1, -1));
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncateToBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  const suffix = `\n...(truncated at ${maxBytes} bytes)\n`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const lines = text.split('\n');
  let out = '';
  for (const line of lines) {
    const next = out ? `${out}\n${line}` : line;
    if (Buffer.byteLength(next, 'utf8') > budget) break;
    out = next;
  }
  if (!out && budget > 0) {
    out = Buffer.from(text, 'utf8').subarray(0, budget).toString('utf8');
  }
  return { text: `${out}${suffix}`, truncated: true };
}

/**
 * Build a bounded, code-body-free context index of changed files/symbols, direct callers, and matching tests.
 */
export function buildContextIndex({
  worktree,
  range,
  changedFiles = [],
  trackedFiles = null,
  maxBytes = DEFAULT_CONTEXT_INDEX_MAX_BYTES,
  maxSymbols = DEFAULT_MAX_SYMBOLS,
  maxCallersPerSymbol = DEFAULT_MAX_CALLERS_PER_SYMBOL,
  maxTestFiles = DEFAULT_MAX_TEST_FILES,
} = {}) {
  const worktreeReal = fs.realpathSync(worktree);
  const safeFileCache = new Map();
  const isSafeCached = (relPath) => {
    if (safeFileCache.has(relPath)) return safeFileCache.get(relPath);
    const ok = isSafeWorktreeFile(worktree, relPath, worktreeReal);
    safeFileCache.set(relPath, ok);
    return ok;
  };
  const diffProc = runGit(worktree, ['diff', '-U0', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', range]);
  const diffUnavailable = Boolean(diffProc.error) || diffProc.status !== 0;
  const hunksByFile = diffUnavailable ? new Map() : parseDiffHunks(diffProc.stdout);

  const fileEntries = [];
  const candidateShared = [];
  const changedSet = new Set(changedFiles);

  for (const relPath of changedFiles) {
    if (diffUnavailable) {
      fileEntries.push({ relPath, symbols: [], fallbacks: ['diff unavailable'] });
      continue;
    }
    const hunks = hunksByFile.get(relPath) || [];
    if (!isSafeCached(relPath)) {
      fileEntries.push({ relPath, symbols: [], fallbacks: ['deleted or unavailable'] });
      continue;
    }
    const full = path.join(worktree, relPath);
    const stat = fs.statSync(full);
    if (stat.size > MAX_SOURCE_BYTES) {
      const fallbacks = hunks.map(h => (h.isDeletion
        ? (h.start <= 0 ? 'deleted at top of file' : `deleted after L${h.start}`)
        : (h.start === h.end ? `L${h.start}` : `L${h.start}-${h.end}`)));
      fileEntries.push({ relPath, symbols: [], fallbacks: fallbacks.length ? fallbacks : ['large file'] });
      continue;
    }
    const buf = fs.readFileSync(full);
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) {
      fileEntries.push({ relPath, symbols: [], fallbacks: ['binary'] });
      continue;
    }
    const content = buf.toString('utf8');
    const allSyms = extractSymbols(relPath, content);
    const touched = findTouchedSymbols(allSyms, hunks);
    fileEntries.push({ relPath, symbols: touched.symbols, fallbacks: touched.fallbacks });

    if (!isTestFile(relPath)) {
      for (const s of touched.symbols) {
        if (!s.shared) continue;
        if (GENERIC_SYMBOLS.has(s.name)) continue;
        if (s.name.length < (s.exported ? 3 : 4)) continue;
        candidateShared.push({ ...s, file: relPath });
      }
    }
  }

  // Prioritize explicitly exported symbols, deduplicate by name, cap at maxSymbols.
  candidateShared.sort((a, b) => Number(b.exported) - Number(a.exported) || a.file.localeCompare(b.file) || a.line - b.line);
  const searchedSymbols = [];
  const seenNames = new Set();
  for (const s of candidateShared) {
    if (seenNames.has(s.name)) continue;
    seenNames.add(s.name);
    searchedSymbols.push(s);
    if (searchedSymbols.length >= maxSymbols) break;
  }

  const callersBySymbol = new Map(searchedSymbols.map(s => [s.name, { calls: [], callCount: 0, refs: [], refCount: 0, lastLoc: '' }]));
  const testFilesByReason = new Map();
  let callersUnavailable = false;
  let testsUnavailable = false;

  // Batched single git-grep for all candidate shared symbols (fixed-string whole-word, NUL-delimited paths, skip binary).
  if (searchedSymbols.length > 0) {
    const grepArgs = ['grep', '-z', '-n', '-I', '-F', '-w'];
    for (const s of searchedSymbols) grepArgs.push('-e', s.name);
    grepArgs.push('--');
    const grepProc = runGit(worktree, grepArgs);
    if (grepProc.error || (grepProc.status !== 0 && grepProc.status !== 1)) {
      callersUnavailable = true;
    } else if (grepProc.status === 0 && grepProc.stdout) {
      const symbolRegexes = searchedSymbols.map(s => {
        const escaped = escapeRegExp(s.name);
        return {
          sym: s,
          re: new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`),
          callRe: new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?:\\s*<[^>]{1,80}>|\\s*\\?\\.|!)?\\s*\\(`),
        };
      });
      const stdout = grepProc.stdout;
      let pos = 0;
      while (pos < stdout.length) {
        const nul1 = stdout.indexOf('\0', pos);
        if (nul1 === -1) break;
        const file = stdout.slice(pos, nul1);
        const lineStart = nul1 + 1;
        const nl = stdout.indexOf('\n', lineStart);
        const recordEnd = nl === -1 ? stdout.length : nl;
        const nul2 = stdout.indexOf('\0', lineStart);
        const colon = stdout.indexOf(':', lineStart);
        const sep = (nul2 !== -1 && nul2 < recordEnd)
          ? nul2
          : (colon !== -1 && colon < recordEnd ? colon : -1);
        pos = nl === -1 ? stdout.length : nl + 1;
        if (!file || sep <= lineStart) continue;
        const lineNo = Number(stdout.slice(lineStart, sep));
        if (!Number.isInteger(lineNo) || !isSafeCached(file)) continue;
        const text = stdout.slice(sep + 1, recordEnd).replace(/\r$/, '');
        if (isCommentOnlyLine(text)) continue;

        const fileIsTest = isTestFile(file);
        const fileIsDoc = isDocFile(file);
        const pureImport = isPureImportLine(text);
        const fileLang = langForPath(file);
        const codeText = (!fileIsTest && !fileIsDoc && !pureImport)
          ? stripStringsAndLineComments(text, { hashComments: fileLang === 'py' || fileLang === 'sh' || fileLang === 'other' })
          : null;
        const displayPath = escapeIndexPath(file);
        for (const { sym, re, callRe } of symbolRegexes) {
          if (file === sym.file && lineNo === sym.line) continue;
          if (fileIsTest) {
            if (!re.test(text)) continue;
            if (!testFilesByReason.has(file)) testFilesByReason.set(file, new Set());
            testFilesByReason.get(file).add(`refs ${sym.name}`);
          } else if (codeText !== null) {
            if (!re.test(codeText)) continue;
            const bucket = callersBySymbol.get(sym.name);
            const loc = `${displayPath}:${lineNo}`;
            if (bucket.lastLoc === loc) continue;
            bucket.lastLoc = loc;
            if (callRe.test(codeText)) {
              bucket.callCount++;
              if (bucket.calls.length < maxCallersPerSymbol) bucket.calls.push(loc);
            } else {
              bucket.refCount++;
              if (bucket.refs.length < maxCallersPerSymbol) bucket.refs.push(loc);
            }
          }
        }
      }
    }
  }

  // Stem-based matching test files from tracked non-quarantined files (compare stems before fs checks).
  const changedStems = new Set(
    changedFiles
      .filter(f => !isTestFile(f))
      .map(normalizedStem)
      .filter(stem => stem.length >= 2 && !GENERIC_STEMS.has(stem)),
  );
  if (changedStems.size > 0) {
    let candidateTracked = trackedFiles;
    if (!Array.isArray(candidateTracked)) {
      const lsProc = runGit(worktree, ['ls-files', '-z']);
      if (lsProc.error || lsProc.status !== 0) {
        testsUnavailable = true;
        candidateTracked = [];
      } else {
        candidateTracked = lsProc.stdout ? lsProc.stdout.split('\0').filter(Boolean) : [];
      }
    }
    for (const file of candidateTracked) {
      if (!file || !isTestFile(file)) continue;
      if (!changedStems.has(normalizedStem(file))) continue;
      if (!isSafeCached(file)) continue;
      if (!testFilesByReason.has(file)) testFilesByReason.set(file, new Set());
      testFilesByReason.get(file).add('name match');
    }
  }

  const lines = [
    '# Precomputed Review Context Index',
    'Deterministic map of touched symbols, bounded direct callers/references, and matching tests (not exhaustive; verify dynamic/indirect call sites in the checkout).',
    '',
    '## Changed files and touched symbols',
  ];
  let totalTouchedSymbols = 0;
  for (const entry of fileEntries) {
    totalTouchedSymbols += entry.symbols.length;
    const parts = [
      ...entry.symbols.map(s => `${s.name} (L${s.line}-${s.endLine})`),
      ...entry.fallbacks,
    ];
    lines.push(`- ${escapeIndexPath(entry.relPath)}: ${parts.length ? parts.join(', ') : '(no hunks)'}`);
  }

  lines.push('', '## Direct callers and references of changed shared symbols (non-test)');
  let totalCallers = 0;
  let renderedCallerSymbols = 0;
  if (callersUnavailable) {
    lines.push('- (unavailable: git grep failed)');
  } else {
    for (const sym of searchedSymbols) {
      const bucket = callersBySymbol.get(sym.name);
      const totalMatches = (bucket?.callCount || 0) + (bucket?.refCount || 0);
      if (totalMatches === 0) continue;
      renderedCallerSymbols++;
      const shown = [
        ...bucket.calls.slice(0, maxCallersPerSymbol),
        ...bucket.refs.slice(0, Math.max(0, maxCallersPerSymbol - bucket.calls.length)),
      ];
      totalCallers += shown.length;
      const extra = totalMatches > shown.length ? ` (+${totalMatches - shown.length} more)` : '';
      lines.push(`- \`${sym.name}\` (${escapeIndexPath(sym.file)}:${sym.line}): ${shown.join(', ')}${extra}`);
    }
    if (renderedCallerSymbols === 0) lines.push('- (none found)');
  }

  lines.push('', '## Related test files');
  const sortedTests = [...testFilesByReason.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const shownTests = sortedTests.slice(0, maxTestFiles);
  if (shownTests.length === 0) {
    lines.push(testsUnavailable ? '- (unavailable: git ls-files failed)' : '- (none found)');
  } else {
    for (const [file, reasons] of shownTests) {
      const tag = changedSet.has(file) ? 'in diff, ' : '';
      lines.push(`- ${escapeIndexPath(file)} (${tag}${[...reasons].sort().join(', ')})`);
    }
    if (sortedTests.length > maxTestFiles) {
      lines.push(`- (+${sortedTests.length - maxTestFiles} more test files)`);
    }
    if (testsUnavailable) {
      lines.push('- (note: stem-based test lookup unavailable because git ls-files failed)');
    }
  }

  const rawText = `${lines.join('\n')}\n`;
  const { text, truncated } = truncateToBytes(rawText, maxBytes);
  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    truncated,
    changedFiles: fileEntries.length,
    symbols: totalTouchedSymbols,
    searchedSymbols: searchedSymbols.length,
    callers: totalCallers,
    testFiles: shownTests.length,
  };
}
