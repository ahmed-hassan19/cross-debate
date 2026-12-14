// review.mjs — `debate.mjs review`
//
// Review a GitHub PR or a local working tree with two implementers that debate, then post one review.
//
//   1. main reviewer   → findings
//   2. debate reviewer → confirm / refute / downgrade each finding, add its own
//   3. main reviewer   → final call (agreed / contested / withdrawn)
//   4. post one review with inline comments (or print it with --dry-run / --local)
//
// Shells out to git, gh, and delegate-skills relays in --read-only. Never commits, never
// edits the PR branch, never approves or requests changes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { run, text, log } from './lib/shell.mjs';
import { scanDiffForSecrets, hasSymlinkParent } from './lib/common.mjs';
import { snapshotWorkingTree } from './lib/local.mjs';
import { parseTarget, parseOrigin, projectPath, cloneUrl, fetchPR, alreadyReviewed, fetchSpec, postReview } from './lib/forge.mjs';
import { diffLineMap, anchor } from './lib/diff.mjs';
import { resolveRole, dispatchWithFallback, extractJson, stripRoleFallbacks } from './lib/dispatch.mjs';
import { validateFindings, validateDebate, validateFinal } from './lib/validate.mjs';
import { renderInline, renderBody } from './lib/render.mjs';

/** Project-level agent settings that can launch commands (hooks, plugins, MCP servers) when a reviewer session starts. */
export const AGENT_CONFIG = ['.claude', '.codex', '.opencode', 'opencode.json', 'opencode.jsonc', '.mcp.json'];

import { buildBrief } from './lib/briefs.mjs';

const HELP = `debate.mjs review — two-model debate review of a GitHub PR or a local working tree

Usage:
  debate.mjs review --local [--base <ref>] [--repo-dir <dir>] [options]
  debate.mjs review <pr-url | number> [--dry-run] [options]

Targets:
  GitHub        https://github.com/<owner>/<repo>/pull/<n> (GitHub Enterprise hosts need gh auth)
  <n>           resolved against the origin of the current clone

Options:
  --local                   Review the working tree. No forge access. Prints the review.
  --main <implementer>      Main reviewer (claude|codex|cursor|grok|pi…; opencode only via a lane). Default: the lane.
  --debate <implementer>    Debate reviewer. Default: the lane.
  --main-lane <name>        Fleet lane for main (default: review-main).
  --debate-lane <name>      Fleet lane for debate (default: review-debate).
  --global-lanes-only       Require global bindings for reviewer lanes.
  --contested post|drop     Findings debate refuted but main kept (default: post, tagged).
  --min-confidence <0-1>    Drop findings (main F* and debate D*) below this confidence (default: 0.5).
  --base <ref>              Base override (PR: forge base sha; --local: origin/HEAD, else main, else master).
  --repo-dir <dir>          Local clone (PR) or the working tree to snapshot (--local). Default: cwd.
  --out-dir <dir>           Artifacts (default: ~/.cache/debate-review/… ).
  --timeout <dur>           Per-implementer relay watchdog (default: 30m).
  --dry-run                 Print a live PR review instead of posting. Does not combine with --local.
  --force                   Post even if this head sha already has a debate-review.
  --keep                    Keep the temporary worktree (PR) or snapshot clone (--local).
  --help

Exit codes: 0 posted/printed · 1 failure · 2 usage · 3 head already reviewed (use --force)
`;

// ============================================================ args

