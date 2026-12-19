import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { AGENT_CONFIG, INSTRUCTION_FILES } from '../skills/cross-debate/scripts/review.mjs';

const skill = new URL('../skills/cross-debate/', import.meta.url);
const read = rel => fs.readFileSync(new URL(rel, skill), 'utf8');
const native = read('references/native.md');
const placeholders = text => new Set([...text.matchAll(/\{\{([A-Z_]+)\}\}/g)].map(m => m[1]));
const templates = ['assets/review-brief.md', ...fs.readdirSync(new URL('assets/prompts/', skill)).sort().map(name => `assets/prompts/${name}`)];

test('SKILL.md keeps CLI mode as the default and routes native mode to its reference', () => {
  const skillMd = read('SKILL.md');
  assert.match(skillMd, /\[references\/native\.md\]\(references\/native\.md\)/);
  assert.match(skillMd, /Never use it where cross-debate hooks are active/);
  assert.match(native, /Never where cross-debate hooks are active/);
});

test('native mode links every reviewer brief and explains each placeholder, with none stale', () => {
  for (const rel of templates) assert.ok(native.includes(`](../${rel})`), `native.md does not link ${rel}`);
  const used = new Set(templates.flatMap(rel => [...placeholders(read(rel))]));
  const documented = placeholders(native);
  for (const name of used) assert.ok(documented.has(name), `native.md does not explain {{${name}}}`);
  for (const name of documented) assert.ok(used.has(name), `native.md explains unknown {{${name}}}`);
});

test('native schema sections are the ones the CLI pastes into review briefs', () => {
  const sections = read('references/schema.md').split(/^## /m);
  for (const [n, schema] of [[1, 'findings'], [2, 'debate'], [3, 'final']]) {
    assert.ok(sections[n].startsWith(`${n}. \`debate-review.${schema}.v1\``), `schema section ${n} moved`);
    assert.match(native, new RegExp(`section ${n}\\b`));
  }
});

test('native snapshot captures the working tree without touching the index and quarantines what the CLI quarantines', () => {
  const blocks = [...native.matchAll(/```sh\n([\s\S]*?)```/g)].map(m => m[1].replace(/^ {3}/gm, ''));
  assert.equal(blocks.length, 2, 'expected the snapshot and quarantine blocks');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debate-native-'));
  try {
    const repo = path.join(root, 'repo');
    const env = { ...process.env, TMPDIR: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const opts = { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], opts);
    const bash = script => execFileSync('bash', ['-c', `set -eo pipefail\n${script}`], { ...opts, cwd: repo });
    const write = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    const configPaths = AGENT_CONFIG.map(name => (/\.jsonc?$/.test(name) ? name : `${name}/settings.json`));
    const instructionPaths = [...INSTRUCTION_FILES].flatMap((name) => {
      const mixedCase = name.replace(/^(.*)(\.md)$/, (_, stem, ext) => stem.toUpperCase() + ext);
      return [mixedCase, `pkg/deep/${mixedCase}`];
    });
    fs.mkdirSync(repo);
    git('init', '-q');
    write('app.txt', 'one\n');
    write('.gitignore', 'ignored.txt\n');
    for (const rel of [...configPaths, ...instructionPaths]) write(rel, 'instructions\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD').trim();
    write('app.txt', 'one\ntwo\n');
    git('add', 'app.txt');
    write('app.txt', 'one\ntwo\nthree\n');
    write('new.txt', 'untracked\n');
    write('ignored.txt', 'ignored\n');
    const index = git('diff', '--cached');
    const status = git('status', '--porcelain');

    const printed = bash(blocks[0].replace('<base-sha>', base));
    const snapshot = printed.match(/snapshot=(\S+)/)?.[1];
    assert.ok(snapshot && fs.existsSync(snapshot), `no snapshot path in: ${printed}`);
    const diff = fs.readFileSync(path.join(snapshot, '.debate-review/diff.patch'), 'utf8');
    assert.match(diff, /^\+three$/m, 'unstaged edits are reviewed');
    assert.match(diff, /^diff --git a\/new\.txt b\/new\.txt$/m, 'untracked files are reviewed');
    assert.doesNotMatch(diff, /ignored\.txt/, 'ignored files stay out');
    assert.equal(git('diff', '--cached'), index, 'the real index is untouched');
    assert.equal(git('status', '--porcelain'), status, 'the real working tree is untouched');

    bash(`snapshot=${JSON.stringify(snapshot)}\n${blocks[1]}`);
    for (const rel of [...configPaths, ...instructionPaths]) {
      assert.equal(fs.existsSync(path.join(snapshot, rel)), false, `${rel} survived quarantine`);
    }
    assert.ok(fs.existsSync(path.join(snapshot, 'app.txt')));
    const cleanup = native.match(/`(rm -rf "\$\{snapshot%\/\*\}" && git worktree prune)`/)?.[1];
    assert.ok(cleanup, 'native.md names the snapshot cleanup');
    bash(`snapshot=${JSON.stringify(snapshot)}\n${cleanup}`);
    assert.equal(fs.existsSync(path.dirname(snapshot)), false, 'the snapshot and its temporary index are removed');
    assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1, 'the snapshot worktree is pruned');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
