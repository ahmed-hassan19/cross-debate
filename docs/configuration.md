# Reviewer configuration

Use `npx --yes cross-debate` to change reviewers. Settings live in one global file:
`~/.config/cross-debate/config.json` (or `$XDG_CONFIG_HOME/cross-debate/config.json`).

Cross Debate supports four built-in read-only reviewer CLIs: `claude`, `codex`, `opencode`, and `agy` (Antigravity).
Your seat is your host coding agent, or `other` for an [agent without its own setup](setup.md#agents-without-their-own-setup).

The installer configures two top-level roles: `lead` (`review-main` and `plan-debate`) and `challenger`
(`review-debate` and `plan-main`). When you pick reviewers manually, the wizard asks for plan reviewers first,
then lets you reuse them for code reviews or set separate code lanes under `lanes`.

| Lane | Default role | Purpose |
|---|---|---|
| `plan-main` | Challenger | Primary plan reviewer |
| `plan-main-<seat>` | Challenger | Overrides the primary plan reviewer for one host |
| `plan-debate` | Lead reviewer | Secondary plan reviewer |
| `plan-debate-<seat>` | Lead reviewer | Overrides the secondary plan reviewer for one host |
| `plan-judge` | Optional advisor | Explicit plan-dispute escalation; shared across hosts |
| `review-main` | Lead reviewer | Main code/PR reviewer (and stage 3 unless `review-final` is set) |
| `review-debate` | Challenger | Challenges code/PR findings and can add findings |
| `review-final` | Optional adjudicator | Optional stage 3 code/PR adjudicator lane |

Give the Lead reviewer your strongest deep-thinking model with high effort, since it carries the heaviest review load.
Give the Challenger a capable model from a different family; a lighter model saves quota, though very small models
tend to agree without pushing back.

Omitting `model` uses the CLI default in Claude Code, Codex, and Antigravity. OpenCode requires an explicit `provider/model`.
`effort` is the reasoning dial for Claude, Codex, and Antigravity; `variant` is OpenCode's provider-specific dial.
Omit either to use the CLI default. `agy models` lists each model once per effort: set `gemini-4-carbon-high` on its own,
or `gemini-4-carbon` with `"effort": "high"`. A model name and an `effort` that disagree are rejected. In the installer, `default` and `none` omit the field rather than saving literal strings.
Schema validation checks field syntax and types, not whether your signed-in provider accepts a model name.

## Examples

These are complete `cross-debate.config.v1` documents:

- [Two CLI reviewers](../examples/two-cli.json), Claude Code and Codex with their default models.
- [One CLI](../examples/single-cli.json), two separate passes using Codex. Identical choices reduce model diversity.
- [OpenCode model template](../examples/opencode-template.json), replace `provider/model-id` and `variant-name`
  with values from your OpenCode configuration before use.
- [Seat override](../examples/seat-override.json), overrides only Claude Code's primary plan reviewer.

After editing `~/.config/cross-debate/config.json`, validate it with:

```sh
npx --yes cross-debate setup doctor
```

## Precedence

Configuration is global-only. Project-local `.delegate/config.json` and `.cross-debate/config.json` files are ignored.

Inside `config.json`, explicit entries under `lanes` override the lanes expanded from `lead` and `challenger`.
For each plan pass, `<lane>-<seat>` wins by presence over its shared lane (`plan-main` or `plan-debate`);
a broken seat override fails preflight instead of falling back to the shared lane.

| Setting or path | Purpose |
|---|---|
| `~/.config/cross-debate/config.json` | Global reviewer config (`cross-debate.config.v1`), fallbacks, plugins, and options |
| `DEBATE_HOME` | Plan/code state, locks, and receipts (default `~/.local/share/debate`) |
| `DEBATE=off` | Disable hooks for one session |
| `debate.mjs scope git-gate disable\|enable --cwd <repo>` | Keep automatic reviews while lifting or restoring the commit/push gate for one repository (`debate.gitGate`) |
| `config.json` `opencodeKeepPlugins` | Absolute paths to `.js`/`.ts` plugins kept when OpenCode 2.x reviewers run isolated ([details](../skills/cross-debate/references/operations.md#opencode-isolation)) |
| `config.json` `options.reviewContextIndex` (`DEBATE_REVIEW_CONTEXT_INDEX`) | Precompute `.debate-review/context-index.txt` (touched symbols, bounded direct callers, and matching tests) for code reviews (`true` by default; set `false` or `DEBATE_REVIEW_CONTEXT_INDEX=0` to disable) |
| `config.json` `options.planSessionReuse` (`DEBATE_PLAN_SESSION_REUSE`) | Reuse each plan reviewer's prior CLI session across rounds (`true` by default; set `false` or `DEBATE_PLAN_SESSION_REUSE=0` to start fresh every round) |
| `config.json` `options.incrementalCodeReview` (`DEBATE_INCREMENTAL_CODE_REVIEW`) | Review small non-contract Round 2+ code amendments incrementally with `.debate-review/round-delta.patch` (`true` by default; set `false` or `DEBATE_INCREMENTAL_CODE_REVIEW=0` to disable) |
| `config.json` `options.webLookup` (`DEBATE_WEB_LOOKUP`) | Let reviewers check outside facts online ([what each may do](../skills/cross-debate/references/operations.md#web-lookup); `true` by default; set `false` or `DEBATE_WEB_LOOKUP=0` to disable) |
| `DEBATE_INLINE_OPENCODE` | Inline `.debate-review/` inputs into OpenCode code-review prompts (`false` by default to avoid re-billing uncached turns; set `1` or `true` to enable) |
| `~/.cache/debate-review/` | Standalone PR and local review artifacts |

`npx --yes cross-debate stats --since 30d` shows local review statistics. Its `gates` section counts how often
automatic gates denied or blocked an action, grouped by plan or code, hook event, and hook note.

## Optional lanes (`plan-judge` and `review-final`)

Add `plan-judge` under `lanes` to enable explicit plan-dispute escalation:

```json
"plan-judge": { "cli": "opencode", "model": "provider/model-id", "variant": "high" }
```

`plan-judge` has no seat overrides. When absent or when its CLI is missing, `setup doctor` prints an optional warning
and does not block installation or normal reviews. Malformed entries still fail config loading.
Judge usage is counted once under stage `judge` with its own attempt and failure counters. Served model stays
`null` without explicit runtime evidence.

Add `review-final` under `lanes` to use a separate adjudicator for stage 3 of code/PR reviews. When omitted, stage 3
reuses the stage 1 `review-main` reviewer (or whichever fallback won stage 1).

Claude's native permission allowlist matches literal paths; `setup hooks --agent claude` prints entries for both
the invoked catalog path and its resolved path. Workflow details live in [operations](../skills/cross-debate/references/operations.md).
