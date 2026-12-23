<img src="docs/assets/hero.svg" width="960" alt="Cross-Agent Review. Get your ducks in a row before you ship. Claude Code, Codex and OpenCode check each other’s plans and code.">

<p align="center">Works with <b>Claude Code</b>, <b>Codex</b> and <b>OpenCode</b> in the terminal, and with Claude Code in <a href="docs/setup.md#apps-t3-code-orca-and-others">T3 Code</a>. Cursor, Antigravity and Orca are experimental.</p>

```sh
npx cross-agent-review
```

Cross-Agent Review automatically has other coding agents, like Codex or OpenCode, check your agent’s plans before
coding and its commits before shipping PRs. Your agent then checks what they say and fixes the real problems.

## One review, claim by claim

<img src="docs/assets/review.svg" width="960" alt="An example plan: retry checkout after a timeout. A retry can charge twice: orders.py:142 makes a new key, so it’s fixed. The cache write can race: cache.py:88 holds the lock, so it’s dropped. Both reviewers agree: still has to be checked.">

1. Your agent finishes a plan or commits a change.
2. Other agents look for problems and challenge each other’s findings on code.
3. Your agent checks every claim against your project and fixes the real ones.
4. If something changed, it goes back for another round, up to three.

A code review takes about 8 minutes and a plan about 15 (medians). Nothing is pushed until you approve it.

## What the reviewers add

<img src="docs/assets/results.svg" width="960" alt="589 blocking problems caught before they shipped: 263 in plans, before any code was written, from 152 plan reviews, and 326 in code, fixed before the push, from 438 code reviews. The typical plan score rose from 6 to 8 or more out of 10. More than 750 points were corrected in the first drafts of 152 plans. Over half of plans had a blocking problem the reviewers caught.">

One of them was in this project: a new log could save a password from a blocked `git push`. The reviewers caught it, and
it was fixed before the push, [with a test](https://github.com/ahmed-hassan19/cross-agent-review/pull/59).

<sub>From one maintainer’s 152 plan reviews and 438 code reviews, September 10 to December 21, 2026. The coding agent
confirmed each problem. A problem both reviewers raised counts once; one that came back in a later round counts again.
The reviewers score the plans; of the 108 plans that took more than one round, the median started at 6 and 82 finished
at 8 or more. [Field report](docs/field-report.md) · [Data](docs/field-report.json)</sub>

## Install

You need Node.js 22+, Git and at least one signed-in reviewer CLI: `claude`, `codex`, `opencode` or `agy`.

```sh
npx cross-agent-review
```

The installer finds your agents, suggests two reviewers and asks once before changing anything. Restart your agent when
it’s done.

> [!IMPORTANT]
> Reviews run automatically in every Git project and use your model plans’ quota. Run `npx cross-agent-review off` in a
> project to stop them there.

## Choose your reviewers

```sh
npx cross-agent-review settings
```

<img src="docs/assets/settings.svg" width="720" alt="The settings screen in the terminal. Lead: Claude Code. Challenger: Codex. Each has a model and effort. Below: backup at usage limit, check facts online, and reviews on or off for this project.">

One CLI is enough to start. Reviewers from different model families catch more.

## Try it

In plan mode, inside a Git repo:

```text
Plan a fix for duplicate orders when a customer retries checkout after a timeout.
Include a regression test.
```

## Commands

| Command | What it does |
|---|---|
| `npx cross-agent-review settings` | Change reviewers, models and backups |
| `npx cross-agent-review off` or `on` | Stop or restart automatic reviews in this project |
| `npx cross-agent-review check` | Check the installation |
| `npx cross-agent-review review <PR URL> --dry-run` | Review a GitHub PR without posting anything |

---

[Setup and removal](docs/setup.md) · [Choosing reviewers](docs/configuration.md) · [Hooks and recovery](skills/cross-agent-review/references/operations.md) · [Contribute](https://github.com/ahmed-hassan19/cross-agent-review/blob/main/CONTRIBUTING.md) · [MIT](LICENSE)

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
