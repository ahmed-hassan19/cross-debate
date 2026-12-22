<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img src="docs/assets/banner-light.svg" alt="Cross Debate" width="960">
</picture>

## Both reviewers agreed. Would you ship the fix?

Across **61 code reviews**, the coding agent checked and dismissed **199 findings** that both reviewers backed.

Cross Debate gives your agent two reviewers for plans, local commits and GitHub PRs.
For plans and local commits, your agent checks each claim against the project before acting on it.

![Example plan review. Two reviewers independently question a checkout retry. Your agent checks the code, revises the plan and can send it back for another round.](docs/assets/plan-review.svg)

[Try it](#install) · [Review a commit](#check-the-commit) · [Set up fallbacks](#when-a-reviewer-hits-a-usage-limit) · [Opt out](#choose-which-projects-get-reviews)

| Before coding | Before pushing |
| --- | --- |
| **6 → 8 out of 10**<br>Median first and last scores across 97 multi-round plan reviews | **80%** (289 of 360)<br>Accepted blocking findings marked fixed |
| **18% → 76%**<br>Share of those plans scoring 8 or higher | **56%** (199 of 355)<br>Code reviews with at least one accepted finding |
| **98%** (136 of 139)<br>Plan reviews with at least one accepted finding | **1 in 5** (73 of 355)<br>Code reviews that recorded at least one blocker fix |

[One maintainer’s field report · December 13, 2026](docs/field-report.md) · [Data](docs/field-report.json)

The run counts cover reviews with verdicts. Findings can repeat across rounds. Reviewers saw earlier feedback when scoring revised plans.

## Install

On macOS or Linux, install Node.js 22+ and Git. Sign in to at least one reviewer CLI on your PATH
(`claude`, `codex`, `opencode` or Antigravity's `agy`).

```sh
npx --yes cross-debate
```

Pick your coding agent, choose a **Lead** and a **Challenger**, then select **Apply these changes**.
One CLI works. Try different model families if you have them. Restart your agent.

> [!IMPORTANT]
> The installer adds global hooks. Automatic reviews use your provider quota and default to all Git projects.
> [Turn off automatic reviews for a project](#choose-which-projects-get-reviews) at any time.

### Your first review

In Claude Code, Codex, OpenCode 2.2.1+ or Antigravity's `agy` (experimental), enter plan mode in a Git repo and try this prompt.

```text
Plan a fix for duplicate orders when a customer retries checkout after a timeout.
Include a regression test.
```

Both reviewers read the same plan in parallel. Your agent checks each finding against the project.
If the right fix depends on a product decision, your agent can ask you before revising the plan.

**When does the debate stop?** The lower of the two scores counts.

- **8/10 or higher, no blocking findings.** Your agent can finish early if the only edits address non-blocking reviewer feedback or clarify resolved assumptions.
- **Other changes**, including fixes for issues both reviewers missed, go back for review. The limit is **three rounds** in total.
- **No edits or round three reached.** Review stops even if the score is below 8. Check the final report for unresolved concerns.

In Cursor (experimental), an older OpenCode or any other agent that reads `~/.agents/skills`, ask explicitly with
`Use cross-debate to review this plan.`

### Check the commit

Claude Code, Codex, OpenCode 2.2.1+ and `agy` also review local commits before finishing implementation.
To start that workflow manually, ask your agent directly.

```text
Use cross-debate to review these changes as a local candidate commit.
Verify each finding, fix confirmed blockers and keep the commit local.
```

The Challenger checks the Lead’s findings and looks for missed problems. The Lead settles disagreements.
Your agent verifies every claim, including ones a reviewer withdrew. It fixes confirmed blockers
and can send the amended commit back for review, up to three rounds. The 8/10 threshold applies only to plans.

Check the final review status. If review fails, the commit stays open for review until you retry successfully or explicitly waive review.
Your agent needs your approval for the exact commit and destination before pushing.

### Just want the findings?

Print a review of your working tree, or preview a GitHub review with authenticated `gh`.

```sh
npx --yes cross-debate review --local --base HEAD
```

```sh
npx --yes cross-debate review https://github.com/OWNER/REPO/pull/123 --dry-run
```

Both commands use models. Your agent hasn’t verified these findings. Remove `--dry-run` to post
one comment review on GitHub.

### Watch the reviewers work

In T3 Code and Orca, your agent can start the reviewers as normal threads or workers that you can open and follow. The
installer asks about it when it finds one of these apps. If your agent can start subagents on the models you want, you can also
configure reviewers that need no CLI at all.

These reviewers use your own settings and permissions, so they are less isolated than background ones.
[Set up native reviewers](docs/configuration.md#native-reviewers)

## When a reviewer hits a usage limit

Give the reviewer a backup model. Cross Debate tries your backups in order when the provider
reports a rate limit. A timeout or a bad response won’t switch models. Each new round starts
with your first choice again.

**Configure backups in `~/.config/cross-debate/config.json`** (or under `$XDG_CONFIG_HOME/cross-debate/config.json`).
Add `fallbackByCli` for a CLI-wide backup, `fallbackLanes` for a specific lane, or inline `fallbacks` on `lead`,
`challenger`, or any entry under `lanes`.

```json
{
  "version": "cross-debate.config.v1",
  "lead": { "cli": "codex" },
  "challenger": { "cli": "claude" },
  "fallbackByCli": {
    "codex": [{ "cli": "opencode", "model": "provider/model-id" }]
  }
}
```

This backs up Codex reviewers across plans, commits, and PRs. Lane rules in `fallbackLanes` or inline `fallbacks`
take priority over `fallbackByCli`. Run `npx --yes cross-debate setup doctor` to validate your config.

[Fallback settings and recovery](skills/cross-agent-review/references/operations.md)

## Choose which projects get reviews

Finish or explicitly waive any active candidate first. Run this from a Git project to turn off automatic reviews for the repo and its linked worktrees.
You can still request a review in chat.

```sh
npx --yes cross-debate scope disable
```

Use `npx --yes cross-debate scope status` to check or `npx --yes cross-debate scope enable` to turn them back on.

To keep reviews but lift the commit and push restrictions for ordinary Git commands, run
`npx --yes cross-debate scope git-gate disable`. Your agent still needs your approval to push.
The hook can still block unsupported push commands. Restore the gate with `scope git-gate enable`.

<details>
<summary>Check your installation</summary>

Run from your project. Replace `codex` with `claude`, `opencode`, `cursor` or `agy` as needed.

```sh
npx --yes cross-debate setup doctor --agent codex
```

Check the reviewer choices, project scope and hooks. Verify CLI sign-in separately.

</details>

---

[Setup and removal](docs/setup.md) · [Configure reviewers](docs/configuration.md) · [Hook limits and recovery](skills/cross-agent-review/references/operations.md) · [Contribute](https://github.com/ahmed-hassan19/cross-agent-review/blob/main/CONTRIBUTING.md) · [MIT](LICENSE)

<details>
<summary>Credits and licenses</summary>

- **Ahmed Nagdy** ([@amElnagdy](https://github.com/amElnagdy)) for
  [delegate-skills](https://github.com/amElnagdy/delegate-skills) (whose read-only runner design and lane model this skill adapts) and
  [review-skills](https://github.com/amElnagdy/review-skills) (the debate-review backend this skill adapts).
- **Matt Pocock** ([@mattpocock](https://github.com/mattpocock)) for
  [grill-me](https://github.com/mattpocock/skills), which inspired the plan review's decision interview.
- **Dietrich Gebert** ([@DietrichGebert](https://github.com/DietrichGebert)) for
  [ponytail](https://github.com/DietrichGebert/ponytail), which inspired the pre-review complexity self-check.
- **Vercel Labs** for the [skills CLI](https://github.com/vercel-labs/skills), which informed the installer flow.

Adapted code, with upstream commit references and license texts, is listed in
[third-party notices](skills/cross-agent-review/THIRD_PARTY_NOTICES.md).

</details>
