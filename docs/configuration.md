# Reviewer configuration

Use `npx --yes cross-agent-review settings` to change reviewers. Settings live in one global file:
`~/.config/cross-agent-review/config.json` (or `$XDG_CONFIG_HOME/cross-agent-review/config.json`).

Cross-Agent Review supports four built-in read-only reviewer CLIs: `claude`, `codex`, `opencode`, and `agy` (Antigravity).
Your seat is your host coding agent, or `other` for an [agent without its own setup](setup.md#agents-without-their-own-setup).
Your agent can also [start reviewers itself](#native-reviewers).

## One reviewer, two, or two and a judge

The first installation asks how many reviewers should check your work. You can change it later in the
[settings screen](setup.md#change-settings-or-turn-reviews-off-for-a-project), or with `mode` in `config.json`:

| `mode` | Plans | Local commits | GitHub pull requests |
|---|---|---|---|
| `single` | the Lead | the Lead; your agent rules on every finding | the Lead; your agent confirms findings before they are posted |
| `pair` (recommended) | both reviewers | both; your agent settles what they disagree on | both; the Lead makes the final call |
| `judge` | both; your agent can ask the judge about a dispute | both; the judge settles what they disagree on | both; the judge makes the final call |

One reviewer uses the least quota, but nothing challenges its findings except your agent. It is the same reviewer whichever
agent wrote the code, so choose a CLI you don't code with. Setup suggests one, and warns you when an agent would review its
own work.

The judge should be a third model. If it is the same model as the Lead or the Challenger, it rules on its own findings.
On local commits it runs only when there is something to settle: the Challenger rejected a finding or added one, or the two
disagree on whether an earlier blocking problem is fixed. On pull requests it runs whenever there are findings.

```json
{
  "version": "cross-agent-review.config.v1",
  "lead": { "cli": "claude" },
  "challenger": { "cli": "codex" },
  "judge": { "cli": "opencode", "model": "provider/model-id" }
}
```

You can leave `mode` out. A file that names a judge then means `judge`, and any other file means `pair`. Reviewers that the
mode doesn't use stay in the file, so switching back restores them. Versions before 1.0 reject a file with `mode` or `judge`.

## Roles and lanes

`lead` fills the lanes `review-main` and `plan-debate`, `challenger` fills `review-debate` and `plan-main`, and `judge` fills
`review-final` and `plan-judge`. To use other reviewers for plans, for code or for one host, set them under `lanes` in the
file; the settings screen names them and leaves them as they are.

| Lane | Default role | Purpose |
|---|---|---|
| `plan-main` | Challenger | Primary plan reviewer |
| `plan-main-<seat>` | Challenger | Overrides the primary plan reviewer for one host |
| `plan-debate` | Lead reviewer | Secondary plan reviewer |
| `plan-debate-<seat>` | Lead reviewer | Overrides the secondary plan reviewer for one host |
| `plan-judge` | Judge | Advises on a plan dispute when your agent asks; shared across hosts |
| `review-main` | Lead reviewer | Main code/PR reviewer, which also makes the final call on PRs without a judge |
| `review-debate` | Challenger | Challenges code/PR findings and can add findings |
| `review-final` | Judge | Rules on what the two code/PR reviewers disagree on |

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

Inside `config.json`, explicit entries under `lanes` override the lanes expanded from `lead`, `challenger` and `judge`.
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
| `DEBATE_INLINE_OPENCODE` | Inline `.debate-review/` inputs into OpenCode code-review prompts (`false` by default to avoid re-billing uncached turns; set `1` or `true` to enable) |
| `~/.cache/debate-review/` | Standalone PR and local review artifacts |

`npx --yes cross-agent-review stats --since 30d` shows local review statistics. Its `gates` section counts how often
automatic gates denied or blocked an action, grouped by plan or code, hook event, and hook note.

## Backups for usage limits

Give a reviewer a backup model, and cross-agent-review tries your backups in order when the provider reports a rate limit.
A timeout or a bad response doesn't switch models. Each new round starts with your first choice again.

The [settings screen](setup.md#change-settings-or-turn-reviews-off-for-a-project) sets one backup. For more control, edit
`config.json`: `fallbackByCli` backs up every reviewer of a CLI, `fallbackLanes` a single lane, and `fallbacks` can sit
directly on `lead`, `challenger`, `judge` or an entry under `lanes`. When the judge reaches its limit, backups that are the
same model as one of the two reviewers are skipped, so that no backup judges findings it wrote itself. Reviews of GitHub pull
requests replace a judge that your agent starts with one of its backups in the same way. If all of them are the same model as
a reviewer, the first one judges anyway, and the review warns you.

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

## Judge for plan disputes only

In judge mode the judge also advises on plan disputes. To use another model for those, or to have a plan judge without one
for code, add `plan-judge` under `lanes`:

```json
"plan-judge": { "cli": "opencode", "model": "provider/model-id", "variant": "high" }
```

`plan-judge` has no seat overrides. When it is absent or its CLI is missing, `setup doctor` prints a warning and normal
reviews still run. Malformed entries fail config loading.
Judge usage is counted once under stage `judge` with its own attempt and failure counters. Served model stays
`null` without explicit runtime evidence.

Claude's native permission allowlist matches literal paths; `setup hooks --agent claude` prints entries for both
the invoked catalog path and its resolved path. Workflow details live in [operations](../skills/cross-agent-review/references/operations.md).
