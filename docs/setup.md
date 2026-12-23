# Setup and maintenance

Run installation and settings changes yourself in a terminal. Agents must not install hooks, run `--write`,
or edit real host settings on your behalf. Start with [the README](../README.md#install).

## Change settings, or turn reviews off for a project

```sh
npx --yes cross-debate settings
```

One screen shows both reviewers, their models and effort, the backup used when a reviewer hits its usage limit, whether
reviewers may check facts online, and whether the current project is reviewed. Choose with the up and down arrows, change
with left and right, press Enter to type a model name, and save with `s`. Settings the screen does not offer, such as
separate reviewers per agent, stay as they are in `~/.config/cross-agent-review/config.json`; the screen says where they
apply. In a terminal that cannot show it, the same command asks questions instead.

Rerun `npx --yes cross-debate` to update. Use `--version` to see both the installer and installed skill versions.

```sh
npx --yes cross-debate off            # no automatic reviews in this project
npx --yes cross-debate on             # and on again
npx --yes cross-debate scope status   # is it on?
npx --yes cross-debate check          # check the installation
```

Run these inside the project, or add `--cwd "/path/to/project"`. Git projects and separate clones receive automatic
reviews by default; `off` covers a repository and its linked worktrees. Updating activates existing Git projects unless explicitly
opted out. Non-Git directories stay off. `check` looks at the agents this computer
has, or at one with `--agent codex`, without launching any reviewer.
A single configured CLI works, though repeating the same CLI and model reduces diversity.
Restart the host, verify CLI sign-in yourself, and run a small plan or code review to confirm hooks fire.
For Codex, `check` reports whether Codex trusts each cross-agent-review hook and prints the required hook feature and
writable root; it does not parse TOML.

Finish or explicitly waive any active candidate before turning reviews off. For complete removal, follow the
[removal steps](../skills/cross-agent-review/references/operations.md#removal), preserving unrelated settings.

## Upgrade from cross-debate

Cross-Agent Review was called `cross-debate` before 1.0. Run the installer once in your own terminal. It moves your
reviewer settings to `~/.config/cross-agent-review/config.json`, replaces the hooks and removes the old skill folder.
Review history and project opt-outs stay as they are. Wait for running reviews to finish first, including pull request
reviews, which the installer cannot detect. Restart your agents afterwards: sessions left open have no reviews or push
checks until then.

If you run from a clone, pulling the rename breaks the link to the skill folder and stops the hooks. For each agent, link
the new folder and write the hooks again. For Claude Code:

```sh
rm ~/.claude/skills/cross-debate
ln -s ~/src/cross-debate/skills/cross-agent-review ~/.claude/skills/cross-agent-review
node ~/.claude/skills/cross-agent-review/scripts/debate.mjs setup hooks --agent claude --write
```

## Apps: T3 Code, Orca and others

T3 Code and Orca run the Claude Code, Codex and other CLIs you already have, with your own settings. Install cross-agent-review
once with the normal installer and its hooks work in both. If you add T3 Code later, rerun the installer so that its pull
request tool is covered as well. `setup doctor` lists the apps it finds and any gaps.

| | T3 Code | Orca (experimental) |
|---|---|---|
| Code review before your agent finishes | reminder; a review it began must be finished | same |
| Commit and push restrictions | yes | yes |
| Plan review | reminder in Claude threads; ask for it in Codex threads | yes, with `/plan` |
| The app's own pull request tool | blocked until you approve the push, in Claude and Codex threads | none found |

What is not covered:

- You can't turn on plan mode in T3 Code, and nothing else marks a message as the final plan. A missed plan review
  therefore can't be blocked, only reminded about. Threads that an agent starts in plan mode are checked as usual. T3 also
  doesn't tell Codex hooks which app they run in, so Codex threads get no plan reminder.
- T3 runs Antigravity with its own profile, which doesn't load the cross-agent-review hooks. Its pull request tool isn't checked
  in OpenCode threads either.
- If a remote pushes to a different address than it fetches from, T3's pull request tool stays blocked even after an
  approved push. Your agent can use `gh pr create` instead.
- A T3 Claude provider set up with a custom home directory doesn't read your `~/.claude` hooks.
- Orca keeps a separate Codex home for each extra Codex account, without the hooks. The default account uses `~/.codex` and
  is covered.
- Push and pull request buttons in an app's window are your own actions, so cross-agent-review doesn't restrict them.

Tried on macOS on 2026-12-22 with Claude: a T3 Code 0.1.17 thread and an Orca 1.4.319 chat. Codex hasn't been tried in
either app yet.

Your agent can also start the reviewers inside the app, where you can watch them. Turn that on in the settings
screen, which shows the row when T3 Code or Orca is installed. Read about the [weaker isolation](configuration.md#native-reviewers) first.

### Adding another app

An app that only starts the CLIs needs nothing. If it has no plan mode, or gives agents a tool that pushes, add a row to
`APPS` in `skills/cross-agent-review/scripts/lib/apps.mjs`. The reminder, the push check, the hook entries and the doctor output
all come from that row.

Recheck the tool list when an app updates. In T3 Code's source on 2026-12-22, `pull_request_create` was the only agent tool
that pushes. `pull_request_merge` merges on GitHub, which cross-agent-review doesn't restrict in the shell either.

## Agents without their own setup

Any agent that reads skills from `~/.agents/skills` can run reviews when you ask for them. Choose "Another agent" in the
installer, which installs the skill without hooks. Nothing runs automatically and no commit or push is blocked there, so
ask for each review. You still need one of the four reviewer CLIs.

## Troubleshooting

| Check or symptom | Action |
|---|---|
| Missing reviewer or lane | Sign in to the intended CLI, put it on `PATH`, then rerun `npx --yes cross-debate` to configure reviewers. |
| Invalid `config.json` | Check `~/.config/cross-agent-review/config.json` against [configuration](configuration.md) and run `setup doctor`. |
| Hook definition found but no review | Check the Git project scope and restart the host. Definitions alone do not prove execution. |
| `codex hook trust` warns untrusted or modified | Codex skips hooks until trusted, and a changed command needs trusting again. Rerun the installer, or run `/hooks` in Codex and trust the cross-agent-review hooks. |
| Invalid JSON, TOML, or symlinked settings | Repair the settings file or resolve the symlink before rerunning; installation stops before Apply. |
| Inline Codex writable roots cannot be preserved | Convert the inline object to a `[sandbox_workspace_write]` table, keeping all existing roots. |
| Reviewer failed or was rate limited | Follow [failure recovery](../skills/cross-agent-review/references/operations.md#reviewer-failure-and-recovery); failure is not a passed review. |

Backups live under `$DEBATE_HOME/install-backups/`, defaulting to `~/.local/share/debate/install-backups/`.
Each backup has a manifest of original paths. Restore only the affected entries after checking for newer edits.

## Manual installation on Node 18+

The dependency-free skill runtime supports Node 18+ on macOS and Linux. This Claude Code example links a clone into
its skill catalog:

```sh
mkdir -p ~/src ~/.claude/skills
git clone https://github.com/ahmed-hassan19/cross-agent-review.git ~/src/cross-agent-review
ln -s ~/src/cross-agent-review/skills/cross-agent-review ~/.claude/skills/cross-agent-review
D="$HOME/.claude/skills/cross-agent-review/scripts/debate.mjs"
node "$D" setup
node "$D" setup doctor --agent claude --cwd "/absolute/path/to/project"
```

Install hooks only for hosts where you linked the skill. For Codex, use `.agents/skills` in place of
`.claude/skills`. The wizard prints required TOML changes; merge them into your Codex config, preserving
existing tables and roots. Replace the home-path placeholder or use your actual `DEBATE_HOME`:

```toml
[features]
hooks = true

[sandbox_workspace_write]
writable_roots = ["/absolute/path/to/your-home/.local/share/debate"]
```

Preview individual settings with `node "$D" setup reviewers` or `node "$D" setup hooks --agent claude`.
Add `--write` only in your own terminal. OpenCode lanes require `--opencode-model provider/model`. On OpenCode 2.x,
reviewers run isolated; if a plugin defines a lane's provider, add its absolute path to `opencodeKeepPlugins` in
`~/.config/cross-agent-review/config.json`.
Restart your host; in Codex, run `/hooks` and trust the cross-agent-review hooks; then follow
[your first review](../README.md#your-first-review).
