// Fence-aware Markdown plan section parser and bounded line diff for Round 2+ plan briefs.
// Zero external dependencies; all helpers are pure and return new values without mutating inputs.

export const DEFAULT_MAX_PLAN_DIFF_BYTES = 12 * 1024;
const MAX_LCS_CELLS = 250_000;
const BROAD_REWRITE_RATIO = 0.65;

function normalizeText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n');
}

function canonicalBody(lines) {
  const stripped = lines.map(l => l.replace(/[ \t]+$/g, ''));
  let start = 0;
  while (start < stripped.length && stripped[start] === '') start++;
  let end = stripped.length;
  while (end > start && stripped[end - 1] === '') end--;
  return stripped.slice(start, end).join('\n');
}

function fenceState(line, open) {
  const m = line.match(/^\s*(`{3,}|~{3,})/);
  if (!m) return open;
  const mark = m[1];
  if (!open) return { ch: mark[0], len: mark.length };
  if (mark[0] === open.ch && mark.length >= open.len && /^\s*(`{3,}|~{3,})\s*$/.test(line)) return null;
  return open;
}

/**
 * Splits a Markdown plan into ordered sections with collision-free internal IDs and hierarchical display keys.
 * Headings inside fenced backtick/tilde code blocks are preserved as body lines.
 */
export function parsePlanSections(text) {
  const lines = normalizeText(text).split('\n');
  const sections = [];
  const stack = [];
  const pathCounts = new Map();
  let fence = null;
  let current = { id: JSON.stringify([[], 1]), key: '(preamble)', heading: '', level: 0, startLine: 1, lines: [] };

  const pushCurrent = () => {
    const body = canonicalBody(current.lines);
    if (current.level === 0 && !body) return;
    sections.push({
      id: current.id,
      key: current.key,
      heading: current.heading,
      level: current.level,
      startLine: current.startLine,
      lines: [...current.lines],
      body,
    });
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const nextFence = fenceState(line, fence);
    const headingMatch = !fence && !nextFence ? line.match(/^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/) : null;
    if (headingMatch) {
      pushCurrent();
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title });
      const pathTuple = stack.map(s => [s.level, s.title]);
      const pathSig = JSON.stringify(pathTuple);
      const count = (pathCounts.get(pathSig) || 0) + 1;
      pathCounts.set(pathSig, count);
      const id = JSON.stringify([pathTuple, count]);
      const baseKey = stack.map(s => s.title).join(' > ');
      const key = count === 1 ? baseKey : `${baseKey} (#${count})`;
      current = { id, key, heading: line, level, startLine: lineIdx + 2, lines: [] };
      continue;
    }
    fence = nextFence;
    current.lines.push(line);
  }
  pushCurrent();
  return sections;
}

function lcsEdits(a, b) {
  const n = a.length;
  const m = b.length;
  if (n * m > MAX_LCS_CELLS) {
    let pre = 0;
    while (pre < n && pre < m && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < n - pre && suf < m - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;
    const ops = [];
    for (let i = 0; i < pre; i++) ops.push({ op: ' ', line: a[i] });
    for (let i = pre; i < n - suf; i++) ops.push({ op: '-', line: a[i] });
    for (let j = pre; j < m - suf; j++) ops.push({ op: '+', line: b[j] });
    for (let i = n - suf; i < n; i++) ops.push({ op: ' ', line: a[i] });
    return ops;
  }

  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ op: ' ', line: a[i++] }); j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ op: '-', line: a[i++] });
    else ops.push({ op: '+', line: b[j++] });
  }
  while (i < n) ops.push({ op: '-', line: a[i++] });
  while (j < m) ops.push({ op: '+', line: b[j++] });
  return ops;
}

/**
 * Formats line-level edits into unified hunks with explicit old/new line ranges and `context` unchanged lines.
 */
