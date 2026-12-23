// apps.mjs — desktop apps that start the host CLIs (T3 Code, Orca) and differ from a plain terminal.
// Supporting another app is one more APPS row; no other script names an app. Apps that only start the real CLIs need none.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { branchOf, cliCommand, git, gitText, githubRepoFromUrl, remotePushUrls, repoIdentity, repositoryScope, resolveCommit, shellQuote } from './common.mjs';

const t3Home = () => process.env.T3CODE_HOME || path.join(os.homedir(), '.t3');
function orcaData() {
  const { env } = process;
  if (env.ORCA_USER_DATA_PATH) return env.ORCA_USER_DATA_PATH;
  return process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'orca') : path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca');
}
/** Existing `<parent>/<any>/<leaf>` directories. */
function homesUnder(parent, leaf) {
  let names;
  try { names = fs.readdirSync(parent); } catch { return []; }
  return names.map(name => path.join(parent, name, leaf)).filter(dir => fs.existsSync(dir));
}

/**
 * active(env): this process runs inside the app. hasPlanMode: false when users cannot put a session in plan mode, so
 * usually no plan gate can fire. pushTools: per host, the app's agent tools that push outside the shell. pushProblem(input): why such
 * a call cannot be checked here, else null; `head` in its input names the branch. uncoveredHomes(): { host, dir } of agent
 * homes the app owns, which do not load our hooks. note: what doctor tells the user.
 */
export const APPS = [
  {
    label: 'T3 Code',
    active: env => Boolean(env.T3CODE_THREAD_ID),
    installed: () => fs.existsSync(t3Home()),
    hasPlanMode: false,
    pushTools: {
      claude: ['mcp__t3-code__pull_request_create'],
      codex: ['mcp__t3-code__pull_request_create', 'mcp__t3-code-direct__pull_request_create'],
    },
    pushProblem: (input) => {
      if (input.private === true) return 'private: true pushes to a different repository, which this gate cannot check';
      if (input.environmentId === undefined || input.environmentId === null) return null;
      let own = null;
      try { own = fs.readFileSync(path.join(t3Home(), 'userdata', 'environment-id'), 'utf8').trim(); } catch { /* unknown: refuse below */ }
      return own && input.environmentId === own ? null : 'environmentId names another machine, whose branches this gate cannot see';
    },
    uncoveredHomes: () => homesUnder(path.join(t3Home(), 'userdata', 'providers', 'antigravity'), 'antigravity-acp').map(dir => ({ host: 'agy', dir })),
    note: 'has no plan mode for you to turn on, so your threads have no plan gate: Claude threads get a reminder, Codex threads review a plan only when you ask. pull_request_create is gated in Claude and Codex threads, not in OpenCode or Antigravity ones',
  },
  {
    label: 'Orca (experimental)',
    active: env => Boolean(env.ORCA_WORKTREE_ID || env.ORCA_AGENT_SESSION_ID),
    installed: () => fs.existsSync(orcaData()),
    hasPlanMode: true,
    pushTools: {},
    pushProblem: () => null,
    uncoveredHomes: () => homesUnder(path.join(orcaData(), 'codex-accounts'), 'home').map(dir => ({ host: 'codex', dir })),
    note: 'starts your own CLIs with your own hooks, so plans, code and Git are gated as in a terminal',
  },
];

export const activeApp = (env = process.env) => APPS.find(app => app.active(env)) ?? null;
export const installedApps = () => APPS.filter(app => app.installed());
export const appForPushTool = (host, toolName) => APPS.find(app => app.pushTools[host]?.includes(toolName)) ?? null;
/** Hook matcher for the push tools of the installed apps on one host; null when there are none. */
export function pushToolMatcher(host) {
  const tools = installedApps().flatMap(app => app.pushTools[host] ?? []);
  return tools.length ? `^(${tools.join('|')})$` : null;
}

