// Which changes count as docs or tests only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { changeKind } from '../skills/cross-agent-review/scripts/lib/change-kind.mjs';

const file = (path, newMode = '100644', oldMode = '100644') => ({ path, oldMode, newMode });
const kind = (...paths) => changeKind(paths.map(path => file(path)));

test('docs are READMEs, changelogs and prose or pictures in a docs folder', () => {
  for (const path of ['README.md', 'packages/api/README.fr.md', 'CHANGELOG.md', 'docs/setup.md', 'docs/assets/hero.png', 'site/docs/a/b.rst']) assert.equal(kind(path), 'docs', path);
  for (const path of ['notes.md', 'requirements.txt', 'docs/requirements.txt', 'docs/conf.py', 'docs/page.mdx', 'docs/assets/hero.svg', 'documents/a.md', 'LICENSE']) assert.equal(kind(path), 'code', path);
});

test('text that agents follow is never docs', () => {
  for (const path of ['AGENTS.md', 'docs/CLAUDE.md', 'tests/AGENTS.md', 'docs/agents/style.md', '.cursor/rules/a.md', 'skills/deploy/README.md', 'docs/prompts/review.md', 'docs/ｐrompts/review.md', 'docs/writing-skills.md', 'docs/cursor-rules.md', 'docs/llms.md', '.opencode/commands/README.md', '.opencode/commands/docs/release.md']) assert.equal(kind(path), 'code', path);
});

test('tests are recognised by folder or by name', () => {
  for (const path of ['tests/a.py', 'pkg/test/data.json', 'src/__tests__/a.ts', 'src/a.test.mjs', 'src/a.spec.ts', 'pkg/a_test.go', 'lib/a_spec.rb', 'pkg/test_a.py', 'conftest.py']) assert.equal(kind(path), 'tests', path);
  for (const path of ['src/latest/a.py', 'src/contest.py', 'src/testing.py', 'specs/openapi.yaml', 'lib/tensor_spec.py', 'node/src/chain_spec.rs', '.github/tests/run.sh', '.claude/hooks/tests/a.sh']) assert.equal(kind(path), 'code', path);
});

test('one other file, a symlink or a submodule makes the whole change code', () => {
  assert.equal(kind('docs/a.md', 'tests/a.py'), 'docs and tests');
  assert.equal(kind('docs/a.md', 'src/a.py'), 'code');
  assert.equal(changeKind([]), 'code');
  assert.equal(changeKind([file('docs/a.md', '120000', '000000')]), 'code');
  assert.equal(changeKind([file('tests/vendor', '160000', '160000')]), 'code');
  assert.equal(changeKind([file('docs/a.md', '000000')]), 'docs', 'a deleted doc');
});