export function diffLines(prevLines, currLines, options = 2) {
  const { context = 2, prevStartLine = 1, currStartLine = 1 } = typeof options === 'number'
    ? { context: options }
    : (options || {});
  const ops = lcsEdits(prevLines, currLines);
  let oldCursor = prevStartLine;
  let newCursor = currStartLine;
  const positioned = ops.map(entry => {
    const oldNo = oldCursor;
    const newNo = newCursor;
    if (entry.op !== '+') oldCursor += 1;
    if (entry.op !== '-') newCursor += 1;
    return { ...entry, oldNo, newNo };
  });

  const changeIdx = [];
  for (let i = 0; i < positioned.length; i++) if (positioned[i].op !== ' ') changeIdx.push(i);
  if (!changeIdx.length) return { lines: [], changedCount: 0 };

  const ranges = [];
  for (const idx of changeIdx) {
    const start = Math.max(0, idx - context);
    const end = Math.min(positioned.length - 1, idx + context);
    if (ranges.length && start <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const out = [];
  for (const [start, end] of ranges) {
    let oldCount = 0;
    let newCount = 0;
    let oldStart = null;
    let newStart = null;
    for (let k = start; k <= end; k++) {
      if (positioned[k].op !== '+') {
        if (oldStart === null) oldStart = positioned[k].oldNo;
        oldCount += 1;
      }
      if (positioned[k].op !== '-') {
        if (newStart === null) newStart = positioned[k].newNo;
        newCount += 1;
      }
    }
    if (oldStart === null) oldStart = Math.max(0, positioned[start].oldNo - 1);
    if (newStart === null) newStart = Math.max(0, positioned[start].newNo - 1);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let k = start; k <= end; k++) out.push(`${positioned[k].op}${positioned[k].line}`);
  }
  return { lines: out, changedCount: changeIdx.length };
}

function reorderedIds(prevCommon, currCommon) {
  if (prevCommon.length === currCommon.length && prevCommon.every((id, i) => id === currCommon[i])) return [];
  const ops = lcsEdits(prevCommon, currCommon);
  const kept = new Set(ops.filter(o => o.op === ' ').map(o => o.line));
  return currCommon.filter(id => !kept.has(id));
}

/**
 * Builds a bounded section-and-line summary of changes between two plan snapshots.
 */
export function buildPlanDiff(prevPlan, currPlan, { prevRound = 1, maxBytes = DEFAULT_MAX_PLAN_DIFF_BYTES } = {}) {
  const prevSections = parsePlanSections(prevPlan);
  const currSections = parsePlanSections(currPlan);
  const prevById = new Map(prevSections.map(s => [s.id, s]));
  const currById = new Map(currSections.map(s => [s.id, s]));

  const addedIds = [];
  const removedIds = [];
  const modifiedIds = [];
  const prevCommon = prevSections.filter(s => currById.has(s.id)).map(s => s.id);
  const currCommon = currSections.filter(s => prevById.has(s.id)).map(s => s.id);
  const reorderedIdList = reorderedIds(prevCommon, currCommon);
  const reorderedSet = new Set(reorderedIdList);
  let unchanged = 0;

  for (const s of currSections) {
    const prior = prevById.get(s.id);
    if (!prior) addedIds.push(s.id);
    else if (prior.body !== s.body) modifiedIds.push(s.id);
    else if (!reorderedSet.has(s.id)) unchanged += 1;
  }
  for (const s of prevSections) {
    if (!currById.has(s.id)) removedIds.push(s.id);
  }

  const added = addedIds.map(id => currById.get(id).key);
  const removed = removedIds.map(id => prevById.get(id).key);
  const modified = modifiedIds.map(id => currById.get(id).key);
  const reordered = reorderedIdList.map(id => currById.get(id).key);

  if (!addedIds.length && !removedIds.length && !modifiedIds.length && !reorderedIdList.length) {
    const text = `No textual changes since round ${prevRound}.`;
    return { changed: false, added, removed, modified, reordered, unchanged, truncated: false, text, diffBytes: Buffer.byteLength(text) };
  }

  const summaryParts = [];
  if (modified.length) summaryParts.push(`modified: ${modified.join(', ')}`);
  if (added.length) summaryParts.push(`added: ${added.join(', ')}`);
  if (removed.length) summaryParts.push(`removed: ${removed.join(', ')}`);
  if (reordered.length) summaryParts.push(`reordered: ${reordered.join(', ')}`);
  const headerLines = [
    `Changed sections since round ${prevRound}: ${summaryParts.join('; ')}.`,
    `Unchanged sections: ${unchanged}.`,
  ];
  if (addedIds.length || removedIds.length || reorderedIdList.length) {
    headerLines.push(`Current section order: ${currSections.map((s, idx) => `${idx + 1}. ${s.key}`).join(' | ')}.`);
  }

  const currIndexById = new Map(currSections.map((s, idx) => [s.id, idx]));
  const hunkBlocks = [];
  let changedLines = 0;
  for (const id of modifiedIds) {
    const prevSec = prevById.get(id);
    const currSec = currById.get(id);
    const d = diffLines(prevSec.lines, currSec.lines, { prevStartLine: prevSec.startLine, currStartLine: currSec.startLine });
    changedLines += d.changedCount;
    if (d.lines.length) hunkBlocks.push(`### [modified] ${currSec.key}\n${d.lines.join('\n')}`);
  }
  for (const id of addedIds) {
    const currSec = currById.get(id);
    const lines = currSec.lines;
    const idx = currIndexById.get(id);
    const placement = idx > 0 ? `after: ${currSections[idx - 1].key}` : 'at start';
    changedLines += lines.length || 1;
    hunkBlocks.push(`### [added] ${currSec.key} (${placement})\n${lines.map(l => `+${l}`).join('\n')}`);
  }
  for (const id of removedIds) {
    const prevSec = prevById.get(id);
    const lines = prevSec.lines;
    changedLines += lines.length || 1;
    hunkBlocks.push(`### [removed] ${prevSec.key}\n${lines.map(l => `-${l}`).join('\n')}`);
  }

  const prevLineCount = Math.max(1, normalizeText(prevPlan).split('\n').length);
  const currLineCount = Math.max(1, normalizeText(currPlan).split('\n').length);
  const fullText = hunkBlocks.length ? [...headerLines, '', ...hunkBlocks].join('\n') : headerLines.join('\n');
  const fullBytes = Buffer.byteLength(fullText);
  const broadRewrite = currLineCount >= 20 && (changedLines / (prevLineCount + currLineCount)) > BROAD_REWRITE_RATIO;

  if (fullBytes > maxBytes || broadRewrite) {
    const text = [...headerLines, 'Line diff omitted (broad rewrite or size cap); inspect full plan below.'].join('\n');
    return { changed: true, added, removed, modified, reordered, unchanged, truncated: true, text, diffBytes: Buffer.byteLength(text) };
  }
  return { changed: true, added, removed, modified, reordered, unchanged, truncated: false, text: fullText, diffBytes: fullBytes };
}
