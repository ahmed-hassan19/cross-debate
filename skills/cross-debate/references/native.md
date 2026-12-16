# Native mode

Native mode runs the plan and code workflows through the host's own subagent tool instead of `debate.mjs`.
It sends the same reviewer briefs (`assets/`) and expects the same JSON contracts ([schema](schema.md)), so a native
review asks the same questions as a CLI review. Nothing checks your bookkeeping: there is no receipt, hook gate,
verdict validation, secrets scanner or enforced round cap. You apply those rules yourself and disclose the mode.

GitHub posting, the advisory plan judge, rate-limit fallback lanes and `stats` are CLI-only.

## When to use it

- Only on explicit request, or when CLI mode cannot run (no Node, no reviewer CLI, or `setup doctor` reports missing
  lanes) and the user accepts native mode instead. Never switch modes silently.
- Never where cross-debate hooks are active: their gates accept only CLI receipts, so a native review cannot satisfy
  them. A hook reminder or denial in this session means they are active. Offer CLI mode, or ask whether the user
  wants to opt the repository out with `scope disable`.
- Native mode never starts automatically and never writes Git config or agent settings.

## Reviewers

- Two seats: **main** and **debate**. Use the models the user names for each; if none are named, ask once. One model
  in both seats works but gives less diversity. Never substitute an unavailable model.
- Dispatch with the host's subagent tool at the chosen model and effort, for example the Claude Code Agent tool,
  Codex `spawn_agent`, or T3 Code `delegate_task` with a review role. Start a fresh subagent with no conversation
  history for every pass, and send the filled brief as its whole task.
- Use the tool's read-only mode when it has one. The briefs already forbid writes. After each pass, check that the
  repository (and, for code, the snapshot) is unchanged; a write is a read-only violation, so reject that output.
- Fill a brief by replacing each placeholder once. Placeholder-like text inside inserted values stays literal.
- A pass that times out, errors, returns nothing, or returns anything other than one valid fenced JSON block has
  failed. Retry it once with the same brief in a fresh subagent. If it fails again, stop and ask the user: another
  available model, self-review by you, pause, or retry after recovery. A rate limit gets no automatic fallback.

## Plan review

1. Draft the complete plan. A review has at most three rounds.
2. Fill [review-brief.md](../assets/review-brief.md) once per seat:
   - `{{ROUND}}`: the round number.
   - `{{CWD}}`: the absolute repository or task directory.
   - `{{TOOLING}}`: the subagent's read-only tools, or
     `read and search files only; do not request edit or execution permissions`.
   - `{{REVIEWER_ROLE}}`: `primary` for main, `secondary-1` for debate.
   - `{{PLAN}}`: the full plan body.
   - `{{HISTORY}}`: `(none: this is the first round)` in round 1; later rounds use step 8.
   - `{{NEXT_FINDING_ID}}` and `{{NEXT_ASSUMPTION_ID}}`: the next unused `F<n>` and `A<n>` across all rounds.
3. Run both seats in parallel. Each reply must be one fenced `debate-plan.review.v1` block with an integer
   `plan_rating` from 1 to 10. Drop findings below confidence 0.5.
4. Combine the reports. Keep main's IDs. Give debate's findings the next unused `S<n>` and its assumptions the next
   unused `B<n>`, recording each original ID. The combined rating is the lower of the two. A contest raised by either
   seat stands.
5. Follow steps 2 and 3 of [plan](plan.md) as written: verify every finding, rule on every contest, record missed
   issues, settle factual assumptions from the repository, and ask remaining decisions once as a numbered batch.
   Skip its judge command.
6. Apply accepted changes and answers. Record the verdict in the shape of plan step 4 (`verdicts`,
   `contest_rulings`, `assumptions`, `missed`, `no_further_review`) in a scratch file outside the repository.
7. Decide the next step:
   - Stop after round three, or when the plan text did not change.
   - Also stop when the combined rating is 8 or higher, neither seat reported a blocking finding, every applied change
     answers a non-blocking finding or a resolved assumption, and no missed issue changed the plan. Report those
     changes as unrated.
   - Otherwise review the revised plan in the next round.
8. Later rounds set `{{HISTORY}}` to a JSON array with one object per earlier round: `round`, `findings`, `verdicts`,
   `contests`, `contest_rulings`, `assumptions`, `resolutions` (your assumption resolutions), and `missed` (entries
   that declared a change). For the previous round, findings you modified or discarded keep `id`, `where`, `claim`,
   `evidence`, `severity` and `recommendation`; their verdicts keep `id`, `verdict`, `reason`, `evidence` and
   `change`; contests and rulings keep their reasons and evidence. Every other entry keeps only `id` and `claim`,
   `id`, `verdict` and `change`, or `id` and `stance`/`ruling`.
9. Finish by appending a section headed `## Implementation handoff (cross-debate, native mode)`: the outcome, applied
   changes, unresolved findings and contests, reversed findings, open decisions, whether the text changed after the
   last review, any reviewer failure, and the line `Native mode: no receipt or gate checked this review.` Then present
   the plan as the host expects.

## Code review

1. Finish the implementation and run the project's relevant checks. Lock one base for every round: the commit
   before your change. The change is that base to the working tree, untracked files included. Native mode needs no
   candidate commit; do not commit, push or stash for the review, and never touch unrelated work.