/** The remote a push of `branch` goes to: Git's push settings, the branch's own upstream, then origin or the only remote. */
function pushRemote(root, branch, gitOpts) {
  const config = (key) => { const r = git(root, ['config', '--get', key], { ...gitOpts, allowFail: true }); return r.status === 0 ? r.stdout.trim() : ''; };
  const configured = config(`branch.${branch}.pushRemote`) || config('remote.pushDefault');
  if (configured) return configured;
  const upstream = config(`branch.${branch}.remote`);
  if (upstream && upstream !== '.' && config(`branch.${branch}.merge`) === `refs/heads/${branch}`) return upstream;
  const remotes = gitText(root, ['remote'], gitOpts).split('\n').filter(Boolean);
  return remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null;
}

/** Remote-tracking refs describe the fetch address, so they say nothing about a push that goes somewhere else. */
function pushesWhereItFetches(root, remote, gitOpts) {
  const fetchUrl = git(root, ['remote', 'get-url', remote], { allowFail: true, ...gitOpts }).stdout.trim(), pushUrls = remotePushUrls(root, remote, gitOpts);
  if (!fetchUrl || pushUrls?.length !== 1) return false;
  return pushUrls[0] === fetchUrl || (githubRepoFromUrl(fetchUrl) !== null && githubRepoFromUrl(fetchUrl) === githubRepoFromUrl(pushUrls[0]));
}

/**
 * Gate for an app's own push tool. It pushes commits and never creates them, so it passes only when the branch already
 * equals its remote-tracking ref: whatever it would push went through the shell gate first. Refs are compared by name
 * because an approved push sets no upstream. A dirty worktree does not matter here.
 */
export function appPushDecision({ app, toolName, input, cwd: startedIn, home, gitOpts = {} }) {
  const deny = (why, target = null) => ({ decision: 'deny', reason: `debate-code: ${app.label}'s ${toolName} pushes outside the push gate, so it may only run once the branch is published: ${why}.${target ? ` Publish the approved commit first: run ${cliCommand('code approve-push')} --run <id> --remote ${shellQuote(target.remote)} --ref ${shellQuote(`refs/heads/${target.branch}`)} --reason "user approved: ...", execute the returned command verbatim, then call this tool again.` : ''}` });
  // In a project folder that is not a repository, the app pushes from the only one directly inside it.
  const nested = repoIdentity(startedIn, gitOpts) ? [] : homesUnder(startedIn, '.git').map(path.dirname);
  const cwd = nested.length === 1 ? nested[0] : startedIn;
  const identity = repoIdentity(cwd, gitOpts);
  if (!identity) return deny(`${startedIn}, where this session started, is neither a Git worktree nor a folder with exactly one repository`);
  if (!repositoryScope(cwd, { home, ...gitOpts }).gitGate) return { decision: 'pass' };
  if (!input) return deny('its input could not be read');
  const problem = app.pushProblem(input);
  if (problem) return deny(problem);
  const root = identity.worktreeRoot;
  const branch = input.head ?? branchOf(root, gitOpts);
  if (typeof branch !== 'string' || !branch) return deny('HEAD is detached, so there is no branch to compare');
  const local = resolveCommit(root, `refs/heads/${branch}`, gitOpts);
  if (!local) return deny(`there is no local branch ${branch}`);
  const remote = pushRemote(root, branch, gitOpts);
  if (!remote) return deny(`it is unclear which remote ${branch} goes to; set remote.pushDefault`);
  // The app drops a leading "<remote>/" from the branch name, so it would push to a ref nobody approved.
  if (branch.startsWith(`${remote}/`)) return deny(`${branch} starts with the name of its remote; rename the branch`);
  if (!pushesWhereItFetches(root, remote, gitOpts)) return deny(`${remote} pushes to a different address than it fetches from, so what was published there is unknown. After an approved push, open the pull request in the shell with gh pr create`);
  const published = resolveCommit(root, `refs/remotes/${remote}/${branch}`, gitOpts);
  if (published) return published === local ? { decision: 'pass' } : deny(`${branch} is at ${local.slice(0, 12)} and ${remote}/${branch} at ${published.slice(0, 12)}`, { remote, branch });
  // A single-branch or shallow clone records no ref for other branches, even after the approved push.
  const fetch = `git fetch ${shellQuote(remote)} ${shellQuote(`refs/heads/${branch}:refs/remotes/${remote}/${branch}`)}`;
  return deny(`${branch} is not on ${remote} yet, or this clone does not track it (if it was already pushed, run \`${fetch}\` and call this tool again)`, { remote, branch });
}
