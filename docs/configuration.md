# Reviewer configuration

Use `npx --yes cross-agent-review settings` to change reviewers. Settings live in one global file:
`~/.config/cross-agent-review/config.json` (or `$XDG_CONFIG_HOME/cross-agent-review/config.json`).

Cross-Agent Review supports four built-in read-only reviewer CLIs: `claude`, `codex`, `opencode`, and `agy` (Antigravity).
Your seat is your host coding agent, or `other` for an [agent without its own setup](setup.md#agents-without-their-own-setup).
Your agent can also [start reviewers itself](#native-reviewers).

The installer configures two top-level roles: `lead` (`review-main` and `plan-debate`) and `challenger`
(`review-debate` and `plan-main`). The settings screen changes these two. To use other reviewers for plans, for code or for
one host, set them under `lanes` in the file; the screen names them and leaves them as they are.

| Lane | Default role | Purpose |
|---|---|---|
| `plan-main` | Challenger | Primary plan reviewer |
| `plan-main-<seat>` | Challenger | Overrides the primary plan reviewer for one host |
| `plan-debate` | Lead reviewer | Secondary plan reviewer |
| `plan-debate-<seat>` | Lead reviewer | Overrides the secondary plan reviewer for one host |
| `plan-judge` | Optional advisor | Explicit plan-dispute escalation; shared across hosts |
| `review-main` | Lead reviewer | Main code/PR reviewer (and the judge unless `review-final` is set) |
| `review-debate` | Challenger | Challenges code/PR findings and can add findings |
| `review-final` | Optional judge | Judges what the two code/PR reviewers disagree on |

Give the Lead reviewer your strongest deep-thinking model with high effort, since it carries the heaviest review load.
Give the Challenger a capable model from a different family; a lighter model saves quota, though very small models
tend to agree without pushing back.

Omitting `model` uses the CLI default in Claude Code, Codex, and Antigravity. OpenCode requires an explicit `provider/model`.
`effort` is the reasoning dial for Claude, Codex, and Antigravity; `variant` is OpenCode's provider-specific dial.
Omit either to use the CLI default. `agy models` lists each model once per effort: set `gemini-4-carbon-high` on its own,
or `gemini-4-carbon` with `"effort": "high"`. A model name and an `effort` that disagree are rejected. In the installer, `default` and `none` omit the field rather than saving literal strings.
Schema validation checks field syntax and types, not whether your signed-in provider accepts a model name.

## Examples

These are complete `cross-agent-review.config.v1` documents:

- [Two CLI reviewers](../examples/two-cli.json), Claude Code and Codex with their default models.
- [One CLI](../examples/single-cli.json), two separate passes using Codex. Identical choices reduce model diversity.
- [OpenCode model template](../examples/opencode-template.json), replace `provider/model-id` and `variant-name`
  with values from your OpenCode configuration before use.
- [Seat override](../examples/seat-override.json), overrides only Claude Code's primary plan reviewer.

After editing `~/.config/cross-agent-review/config.json`, validate it with:

```sh
npx --yes cross-agent-review setup doctor
```

## Precedence

Configuration is global-only. Project-local `.delegate/config.json` and `.cross-agent-review/config.json` files are ignored.

Inside `config.json`, explicit entries under `lanes` override the lanes expanded from `lead` and `challenger`.
For each plan pass, `<lane>-<seat>` wins by presence over its shared lane (`plan-main` or `plan-debate`);
a broken seat override fails preflight instead of falling back to the shared lane.

| Setting or path | Purpose |
|---|---|
| `~/.config/cross-agent-review/config.json` | Global reviewer config (`cross-agent-review.config.v1`), fallbacks, plugins, and options |
| `DEBATE_HOME` | Plan/code state, locks, and receipts (default `~/.local/share/debate`) |
| `DEBATE=off` | Disable hooks for one session |
| `debate.mjs scope git-gate disable\|enable --cwd <repo>` | Keep automatic reviews while lifting or restoring the commit/push gate for one repository (`debate.gitGate`) |
| `config.json` `opencodeKeepPlugins` | Absolute paths to `.js`/`.ts` plugins kept when OpenCode 2.x reviewers run isolated ([details](../skills/cross-agent-review/references/operations.md#opencode-isolation)) |
| `config.json` `options.reviewContextIndex` (`DEBATE_REVIEW_CONTEXT_INDEX`) | Precompute `.debate-review/context-index.txt` (touched symbols, bounded direct callers, and matching tests) for code reviews (`true` by default; set `false` or `DEBATE_REVIEW_CONTEXT_INDEX=0` to disable) |
| `config.json` `options.planSessionReuse` (`DEBATE_PLAN_SESSION_REUSE`) | Reuse each plan reviewer's prior CLI session across rounds, including a fallback reviewer's (`true` by default; set `false` or `DEBATE_PLAN_SESSION_REUSE=0` to start fresh every round) |
| `config.json` `options.incrementalCodeReview` (`DEBATE_INCREMENTAL_CODE_REVIEW`) | Review small non-contract Round 2+ code amendments incrementally with `.debate-review/round-delta.patch` (`false` by default; set `true` or `DEBATE_INCREMENTAL_CODE_REVIEW=1` to enable) |
| `config.json` `options.webLookup` (`DEBATE_WEB_LOOKUP`) | Let reviewers check outside facts online ([what each may do](../skills/cross-agent-review/references/operations.md#web-lookup); `true` by default; set `false` or `DEBATE_WEB_LOOKUP=0` to disable) |
| `config.json` `options.nativeReviewers` | Inside T3 Code and Orca, let your agent start the reviewers itself ([native reviewers](#native-reviewers); `false` by default) |
| `config.json` `options.codeReviewJudge` | Let a third review settle what the two reviewers of a local code review disagree on ([judge](#judge-for-code-disputes); `false` by default, `true` when `review-final` is set) |
| `DEBATE_INLINE_OPENCODE` | Inline `.debate-review/` inputs into OpenCode code-review prompts (`false` by default to avoid re-billing uncached turns; set `1` or `true` to enable) |
| `~/.cache/debate-review/` | Standalone PR and local review artifacts |

`npx --yes cross-agent-review stats --since 30d` shows local review statistics. Its `gates` section counts how often
automatic gates denied or blocked an action, grouped by plan or code, hook event, and hook note.

## Backups for usage limits

Give a reviewer a backup model, and cross-agent-review tries your backups in order when the provider reports a rate limit.
A timeout or a bad response doesn't switch models. Each new round starts with your first choice again.

The [settings screen](setup.md#change-settings-or-turn-reviews-off-for-a-project) sets one backup. For more control, edit
`config.json`: `fallbackByCli` backs up every reviewer of a CLI, `fallbackLanes` a single lane, and `fallbacks` can sit
directly on `lead`, `challenger` or an entry under `lanes`.

```json
{
  "version": "cross-agent-review.config.v1",
  "lead": { "cli": "codex" },
  "challenger": { "cli": "claude" },
  "fallbackByCli": {
    "codex": [{ "cli": "opencode", "model": "provider/model-id" }]
  }
}
```

This backs up Codex reviewers for plans, commits and pull requests. `fallbackLanes` and inline `fallbacks` take priority
over `fallbackByCli`. See [recovery](../skills/cross-agent-review/references/operations.md#reviewer-failure-and-recovery)
for what happens when every backup fails.

## Native reviewers

Normally cross-agent-review runs reviewer CLIs in the background. In native mode your agent starts them instead, as threads in
T3 Code, workers in Orca or its own subagents, so you can watch them work. Cross-Agent Review still writes the briefs, scans
for secrets, validates the answers and issues the receipt.

There are two ways to turn it on:

- `"options": { "nativeReviewers": true }` uses it for plan and local code reviews inside T3 Code and Orca. It is a row in
  the [settings screen](setup.md#change-settings-or-turn-reviews-off-for-a-project) when one of them is installed. In other apps you can then ask your agent for a native review.
- A native lane always uses it, so that reviewer needs no CLI. `provider` and `model` are both required:

```json
"lead": { "cli": "native", "provider": "cursor", "model": "model-id" }
```

Native reviewers are less strict than background ones:

- They load your own settings and instructions, and have the permissions your app gives them. In Orca that can be full access.
  Cross-Agent Review checks afterwards whether your checkout has changed files, a new commit or another branch, and discards the
  review if so, but can't prevent it. Your own edits and commits during the review count too.
- Your agent passes the answer on, so nothing proves which model wrote it. The receipt and the push request say so.
- GitHub PR reviews never use them. Give a native lane a fallback such as `"fallbacks": [{ "cli": "codex" }]` if you
  review PRs; `setup doctor` warns when one is missing.

If your agent can't start a reviewer, the review runs in the background when that CLI is installed.
Versions before 1.0 reject a config file that contains these settings.

## Judge for plan disputes

Add `plan-judge` under `lanes` to enable explicit plan-dispute escalation:

```json
"plan-judge": { "cli": "opencode", "model": "provider/model-id", "variant": "high" }
```

`plan-judge` has no seat overrides. When absent or when its CLI is missing, `setup doctor` prints an optional warning
and does not block installation or normal reviews. Malformed entries still fail config loading.
Judge usage is counted once under stage `judge` with its own attempt and failure counters. Served model stays
`null` without explicit runtime evidence.

## Judge for code disputes

Your agent rules on every finding of a local code review, including the ones the two reviewers disagree on. You can have
a third review settle those first. It is off by default, because it takes more time and tokens. Turn it on with **Judge
code disputes** in the [settings screen](setup.md#change-settings-or-turn-reviews-off-for-a-project), or in `config.json`:

```json
"options": { "codeReviewJudge": true }
```

The judge runs only when the second reviewer rejects a finding or adds one, or when the two disagree on whether an earlier
blocking problem is fixed. The `review-main` reviewer does it, or the backup that stood in for it. To use another one, add
`review-final` under `lanes`, which also turns the judge on:

```json
"review-final": { "cli": "claude", "model": "opus", "effort": "high" }
```

Reviews of GitHub pull requests and `review --local` always end with this third review when there is something to settle,
because no agent rules on their findings. Versions before 1.0 reject a config file that contains `codeReviewJudge`.

Claude's native permission allowlist matches literal paths; `setup hooks --agent claude` prints entries for both
the invoked catalog path and its resolved path. Workflow details live in [operations](../skills/cross-agent-review/references/operations.md).
