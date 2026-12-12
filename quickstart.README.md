<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/mark-dark.svg">
    <img src="docs/assets/mark-light.svg" width="72" alt="">
  </picture>
  <h1>Cross Debate</h1>
  <p><strong>Give your coding agent a second opinion before it writes the first line.</strong></p>
  <p><a href="#install">Install</a> · <a href="#in-your-agent">Agent prompts</a> · <a href="#in-your-terminal">Terminal commands</a> · <a href="docs/setup.md">Troubleshooting</a></p>
</div>

> **What happens if the import fails halfway through?**
>
> You asked for a CSV importer. One reviewer wants a rollback. Another points out that the user
> might want to keep the valid rows. Your agent checks how imports work today and asks you
> which behavior to test.

That’s an example of a plan review. In [52 real multi-round reviews](docs/field-report.md),
the median plan score rose from **6/10 to 8/10**. One maintainer recorded those runs.
Reviewers saw earlier feedback when scoring revisions.

## Install

You’ll need macOS or Linux, Node.js 22+, Git and a signed-in reviewer CLI
(`claude`, `codex` or `opencode`) on your PATH.

```sh
npx --yes cross-debate
```

1. Choose where you code. The installer adds hooks globally.
2. Pick two reviewers. You can use one CLI for both. Select **Apply these changes** and restart your agent.
3. Check the setup from a Git project. Substitute your host’s name below.

```sh
npx --yes cross-debate setup doctor --agent codex
```

| Host | What starts a review? | Doctor flag |
| --- | --- | --- |
| Claude Code | Leaving plan mode or finishing implementation | `--agent claude` |
| Codex | A final `<proposed_plan>` block in plan mode or finishing implementation | `--agent codex` |
| Cursor · experimental | Ask in chat | `--agent cursor` |
| OpenCode · experimental | Ask in chat | `--agent opencode` |

> [!NOTE]
> Automatic reviews use your provider quota across Git projects by default.
> Run `npx --yes cross-debate scope disable` in a repository to opt it and its linked worktrees out.

## In your agent

**Before coding** · Paste this in chat.

```text
Use cross-debate to review my CSV import plan. What happens if row 500
is invalid? Check our existing imports before recommending a policy.
```

Both reviewers read the plan in parallel. Your agent checks the evidence and revises the plan
with you, up to three rounds.

**Before pushing** · With changes ready in a Git repo, ask for a local review.

```text
Use cross-debate’s code candidate workflow for this diff. Check every
finding and fix confirmed blockers. Show me the review status before pushing.
```

The Lead reviews the commit. The Challenger questions the findings and looks for omissions.
Your agent checks even the findings both reviewers agree on. If review fails, retry or explicitly waive review to close the candidate. Pushing needs your approval for the exact commit and destination.

## In your terminal

**Review uncommitted changes**

```sh
npx --yes cross-debate review --local --base HEAD
```

**Preview a GitHub PR review** · Sign in with `gh` and substitute the PR URL.

```sh
npx --yes cross-debate review https://github.com/OWNER/REPO/pull/123 --dry-run
```

Both commands print findings for you to verify. Even a dry run consumes model usage.
Omit `--dry-run` to post a single comment review without approving or requesting changes.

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
