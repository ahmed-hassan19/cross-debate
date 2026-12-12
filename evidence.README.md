<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img src="docs/assets/banner-light.svg" alt="Cross Debate" width="960">
</picture>

## Both reviewers agreed. Would you ship the fix?

**17 times across 10 code reviews**, the coding agent checked a finding both reviewers backed and threw it out.

Cross Debate gives your agent two reviewers for plans, local commits and GitHub PRs.
For plans and local commits, your agent checks each claim against the project before acting on it.

| Before coding | Before pushing |
| --- | --- |
| **6 → 8** out of 10 | **31 of 40** |
| Median first and last ratings across 52 plans reviewed more than once | Accepted blocking code findings marked fixed across 11 runs |

[One maintainer’s field report · October 3, 2026](docs/field-report.md) · [Data](docs/field-report.json)

Findings can repeat. Reviewers saw earlier rounds when scoring revised plans. These numbers describe one workflow.

## Try it on your next change

On macOS or Linux, install Node.js 22+ and Git. Sign in to at least one reviewer CLI on your PATH
(`claude`, `codex` or `opencode`).

```sh
npx --yes cross-debate
```

Pick your coding agent, choose a **Lead** and a **Challenger**, then select **Apply these changes**.
One CLI works. Try different model families if you have them. Restart your agent.

> [!IMPORTANT]
> The installer adds global hooks. Automatic reviews use your provider quota and default to all Git projects.
> To opt out, run `npx --yes cross-debate scope disable` in the repo. This includes linked worktrees.

### Start with a plan

In Claude Code or Codex, enter plan mode in a Git repo and try this prompt.

```text
Plan a fix for duplicate orders when a customer retries checkout after a timeout.
Include a regression test.
```

Two reviewers read the same plan independently. Your agent checks their feedback and can revise
the plan for up to three rounds. In Cursor or OpenCode (experimental), ask explicitly
with `Use cross-debate to review this plan.`

### Check the commit

Claude Code and Codex also review local commits before finishing implementation.
To start that workflow manually, ask your agent directly.

```text
Use cross-debate to review these changes as a local candidate commit.
Verify each finding, fix confirmed blockers and keep the commit local.
```

The Challenger checks the Lead’s findings and looks for missed problems. The Lead settles disagreements.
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

<details>
<summary>Check your installation</summary>

Run from your project. Replace `codex` with `claude`, `cursor` or `opencode` as needed.

```sh
npx --yes cross-debate setup doctor --agent codex
```

Check the reviewer choices, project scope and hooks. Verify CLI sign-in separately.

</details>

---

[Setup and removal](docs/setup.md) · [Configure reviewers](docs/configuration.md) · [Hook limits and recovery](skills/cross-debate/references/operations.md) · [Contribute](https://github.com/ahmed-hassan19/cross-debate/blob/main/CONTRIBUTING.md) · [MIT](LICENSE)

<details>
<summary>Credits and licenses</summary>

- **Ahmed Nagdy** ([@amElnagdy](https://github.com/amElnagdy)) for
  [delegate-skills](https://github.com/amElnagdy/delegate-skills) (the relays and lane configuration bundled here) and
  [review-skills](https://github.com/amElnagdy/review-skills) (the debate-review backend this skill adapts, and
  babysit-pr).
- **Matt Pocock** ([@mattpocock](https://github.com/mattpocock)) for
  [grill-me](https://github.com/mattpocock/skills), which inspired the plan review's decision interview.
- **Dietrich Gebert** ([@DietrichGebert](https://github.com/DietrichGebert)) for
  [ponytail](https://github.com/DietrichGebert/ponytail), the optional check for unnecessary complexity.
- **Vercel Labs** for the [skills CLI](https://github.com/vercel-labs/skills), which informed the installer flow.
- **Bombshell** for [Clack](https://github.com/bombshell-dev/clack), the installer prompts.

Bundled and adapted code, with pinned upstream commits and license texts, is listed in
[third-party notices](skills/cross-debate/THIRD_PARTY_NOTICES.md).

</details>