function parseArgs(argv) {
  const opts = {
    mainLane: 'review-main',
    debateLane: 'review-debate',
    contested: 'post',
    minConfidence: 0.5,
    timeout: '30m',
  };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) fail(2, `missing value for ${arg}`);
      return argv[++i];
    };

    if (arg === '--help' || arg === '-h') { process.stdout.write(HELP); process.exit(0); }
    else if (arg === '--main') opts.main = value();
    else if (arg === '--debate') opts.debate = value();
    else if (arg === '--main-lane') opts.mainLane = value();
    else if (arg === '--debate-lane') opts.debateLane = value();
    else if (arg === '--global-lanes-only') opts.globalLanesOnly = true;
    else if (arg === '--contested') opts.contested = value();
    else if (arg === '--min-confidence') opts.minConfidence = Number(value());
    else if (arg === '--base') opts.base = value();
    else if (arg === '--repo-dir') opts.repoDir = value();
    else if (arg === '--out-dir') opts.outDir = value();
    else if (arg === '--timeout') opts.timeout = value();
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--local') opts.local = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg.startsWith('--')) fail(2, `unknown option ${arg}`);
    else positional.push(arg);
  }

  if (opts.local && opts.dryRun) {
    fail(2, '--local and --dry-run do not combine; --local prints a working tree, --dry-run prints a live PR');
  }
  if (opts.local && positional.length !== 0) {
    fail(2, '--local does not take a PR URL; drop the URL or use --dry-run');
  }
  if (!opts.local && opts.dryRun && positional.length !== 1) {
    fail(2, '--dry-run needs a PR URL; for a working tree use --local');
  }
  if (!opts.local && positional.length !== 1) fail(2, HELP);
  if (!['post', 'drop'].includes(opts.contested)) fail(2, '--contested must be post or drop');
  if (!(opts.minConfidence >= 0 && opts.minConfidence <= 1)) fail(2, '--min-confidence must be 0..1');

  if (!opts.local) opts.target = positional[0];
  return opts;
}

function fail(code, message) {
  process.stderr.write(`debate-review: ${message}\n`);
  process.exit(code);
}

// ============================================================ local checkout

