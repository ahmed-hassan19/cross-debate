// change-kind.mjs — which changes are docs or tests only, so that code reviews can spend less on them.
import { git } from './common.mjs';

const AGENT_INSTRUCTION_BASENAMES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'agents.override.md', 'gemini.md', '.cursorrules', 'copilot-instructions.md']);
/** Hidden folders configure tools: .github, .claude, .opencode. */
const HIDDEN_FOLDER = /(?:^|\/)\.[^/]+\//;
/** Docs that name agents, skills or prompts may be read by an agent, which makes them behaviour. */
const FOR_AGENTS = /(?:^|[/._ -])(?:agents?|skills?|claude|codex|cursor|copilot|gemini|opencode|llms?|prompts?)(?=[/._ -]|$)/i;
/** SVG is left out because it can contain scripts. */
const DOC = /(?:^|\/)(?:readme|changelog|contributing|code_of_conduct|security|support)(?:\.[\w-]+)?\.(?:md|rst)$|(?:^|\/)docs?\/.*\.(?:md|rst|adoc|png|jpe?g|gif|webp)$/i;
const TEST = /(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)(?:test_[^/]+|[^/]+_test|conftest)\.\w+$|_spec\.(?:rb|lua|exs|[cm]?[jt]sx?)$|\.(?:test|spec)\.\w+$/i;
const REGULAR_MODES = new Set(['000000', '100644', '100755']);

export function isAgentInstructionPath(filePath) {
  const norm = filePath.normalize('NFKC').toLowerCase();
  const base = norm.split('/').at(-1);
  return AGENT_INSTRUCTION_BASENAMES.has(base)
    || /(?:^|\/)\.cursor\/rules\//.test(norm)
    || /(?:^|\/)docs\/agents\//.test(norm);
}

/** Every file that differs between two commits or trees. A move counts as both paths, and submodules always show. */
export function changedFiles(root, from, to) {
  const entries = git(root, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--ignore-submodules=none', from, to, '--']).stdout.split('\0');
  const files = [];
  for (let i = 0; i < entries.length - 1; i += 2) {
    const [oldMode, newMode] = entries[i].slice(1).split(' ');
    files.push({ path: entries[i + 1], oldMode, newMode });
  }
  return files;
}

function kindOf({ path: raw, oldMode, newMode }) {
  const path = raw.normalize('NFKC');
  // Symlinks and submodules can bring in anything.
  if (!REGULAR_MODES.has(oldMode) || !REGULAR_MODES.has(newMode) || HIDDEN_FOLDER.test(path) || isAgentInstructionPath(path)) return 'code';
  if (TEST.test(path)) return 'tests';
  return DOC.test(path) && !FOR_AGENTS.test(path) ? 'docs' : 'code';
}

/** 'docs', 'tests' or 'docs and tests' when the change has nothing else in it; otherwise 'code'. */
export function changeKind(files) {
  const kinds = new Set(files.map(kindOf));
  if (!kinds.size || kinds.has('code')) return 'code';
  return kinds.size === 2 ? 'docs and tests' : [...kinds][0];
}
