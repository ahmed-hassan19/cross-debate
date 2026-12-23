#!/usr/bin/env node
// debate.mjs — the single entrypoint (one permission allowlist entry covers every command).
import path from 'node:path';
import { SEATS, runCli, isMainModule, usage, parseArgs, printJson, resolveCwdArg, repositoryScope, changeRepositoryScope, debateHome, ensureHome, statsCommand, skillVersion } from './lib/common.mjs';

const HELP = `debate.mjs — plan cross-review, local candidate review with a push gate, and two-model PR review

Usage:
  debate.mjs plan <command> ...       cross-review a final plan (plan --help)
  debate.mjs code <command> ...       review a local candidate commit, approve pushes (code --help)
  debate.mjs review <pr|--local> ...  two-model debate review of a GitHub PR or working tree (review --help)
  debate.mjs native submit ...        hand back the answer of a reviewer you started (native --help)
  debate.mjs settings                 change reviewers and options on one screen, in your own terminal
  debate.mjs on|off [--cwd <dir>]     turn automatic reviews on or off for a repository (scope enable|disable)
  debate.mjs check                    check the installation (setup doctor)
  debate.mjs setup [reviewers|hooks|doctor] configure reviewers and host hooks, check the install (setup --help)
  debate.mjs scope enable|disable|status [--cwd <dir>] [--json]
  debate.mjs scope git-gate enable|disable [--cwd <dir>] [--json]   lift or restore the commit/push gate; reviews stay on
  debate.mjs stats [--kind plan|code] [--seat ${SEATS.join('|')}] [--since 30d] [--json]
  debate.mjs hook <agent> <event>     host hook dispatcher (JSON payload on stdin)

Environment: DEBATE_HOME (default ~/.local/share/debate), DEBATE=off. --help never launches a model.
Automatic reviews are on in Git repositories by default; scope disable opts out a repository and linked worktrees.
`;

function shared(argv) {
  const { flags, positional } = parseArgs(argv.slice(1), { booleans: ['json'], values: ['cwd', 'kind', 'seat', 'since'] });
  if (flags.help) { process.stdout.write(HELP); return 0; }
  if (argv[0] === 'stats') { ensureHome(debateHome()); return statsCommand(flags, debateHome()); }
  const cwd = resolveCwdArg(flags.cwd ?? process.cwd());
  const gate = positional[0] === 'git-gate';
  const action = gate ? positional[1] : positional[0];
  if (positional.length !== (gate ? 2 : 1) || !(gate ? ['enable', 'disable'] : ['enable', 'disable', 'status']).includes(action)) throw usage('scope requires enable, disable, status, or git-gate enable|disable');
  const result = action === 'status' ? { ok: true, ...repositoryScope(cwd) } : changeRepositoryScope(cwd, action === 'enable', debateHome(), gate ? 'debate.gitGate' : 'debate.enabled');
  // Agents run without a terminal and parse the JSON; a person at a terminal gets a summary unless they ask for --json.
  if (process.stdout.isTTY && !flags.json) process.stdout.write(scopeSummary(result));
  else printJson(result);
  return 0;
}

export function scopeSummary(r) {
  const lines = [r.identity
    ? `Automatic reviews are ${r.enabled ? 'on' : 'off'} in ${r.identity.worktreeRoot}${r.enabled && !r.effective ? ', but paused everywhere' : ''}`
    : 'Automatic reviews are off here: this folder is not in a Git repository'];
  if (r.effective && r.gitGate === false) lines.push('git gate is off (debate.gitGate=false): commits and pushes are not enforced');
  for (const w of r.warnings || []) lines.push(`warning: ${w}`);
  if (r.supersededApprovals) lines.push(`${r.supersededApprovals} pending push approval(s) revoked`);
  if (r.activeCandidates?.length) lines.push(`${r.activeCandidates.length} active review candidate(s) in this repository`);
  if (r.enabled && r.effective && r.supersededApprovals !== undefined && r.changed !== 'debate.gitGate') lines.push('Start a fresh agent session there; plan and code reviews now run automatically.');
  lines.push('(--json prints the full result)');
  return `${lines.join('\n')}\n`;
}

/** review.mjs exits 2 (usage) and 3 (already reviewed) itself; any thrown failure exits 1 with the debate-review: prefix. */
async function review(argv) {
  try {
    await (await import('./review.mjs')).main(argv);
  } catch (error) {
    process.stderr.write(`debate-review: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  }
}

/** Reviewers and Git run inside code that someone else may have written, where a relative PATH entry would find its programs. */
function dropRelativePath() {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  if (dirs.length) process.env.PATH = dirs.join(path.delimiter);
  else delete process.env.PATH; // an empty PATH searches the current directory too
}

export async function main(argv) {
  dropRelativePath();
  const [cmd, ...rest] = argv;
  if ((cmd === 'plan' || cmd === 'code') && rest[0] === 'scope') return runCli(shared, rest);
  switch (cmd) {
    case 'plan': return runCli((await import('./plan.mjs')).main, rest);
    case 'code': return runCli((await import('./code.mjs')).main, rest);
    case 'review': return review(rest);
    case 'native': return runCli((await import('./lib/reviewers/native.mjs')).main, rest);
    case 'hook': process.exitCode = (await import('./hooks.mjs')).main(rest); return;
    case 'setup': return runCli((await import('./setup.mjs')).main, rest);
    case 'settings': return runCli((await import('./settings.mjs')).main, rest);
    case 'on': return runCli(shared, ['scope', 'enable', ...rest]);
    case 'off': return runCli(shared, ['scope', 'disable', ...rest]);
    case 'check': return runCli((await import('./setup.mjs')).main, ['doctor', ...rest]);
    case 'scope': case 'stats': return runCli(shared, argv);
    case '--help': case '-h': process.stdout.write(HELP); return;
    case '--version': case '-v': console.log(`cross-agent-review ${skillVersion()}`); return;
    default: process.stdout.write(HELP); process.exitCode = 2;
  }
}

if (isMainModule(import.meta.url)) await main(process.argv.slice(2));