function currentOrigin() {
  const r = run('git', ['remote', 'get-url', 'origin'], { allowFail: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

function cloneMatches(dir, target) {
  const r = run('git', ['-C', dir, 'remote', 'get-url', 'origin'], { allowFail: true });
  if (r.status !== 0) return false;
  const origin = parseOrigin(r.stdout.trim());
  return origin
    && origin.host === target.host
    && origin.origin.toLowerCase() === target.origin.toLowerCase()
    && origin.owner.toLowerCase() === target.owner.toLowerCase()
    && origin.repo.toLowerCase() === target.repo.toLowerCase();
}

/** Find a local clone of the PR's repo: --repo-dir, else cwd, else a cache clone. */
function findClone(target, opts, auth) {
  if (opts.repoDir) {
    if (!cloneMatches(opts.repoDir, target)) throw new Error(`--repo-dir origin does not match ${projectPath(target)}`);
    return path.resolve(opts.repoDir);
  }

  const top = run('git', ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (top.status === 0 && cloneMatches(top.stdout.trim(), target)) return top.stdout.trim();

  const cacheName = [target.host, target.origin, target.owner, target.repo].join('__').replace(/\//g, '__');
  const cache = path.join(os.homedir(), '.cache', 'debate-review', 'clones', cacheName);
  if (!fs.existsSync(cache)) {
    log(`cloning ${projectPath(target)} into ${cache}`);
    run('git', [...auth.args, 'clone', '--filter=blob:none', cloneUrl(target), cache],
      { env: auth.env, stdio: ['ignore', 'ignore', 'inherit'] });
  }
  return cache;
}

/** Fetch the PR head + base and check the head out in a throwaway worktree. */
function makeWorktree(clone, pr, baseBranch, auth) {
  fetchHead(clone, pr, auth);
  run('git', [...auth.args, '-C', clone, 'fetch', '--quiet', 'origin', baseBranch], { env: auth.env });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-review-'));
  fs.rmSync(dir, { recursive: true, force: true }); // git wants to create it
  run('git', ['-C', clone, 'worktree', 'add', '--detach', '--quiet', dir, pr.head]);
  return dir;
}

/** Fetch the ref that carries the PR head. */
function fetchHead(clone, pr, auth) {
  const first = run('git', [...auth.args, '-C', clone, 'fetch', '--quiet', 'origin', pr.fetchRef],
    { allowFail: true, env: auth.env });
  if (first.status !== 0) throw new Error(`cannot fetch ${pr.fetchRef}\n${first.stderr}`);
  if (run('git', ['-C', clone, 'cat-file', '-e', `${pr.head}^{commit}`], { allowFail: true }).status !== 0) {
    throw new Error(`fetched ${pr.fetchRef}, but reviewed head ${pr.head} is missing; the head may have moved`);
  }
}

function removeWorktree(clone, dir) {
  run('git', ['-C', clone, 'worktree', 'remove', '--force', dir], { allowFail: true });
}

// ============================================================ briefs

/**
 * Instruction files reviewer CLIs load on their own (Claude: CLAUDE.md; Codex and OpenCode: AGENTS.md), at any depth.
 * Lowercase: matching ignores case, because on a case-insensitive filesystem `claude.md` answers an open of `CLAUDE.md`.
 * NFKC first: APFS also folds lookalikes such as `ſ` (U+017F), so `AGENTſ.md` answers an open of `AGENTS.md`.
 */
export const INSTRUCTION_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'agents.override.md']);

/**
 * Delete tracked instruction files from the checkout, so a reviewed change cannot instruct its own reviewers.
 * Their head versions stay reviewable in the diff. Returns the removed paths.
 */
export function quarantineInstructions(worktree) {
  const tracked = run('git', ['-C', worktree, 'ls-files', '-z']).stdout.split('\0').filter(Boolean);
  const removed = tracked.filter(rel => INSTRUCTION_FILES.has(path.posix.basename(rel).normalize('NFKC').toLowerCase())
    && !hasSymlinkParent(worktree, rel, { strict: true }));
  for (const rel of removed) fs.rmSync(path.join(worktree, rel), { force: true });
  return removed;
}

/** Files that document how code should be written in this repo (the Standards axis), in listing order. */
const ROOT_STANDARDS = ['CONTRIBUTING.md', 'CODING_STANDARDS.md', 'CLAUDE.md', 'AGENTS.md', '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/copilot-instructions.md', '.cursorrules'];
const NESTED_STANDARDS = ['CLAUDE.md', 'AGENTS.md'];
const STANDARDS_DIRS = ['docs/agents', '.cursor/rules'];
const STANDARDS_MAX_BYTES = 100 * 1024;
const STANDARDS_MAX_FILES = 20;
const PATHSPEC_CHUNK = 500;

/**
 * Standards as of the base commit, never the head: a change must not rewrite the rules it is judged by.
 * Nested CLAUDE.md/AGENTS.md come from each ancestor directory of a changed path and apply at or below it.
 * Regular-file blobs only, so symlinks (mode 120000) and submodules are never followed.
 * Ordered root files, then nested deepest-first, then directory entries, so the cap drops the least specific.
 */
export function findStandards(worktree, baseRef, changed = []) {
  const dirs = new Set();
  for (const rel of changed) {
    const parts = rel.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const nested = [...dirs].flatMap(dir => NESTED_STANDARDS.map(name => `${dir}/${name}`));
  const wanted = new Set([...ROOT_STANDARDS, ...nested]);
  const specs = [...wanted, ...STANDARDS_DIRS];

  const found = new Map();
  for (let i = 0; i < specs.length; i += PATHSPEC_CHUNK) {
    const chunk = specs.slice(i, i + PATHSPEC_CHUNK);
    const listing = run('git', ['--literal-pathspecs', '-C', worktree, 'ls-tree', '-r', '-l', '-z', baseRef, '--', ...chunk]).stdout;
    for (const record of listing.split('\0').filter(Boolean)) {
      const tab = record.indexOf('\t');
      const [mode, type, oid, size] = record.slice(0, tab).split(/ +/);
      const rel = record.slice(tab + 1);
      if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) continue;
      if (Number(size) > STANDARDS_MAX_BYTES) continue;
      if (!wanted.has(rel) && !STANDARDS_DIRS.some(dir => rel.startsWith(`${dir}/`))) continue;
      found.set(rel, oid);
    }
  }

  const depth = rel => rel.split('/').length;
  const roots = ROOT_STANDARDS.filter(rel => found.has(rel));
  const nestedFound = nested.filter(rel => found.has(rel)).sort((a, b) => depth(b) - depth(a) || a.localeCompare(b));
  const dirEntries = [...found.keys()].filter(rel => STANDARDS_DIRS.some(dir => rel.startsWith(`${dir}/`))).sort();
  const ordered = [...roots, ...new Set([...nestedFound, ...dirEntries])].map(rel => ({
    path: rel,
    oid: found.get(rel),
    scope: nestedFound.includes(rel) ? `${path.posix.dirname(rel)}/**` : null,
  }));
  return { entries: ordered.slice(0, STANDARDS_MAX_FILES), omitted: Math.max(0, ordered.length - STANDARDS_MAX_FILES) };
}

/** Write base copies under `.debate-review/standards/` with a `.txt` suffix, so no CLI loads them as instructions. */
export function writeStandards(worktree, inputDir, { entries, omitted }) {
  const listed = [];
  for (const entry of entries) {
    const rel = path.posix.join('standards', `${entry.path}.txt`);
    const dest = path.join(inputDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, run('git', ['-C', worktree, 'cat-file', 'blob', entry.oid], { encoding: 'buffer' }).stdout, { flag: 'wx' });
    const scope = entry.scope ? `, applies to \`${entry.scope}\`` : '';
    listed.push(`\`.debate-review/${rel}\` (base copy of \`${entry.path}\`${scope})`);
  }
  if (!listed.length) return 'none found at the base commit, skip the Standards axis';
  return listed.join(', ') + (omitted ? `; ${omitted} more standards file(s) omitted by the ${STANDARDS_MAX_FILES}-file cap` : '');
}

// ============================================================ findings

/**
 * Efficiency findings are advisory, so never blocking. A stray label is corrected rather than failing the run,
 * which would discard finished reviewer passes. The debate pass may not add efficiency findings at all: its
 * gap sweep is blocking-only. Returns the warnings.
 */
export function coerceEfficiency(doc, stage) {
  const warnings = [];
  if (stage === 'debate') {
    for (const f of doc.new_findings) if (f.axis === 'efficiency') warnings.push(`debate: dropped ${f.id}, efficiency is outside the gap sweep`);
    doc.new_findings = doc.new_findings.filter(f => f.axis !== 'efficiency');
    return warnings;
  }
  for (const f of doc.findings) {
    if (f.axis === 'efficiency' && f.severity === 'blocking') {
      f.severity = 'non-blocking';
      warnings.push(`${stage}: ${f.id} is an efficiency finding, made non-blocking`);
    }
  }
  return warnings;
}

/**
 * After the final stage: take each entry's axis from its original F* or D* finding (the final schema carries none), keep
 * efficiency non-blocking, and attach the original suggestion only when the final ruling left its location
 * unchanged, the debate confirmed it (confirm covers the replacement), and the final stage did not veto it
 * with `suggestion: null`. The final stage never authors a suggestion. Returns warnings.
 */
export function finalizeFindings(finalDoc, findings, debate) {
  const originals = new Map([...findings.findings, ...debate.new_findings].map(f => [f.id, f]));
  const verdicts = new Map(debate.verdicts.map(v => [v.id, v.verdict]));
  for (const f of finalDoc.findings) {
    const original = originals.get(f.id);
    f.axis = original.axis ?? f.axis;
    const vetoed = f.suggestion === null;
    delete f.suggestion;
    const sameRange = f.file === original.file && f.line_start === original.line_start && f.line_end === original.line_end;
    const endorsed = !vetoed && f.status === 'agreed' && (f.id.startsWith('D') || verdicts.get(f.id) === 'confirm');
    if (original.suggestion !== undefined && sameRange && endorsed) f.suggestion = original.suggestion;
  }
  return coerceEfficiency(finalDoc, 'final');
}

/**
 * True when stage 3 (`final`) can be skipped deterministically:
 * - always when neither reviewer reported any findings, or
 * - on a local review when stage 2 unanimously confirmed every finding, added no new findings,
 *   every finding is non-blocking, and no finding carries a suggestion patch.
 */
export function canSkipFinal(findings, debate, { local = false } = {}) {
  if (findings.findings.length === 0 && debate.new_findings.length === 0) return true;
  if (!local) return false;
  if (debate.new_findings.length !== 0) return false;
  if (debate.verdicts.length !== findings.findings.length) return false;
  if (!debate.verdicts.every(v => v.verdict === 'confirm')) return false;
  return findings.findings.every(f => f.severity !== 'blocking' && f.suggestion === undefined);
}

/** Synthesize a valid debate-review.final.v1 document when stage 3 is skipped deterministically. */
export function synthesizeUnanimousFinal(head, findings, debate) {
  const verdictsById = new Map(debate.verdicts.map(v => [v.id, v]));
  const doc = {
    schema: 'debate-review.final.v1',
    head,
    summary: findings.findings.length
      ? (findings.summary || `${findings.findings.length} finding(s) confirmed by both reviewers.`)
      : (findings.summary || 'No material findings from either reviewer.'),
    findings: findings.findings.map(f => {
      const verdict = verdictsById.get(f.id);
      return {
        id: f.id,
        status: 'agreed',
        severity: f.severity,
        ...(f.axis !== undefined ? { axis: f.axis } : {}),
        file: f.file,
        line_start: f.line_start,
        line_end: f.line_end,
        claim: f.claim,
        ...(f.evidence !== undefined ? { evidence: f.evidence } : {}),
        ...(f.recommendation !== undefined ? { recommendation: f.recommendation } : {}),
        ...(verdict?.reason ? { debate_note: verdict.reason } : {}),
      };
    }),
  };
  validateFinal(doc, findings, debate);
  const warnings = finalizeFindings(doc, findings, debate);
  return { doc, warnings };
}

/** The suggestion to render, only when the posted anchor covers exactly the finding's lines. */
export function gateSuggestion(a, f) {
  if (typeof f.suggestion !== 'string' || a.snapped) return undefined;
  const exact = a.line === f.line_end
    && (f.line_start === f.line_end ? a.start_line === undefined : a.start_line === f.line_start);
  return exact ? f.suggestion : undefined;
}

// ============================================================ flow

export async function main(argv) {
  const opts = parseArgs(argv);

  let target = null;
  let pr;
  let clone;
  let worktree;
  let outDir;
  let localSnapshot = null;
  let repoDirForRoles;
  const auth = { args: [], env: process.env };
  const printOnly = Boolean(opts.local || opts.dryRun);

  if (opts.local) {
    const given = opts.repoDir
      ? path.resolve(opts.repoDir)
      : text('git', ['rev-parse', '--show-toplevel']);
    localSnapshot = snapshotWorkingTree(given, { keep: opts.keep, base: opts.base });
    repoDirForRoles = text('git', ['-C', given, 'rev-parse', '--show-toplevel']);
    pr = localSnapshot.pr;
    worktree = localSnapshot.dir;
    clone = localSnapshot.dir;
    outDir = opts.outDir || path.join(
      os.homedir(),
      '.cache',
      'debate-review',
      'local',
      path.basename(repoDirForRoles),
      pr.headRef.replace(/\//g, '__'),
      pr.head.slice(0, 12),
    );
    log(`local ${path.basename(repoDirForRoles)} @ ${pr.head.slice(0, 10)} (${pr.headRef} → ${pr.baseRef})`);
  } else {
    target = parseTarget(opts.target, currentOrigin());
    pr = fetchPR(target);
    log(`${projectPath(target)}#${target.number} @ ${pr.head.slice(0, 10)} (${pr.headRef} → ${pr.baseRef})`);
    outDir = opts.outDir || path.join(
      os.homedir(),
      '.cache',
      'debate-review',
      `${target.owner.replace(/\//g, '__')}__${target.repo}`,
      String(target.number),
      pr.head.slice(0, 12),
    );

    if (!opts.force && !opts.dryRun && alreadyReviewed(target, pr)) {
      log('this head already has a debate-review; use --force to post another');
      process.exit(3);
    }

    clone = findClone(target, opts, auth);
    worktree = makeWorktree(clone, pr, pr.baseRef, auth);
    repoDirForRoles = clone;
  }

  const baseRef = opts.local ? pr.baseSha : (opts.base || pr.baseSha);
  const startedAt = new Date().toISOString();

  const runLog = {
    schema: 'debate-review.run.v1',
    local: Boolean(opts.local),
    repoDir: opts.local ? repoDirForRoles : undefined,
    snapshotDir: opts.local ? localSnapshot.dir : undefined,
    base: opts.local ? { name: pr.baseRef, sha: pr.baseSha } : undefined,
    snapshotCommit: opts.local ? pr.head : undefined,
    target,
    pr,
    outDir,
    printOnly,
    force: Boolean(opts.force),
    startedAt,
    stages: {},
  };
  const save = () => fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(runLog, null, 2));

  try {
    fs.mkdirSync(outDir, { recursive: true });
    const range = `${baseRef}${pr.emptyBase ? '..' : '...'}HEAD`;
    const diff = text('git', ['-C', worktree, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', range]);
    if (!diff.trim()) throw new Error('empty diff, nothing to review');
    const secretHits = scanDiffForSecrets(diff);
    if (secretHits.length) {
      runLog.secretHits = secretHits;
      save();
      throw new Error(`${secretHits.length} potential secret(s) in the diff; no reviewer ran: ${secretHits.map(h => `${h.file} (diff line ${h.diffLine}, ${h.pattern})`).join('; ')}`);
    }
    const commits = text('git', ['-C', worktree, 'log', pr.emptyBase ? 'HEAD' : `${baseRef}..HEAD`, '--oneline']);
    const lineMap = diffLineMap(diff);
    // The worktree is this command's disposable checkout of possibly untrusted code. Agent configuration in it would
    // run when a reviewer starts (a headless Claude session loads project hooks), so it is removed first.
    for (const name of AGENT_CONFIG) fs.rmSync(path.join(worktree, name), { recursive: true, force: true });
    runLog.quarantined = quarantineInstructions(worktree);
    // Read-only relays may not run git (the Claude relay allows only Read/Glob/Grep), so hand them the diff as files.
    // Exclusive creation: a checkout-provided .debate-review entry or symlink must not redirect these writes.
    const inputDir = path.join(worktree, '.debate-review');
    try { fs.mkdirSync(inputDir); } catch (e) { throw new Error(e.code === 'EEXIST' ? 'the reviewed tree contains .debate-review; refusing to write review inputs over it' : e.message); }
    fs.writeFileSync(path.join(inputDir, 'diff.patch'), diff, { flag: 'wx' });
    fs.writeFileSync(path.join(inputDir, 'commits.txt'), commits, { flag: 'wx' });
    const changed = run('git', ['-C', worktree, 'diff', '--name-only', '-z', '--no-renames', range]).stdout.split('\0').filter(Boolean);
    const standards = writeStandards(worktree, inputDir, findStandards(worktree, baseRef, changed));
    runLog.warnings = [];
    const warn = (list) => { for (const w of list) { log(w); runLog.warnings.push(w); } };

    const shared = {};
    const who = {
      main: resolveRole('main', { explicit: opts.main, lane: opts.mainLane, cwd: repoDirForRoles, globalOnly: Boolean(opts.globalLanesOnly) }, shared),
      debate: resolveRole('debate', { explicit: opts.debate, lane: opts.debateLane, cwd: repoDirForRoles, globalOnly: Boolean(opts.globalLanesOnly) }, shared),
    };
    runLog.who = { main: stripRoleFallbacks(who.main), debate: stripRoleFallbacks(who.debate) };
    const chains = {
      main: [runLog.who.main, ...(who.main.fallbacks || [])],
      debate: [runLog.who.debate, ...(who.debate.fallbacks || [])],
    };
    runLog.failovers = [];
    save();

    const common = {
      BASE: baseRef,
      HEAD: pr.head,
      STANDARDS: standards,
    };
    const warnFailovers = (list) => {
      if (!list?.length) return;
      warn(list.map(f => `${f.stage}: ${f.fromLane || f.fromImplementer} hit rate limit (${f.resetHint || 'no reset hint'}); fell back to ${f.toLane || f.toImplementer}`));
    };
    const runStage = (stage, roleKey, brief, parseAndValidate) => {
      let stageRun;
      try {
        stageRun = dispatchWithFallback({ role: stage, chain: chains[roleKey], brief, cwd: worktree, outDir, timeout: opts.timeout });
      } catch (err) {
        if (err && (err.who || err.failovers?.length)) {
          runLog.stages[stage] = { who: err.who ?? chains[roleKey][0], seconds: err.seconds ?? null, failovers: err.failovers ?? [], doc: null, failed: true };
          if (err.failovers?.length) { runLog.failovers.push(...err.failovers); warnFailovers(err.failovers); }
          save();
        }
        throw err;
      }
      chains[roleKey] = chains[roleKey].slice(stageRun.candidateIndex);
      runLog.stages[stage] = { who: stageRun.who, seconds: stageRun.seconds, failovers: stageRun.failovers, doc: null };
      if (stageRun.failovers.length) { runLog.failovers.push(...stageRun.failovers); warnFailovers(stageRun.failovers); }
      save();
      try {
        const doc = parseAndValidate(stageRun.text);
        runLog.stages[stage].doc = doc;
        save();
        return doc;
      } catch (err) {
        runLog.stages[stage].failed = true;
        save();
        throw err;
      }
    };

    const spec = opts.local ? 'none found, skip the Spec axis' : fetchSpec(target, pr, commits);

    const mainBrief = buildBrief('main', {
      ...common,
      PR_TITLE: pr.title,
      PR_BODY: pr.body.slice(0, 6000) || '(empty)',
      SPEC: spec,
    });
    const findings = runStage('main', 'main', mainBrief, (text) => {
      const doc = validateFindings(extractJson(text));
      doc.findings = doc.findings.filter(f => (f.confidence ?? 1) >= opts.minConfidence);
      warn(coerceEfficiency(doc, 'main'));
      return doc;
    });
    log(`main: ${findings.findings.length} finding(s) after the confidence filter`);

    const findingsJson = JSON.stringify(findings);
    const debateBrief = buildBrief('debate', {
      ...common,
      FINDINGS_JSON: findingsJson,
    });
    const debate = runStage('debate', 'debate', debateBrief, (text) => {
      const doc = validateDebate(extractJson(text), findings);
      doc.new_findings = doc.new_findings.filter(f => (f.confidence ?? 1) >= opts.minConfidence);
      warn(coerceEfficiency(doc, 'debate'));
      return doc;
    });
    log(`debate: ${debate.verdicts.length} verdict(s), ${debate.new_findings.length} new finding(s) after the confidence filter`);
    if (runLog.failovers.length) {
      const m = runLog.stages.main.who;
      const d = runLog.stages.debate.who;
      if (m.implementer === d.implementer && (m.dials?.model ?? null) === (d.dials?.model ?? null)) {
        warn(['failover resulted in main and debate using the same implementer and model; reviewer diversity is reduced']);
      }
    }

    let finalDoc;
    if (canSkipFinal(findings, debate, { local: Boolean(opts.local) })) {
      const synthesized = synthesizeUnanimousFinal(pr.head, findings, debate);
      warn(synthesized.warnings);
      finalDoc = synthesized.doc;
      runLog.stages.final = { shortCircuited: true, seconds: 0, doc: finalDoc };
      log(`final: skipped (${findings.findings.length ? 'unanimous local advisory findings' : 'no findings'})`);
    } else {
      const finalBrief = buildBrief('final', {
        ...common,
        FINDINGS_JSON: findingsJson,
        DEBATE_JSON: JSON.stringify(debate),
      });
      finalDoc = runStage('final', 'main', finalBrief, (text) => {
        const doc = validateFinal(extractJson(text), findings, debate);
        warn(finalizeFindings(doc, findings, debate));
        return doc;
      });
    }
    finalDoc.head = pr.head;
    save();

    const toPost = (finalDoc.findings || []).filter(f =>
      f.status === 'agreed' || (f.status === 'contested' && opts.contested === 'post'));

    const comments = [];
    const unanchored = [];
    for (const f of toPost) {
      const a = anchor(lineMap, f);
      if (!a) { unanchored.push(f); continue; }
      let body = renderInline(f, gateSuggestion(a, f));
      if (a.snapped) body += `\n_(anchored to the nearest diff line; the finding named ${f.line_start}-${f.line_end})_\n`;
      comments.push({ ...a, body, claim: f.claim });
    }
    const body = renderBody({ who: { main: runLog.stages.main.who, debate: runLog.stages.debate.who }, finalDoc, posted: toPost, unanchored });

    runLog.posted = {
      body,
      comments,
      withdrawn: (finalDoc.findings || []).filter(f => f.status === 'withdrawn').map(f => f.id),
    };
    save();

    if (printOnly) {
      const kind = opts.local ? 'local' : 'dry-run';
      process.stdout.write(`\n===== REVIEW BODY =====\n${body}\n`);
      for (const c of comments) {
        const range = c.start_line ? `${c.start_line}-${c.line}` : String(c.line);
        process.stdout.write(`\n===== ${c.path}:${range} =====\n${c.body}\n`);
      }
      process.stdout.write(`\n(${kind}: nothing posted; artifacts in ${outDir})\n`);
    } else {
      const result = postReview(target, pr, body, comments);
      runLog.postResult = result;
      save();
      log(`posted ${comments.length} inline comment(s): ${result.url}`);
      process.stdout.write(`${result.url}\n`);
    }
  } finally {
    if (opts.local) {
      if (localSnapshot) localSnapshot.cleanup();
    } else if (!opts.keep) {
      removeWorktree(clone, worktree);
    }
    runLog.finishedAt = new Date().toISOString();
    try { save(); } catch { /* snapshot cleanup may have already finished */ }
  }
}
