// Shared temp-directory and Git helpers, isolated from the developer's own Git configuration.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// A Git hook in a linked worktree exports GIT_DIR and GIT_INDEX_FILE. Left in place, the tests and the commands they start would commit to that repository.
for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];

/** A new temp directory, by its real path: macOS links /var to /private/var, and Git reports the latter. */
export function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** Run Git in `cwd`, fail the test when Git fails, and return the trimmed output. */
export function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Commit everything in the worktree and return the new commit. */
export function commitAll(dir, message) {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A repository on `main` with one commit of `files`. The identity is stored in it, for commands that commit there themselves. */
export function makeRepo(dir, files = { 'app.js': 'export const x = 1;\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.email', 'test@example.com'], ['user.name', 'Test'], ['commit.gpgsign', 'false']]) git(dir, 'config', key, value);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  commitAll(dir, 'chore: init');
  return dir;
}