2. From the repository root, snapshot the working tree into a throwaway checkout without touching your index.
   Shell state may not persist between tool calls, so keep the printed values for later steps:

   ```sh
   base="<base-sha>"
   snap_index="$(mktemp -d)/index"
   GIT_INDEX_FILE="$snap_index" git read-tree HEAD
   GIT_INDEX_FILE="$snap_index" git add -A
   tree="$(GIT_INDEX_FILE="$snap_index" git write-tree)"
   snap="$(git -c user.name=cross-debate -c user.email=cross-debate@localhost commit-tree "$tree" -p HEAD -m "cross-debate snapshot")"
   snapshot="$(mktemp -d)/review"
   git worktree add -q --detach "$snapshot" "$snap"
   mkdir "$snapshot/.debate-review"
   git -C "$snapshot" diff --no-ext-diff --no-textconv --no-color "$base...HEAD" > "$snapshot/.debate-review/diff.patch"
   git -C "$snapshot" log --oneline "$base..HEAD" > "$snapshot/.debate-review/commits.txt"
   echo "snap=$snap snapshot=$snapshot"
   ```

3. Check the diff for credentials (keys, tokens, private keys, passwords, `.env` values). If you find one, stop and
   tell the user; no reviewer runs. This is your own inspection, not the CLI's scanner.
4. Copy standards from the base commit with `git show "$base:<path>"` into
   `$snapshot/.debate-review/standards/<path>.txt`: root `CONTRIBUTING.md`, `CODING_STANDARDS.md`, `CLAUDE.md`,
   `AGENTS.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/copilot-instructions.md` and `.cursorrules`; `CLAUDE.md` and
   `AGENTS.md` in each parent directory of a changed path; and files under `docs/agents/` and `.cursor/rules/`.
   Regular files under 100 KB only, at most 20: root files first, then nested ones deepest first, then directories.
5. Quarantine agent configuration and instruction files in the snapshot so no reviewer loads them:

   ```sh
   (cd "$snapshot" && rm -rf .claude .codex .opencode opencode.json opencode.jsonc .mcp.json &&
     git ls-files -z | grep -zEi '(^|/)(claude|claude\.local|agents|agents\.override)\.md$' | xargs -0 rm -f --)
   ```

6. Run the main pass. Fill [review-main.md](../assets/prompts/review-main.md):
   - `{{BASE}}`: the base SHA. `{{HEAD}}`: the snapshot SHA.
   - `{{PR_TITLE}}`: the current branch name, or `HEAD` when detached.
   - `{{PR_BODY}}`: `git log --oneline "$base..HEAD"` from your repository, followed by
     `Snapshot includes uncommitted and untracked files (respecting .gitignore).` when the snapshot carried working-tree
     changes; `(empty)` when both are empty.
   - `{{SPEC}}`: `none found, skip the Spec axis`.
   - `{{STANDARDS}}`: a comma-separated list of entries like
     `` `.debate-review/standards/AGENTS.md.txt` (base copy of `AGENTS.md`) ``; nested files add
     `` , applies to `<dir>` `` before the closing parenthesis. With no standards, use
     `none found at the base commit, skip the Standards axis`.
   - `{{SCHEMA_FINDINGS}}`: section 1 of [schema](schema.md), from its `## 1.` heading up to `## 2.`.

   Start this and every later code pass in the snapshot directory. If the tool cannot set a working directory, put
   `Work in <snapshot>; resolve every relative path from there.` above the brief. Keep findings with confidence
   0.5 or higher, and make any blocking `efficiency` finding non-blocking.
7. Run the debate pass on the debate seat. Fill [review-debate.md](../assets/prompts/review-debate.md) with the same
   `{{BASE}}`, `{{HEAD}}` and `{{STANDARDS}}`, `{{FINDINGS_JSON}}` set to the filtered main document as compact JSON,
   and `{{SCHEMA_DEBATE}}` set to section 2. Every `F*` needs exactly one verdict. Drop `new_findings` below 0.5 and
   any `efficiency` new findings.
8. Run the final pass on the **main** seat with [review-rebuttal.md](../assets/prompts/review-rebuttal.md): the same
   `{{BASE}}`, `{{HEAD}}`, `{{STANDARDS}}` and `{{FINDINGS_JSON}}`, `{{DEBATE_JSON}}` set to the filtered debate
   document, and `{{SCHEMA_FINAL}}` set to section 3. It must return every `F*` and `D*` once. Skip this pass, treating
   every finding as `agreed`, when neither seat reported anything, or when the debate confirmed every finding, added
   none, and every finding is non-blocking without a `suggestion`.
9. Follow step 6 of [code](code.md): verify every finding whatever its final status, fix confirmed blockers with the
   smallest complete change, leave non-blocking findings as advisories unless the user asks, and rerun the checks.
   Remove the snapshot with `git worktree remove --force "$snapshot"`.
10. Decide the next step:
    - Stop after round three, or when nothing changed.
    - Also stop when every change fixes a non-blocking finding, every blocking finding was withdrawn in the final pass
      and you discarded it with evidence, no missed issue needed a change, and no change touches agent instructions.
      Report those changes as unreviewed.
    - Otherwise start the next round from step 2 on the amended working tree, with the same base. Code rounds send
      no history to reviewers, as in CLI mode.
11. Report with the three sections from step 8 of [code](code.md) (**Changed**, **Found**, **Blocked on me**). Name
    the reviewer models, say `native mode` in **Found**, and never describe the result as a passed receipt. Unfixed
    blockers after round three stay in **Found** and **Blocked on me**. Pushing or publishing still requires explicit
    approval of the exact destination.
