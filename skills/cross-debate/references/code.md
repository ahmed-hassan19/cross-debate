# Code candidate review and push gate

Only you communicate with the user. Verify every source finding, including withdrawn findings.
Never push without explicit candidate-and-destination approval; never amend published history.
Keep the candidate local throughout review; do not bypass project checks or use --no-verify.
Commands use your seat (`claude`, `codex`, `cursor` or `opencode`) and a stable session ID.
Prefer the native hook-provided ID. Manual workflow tokens on any seat require an explicit originating-session
binding to the native ID before guarded commits, as described in [operations](operations.md#session-identities).
`<cross-debate-dir>` and the scope rules are defined in the skill's SKILL.md. Outside automatic scope, invoke only on
explicit request; approval requirements still apply even though automatic review and permit guards are inactive.
The `review` subcommand ([review](review.md)) is the backend; explicit review requests work outside automatic scope.
For scope, dirty artifacts, recovery, or hook verification, read [operations](operations.md).

**Execution rule.** Claude runs `code review` as a Bash call with `run_in_background: true` and, when it
completes, reads the result with `code wait --run "<run>" --max-wait 1s --compact`. Every other host adds `--detach` and polls with `code wait --run "<run>" --max-wait 180s --compact` (returning immediately on completion).

1. Complete implementation and run the project's relevant checks before reporting completion.
   If the ponytail-review skill is installed: before those checks, for substantial new code, abstractions,
   dependencies, or duplicated logic, run it once; skip straightforward changes. Findings are advisory; line
   reduction is not an acceptance criterion. Before applying a suggestion, compare public signatures, accepted
   inputs, outputs, exceptions, ordering, and side effects with the existing behavior; apply only
   behavior-preserving cleanup. Any additional behavior change outside the agreed requirements is a spec decision:
   leave it unapplied or ask. Do not rerun it automatically after review rounds; reconsider only if substantial new
   implementation is introduced, and treat resulting cuts as amendments that need re-review.
   Inspect inherited changes before staging; do not silently absorb unrelated work.
   For an unfinished checkpoint or necessary question:
   node "<cross-debate-dir>/scripts/debate.mjs" code defer --seat "<seat>" --session "<session>" --cwd "<cwd>" --reason "<why unfinished>"
   A deferral cannot accompany a completion claim and never permits a push.
   This is honor-based: the hook consumes a deferral on the next Stop without interpreting completion intent.
   Do not use `defer` merely because a review worker is running in the background. A deferral does not wait
   for or reap that worker; keep the review task active and consume its completion instead.

2. If you made several unpublished commits this session, squash them to one commit before begin:
   git reset --soft "<before-change-sha>"   then   git commit -m "<type>: <description>"
   Then use begin --adopt below; adoption accepts a root commit or one commit with the base as its sole parent.
   Otherwise start a fresh candidate before committing:
   node "<cross-debate-dir>/scripts/debate.mjs" code begin --seat "<seat>" --session "<session>" --cwd "<cwd>"
   Default base is current HEAD, not the session's original baseline. Retain the returned runId.
   In the repository cwd, run these as separate shell tool calls:
   git add -A
   git commit -m "<type>: <description>"
   If the candidate was already committed without begin, adopt only that unpublished HEAD:
   node "<cross-debate-dir>/scripts/debate.mjs" code begin --seat "<seat>" --session "<session>" --cwd "<cwd>" --adopt --base "<sole-parent-sha>" --reason "<evidence it is unpublished>"
   For a root commit, omit --base; the workflow reviews it against Git's empty tree.
   Use your observed commit-without-push history or explicit user confirmation as evidence.
   If publication status is unknown, ask the user before adoption; do not infer it from stale remote refs.
   A parent mismatch must be resolved explicitly; do not rewrite earlier commits to make adoption pass.

   When using a manual workflow token, bind it once to this same originating session's native hook ID:
   node "<cross-debate-dir>/scripts/debate.mjs" code bind-session --run "<run>" --seat "<seat>" --session "<workflow-id>" --hook-session "<native-id>" --reason "<basis these are the same originating session>"
   This works on all four seats. Native-ID workflows need no binding. If OpenCode/Cursor's native ID is
   unknown, the first denied commit supplies it and the exact command. Never bind an unrelated session.
   Binding preserves the original workflow IDs for review/resume and is removed when the candidate closes.

3. Active owners must continue their existing candidate. After its commit, use review --run <run>;
   baseline registration is refused while this session owns it. An unchanged-checkout checkpoint still
   passes for a new/open candidate, but running, verdict, next-round, failure and finish obligations do not.
   Without a baseline, a session that owns no candidate in this repository's worktrees can stop on a clean checkout when HEAD is reachable
   from a local remote-tracking ref or its commit or tree has a passed or waived receipt in any worktree of the repository.
   Uncommitted submodule edits, unreadable directories, or index flags that hide tracked changes prevent this check from passing.
   If a non-owner Stop reports no session baseline, explicitly register the known before-change commit:
   node "<cross-debate-dir>/scripts/debate.mjs" code baseline --seat "<seat>" --session "<session>" --cwd "<cwd>" --base "<before-change-sha>" --reason "<basis for this baseline>"
   HEAD is acceptable only when nothing changed; registration is audited.
   For an already-created non-root candidate, use its intended sole parent and then the adoption command.
   On a promotion turn (merge, pull, or checkout of reviewed work) Stop passes on its own when HEAD moved only by
   published commits, commits receipted in any worktree of the repository, or merge commits. Otherwise register
   the promoted HEAD: baseline --base "<HEAD>" --reason "promotion: <what was merged and where it was reviewed>".
   Never create a no-op candidate to re-review promoted work.

   An inspecting session with no outstanding implementation changes of its own can declare:
   node "<cross-debate-dir>/scripts/debate.mjs" code observe --cwd "<cwd>" --seat "<seat>" --session "<session>" --reason "<basis from this session's actions>"
   Without a baseline this declaration covers the entire session. It needs no per-use user approval.
   Active owners cannot observe. Sessions with unfinished edits must review or use a legitimate checkpoint
   deferral. The acknowledgement permits one Stop at this HEAD, branch and fingerprint in this prompt
   generation, including a repeated Stop after a block. It never resets a baseline, certifies implementation,
   closes a review or approves publication.

   Enabled Git hooks on every host require the effective native owner for commit/amend, including shell
   events marked as subagents. A manual token needs the explicit binding above; a denial gives the native
   caller ID and exact command when unbound on the originating host. Unrelated sessions need their own
   worktree. For a lost originating session, follow [preservation and recovery](operations.md#lost-originating-session)
   before closing the old run; running reviews, pending verdicts and explicit waiver approval still apply.
   Shared files/staging, native writes and deliberately bypassed child/automation environments remain shared
   or outside attribution. This is a workflow guard, not exclusive write access.

4. Review the candidate.
   Claude: invoke this Bash command with run_in_background: true:
   node "<cross-debate-dir>/scripts/debate.mjs" code review --run "<run>" --timeout 30m
   When the background task completes, take the result from wait --run "<run>" --max-wait 1s --compact: it prints the recorded
   review document as clean JSON (the task output file ends with a host exit-status line, so it is not valid JSON),
   and it also reaps a worker that died without recording a result.
   If Stop fires while that command is running, do not start another candidate, launch a duplicate review, or
   register a deferral as a substitute for waiting. When Claude Code reports that running review shell task in
   `background_tasks` and the worker is alive (or still starting), Stop lets the turn pause for the completion
   notification while keeping the candidate open through verdict and finish. Otherwise Stop blocks and identifies
   the active review; wait for completion, or reap a dead worker with the one-second wait command and follow the
   recorded recovery state.
   Other hosts (Codex: request review-prefix escalation first) run:
   node "<cross-debate-dir>/scripts/debate.mjs" code review --run "<run>" --timeout 30m --detach
   Then observe (inside workspace-write on Codex):
   node "<cross-debate-dir>/scripts/debate.mjs" code wait --run "<run>" --max-wait 180s --compact
   On Codex, recommend approve-for-prefix for git separately: .git writes are not covered by the review approval.
   Without reused approvals, budget 1 review + 2 initial Git approvals + up to 3 amend approvals.
   Re-staging fixes can add further Git approvals; a reusable git prefix covers those Git operations.

5. secrets_detected means no reviewer ran. Inspect redacted locations locally, correct the candidate, and amend.
   Re-run project checks and use separate staging/amend tool calls, then invoke review again.
   Removed and context lines are scanned too: removing a secret already in the base still trips the scan and needs an explicitly approved waiver.
   An unresolvable scan hit or unsupported state must be reported; do not bypass the scanner to send the diff.
   A rate-limited failure spends the automatic retry immediately: do not run --retry; report the reset hint and ask.
   If `fallbackLanes` or `fallbackByImplementer` is configured in `<DEBATE_HOME>/settings.json`, stages fail over
   through those global lanes only on verified terminal `rate_limited` failures (`fallbackLanes[lane]` takes precedence
   over `fallbackByImplementer[implementer]`, including explicit `[]` opt-out); every round starts at the primary lane,
   and exhausting the chain spends the retry immediately with all reported reset hints.
   For other reviewer failures, use code review --run "<run>" --retry once per run, with the same execution rule.
   After that retry fails, STOP and ask the user. This includes unavailable agents, timeouts,
   service/internal errors, invalid output, and read-only violations (investigate those before any retry).
   Read the recovery procedure in [operations](operations.md). Offer only verified
   alternatives: another available reviewer, self-review, pause, or retry the original after recovery.
   Never silently switch agents, finish, waive, or create a fresh run to reset the retry budget.
   Each explicitly authorized resume grants one attempt, not another automatic retry; the three-round cap stays.
   Do not retry deterministic preflight errors as model failures.

6. Validate every main/debate finding against the candidate, regardless of final agreed/contested/withdrawn status.
   Fix confirmed blockers with the smallest complete change. Leave non-blocking findings recorded as advisories
   unless the user asks for the fix. Do not add speculative capabilities or abstractions for future requirements.
   Preserve safeguards needed for current contracts and supported failure scenarios.
   When a later round reveals the same violated invariant after a fix, inspect the shared path and its supported
   variants before patching again. Choose the smallest complete fix and test the affected family. Follow the
   current contract for unresolved inputs or outcomes.
   Rerun project checks; use separate shell calls:
   git add -A
   git commit --amend --no-edit
   Every correction in this loop amends the same candidate and preserves its parent.
   Ask only material unresolved decisions; batch them with numbered recommended answers.
   Use defer before a question checkpoint; use ordinary user-facing text if the seat's question tool is unavailable.

7. Write verdict JSON under the run directory:
   {
     "review_rating":8,
     "no_further_review":false,
     "verdicts":[{"id":"R1:F1","verdict":"confirm","reason":"...","evidence":"path:line","change":"...","fixed":true}],
     "contest_rulings":[],
     "assumptions":[],
     "missed":[{"claim":"...","evidence":"path:line","change":"..."}],
     "checks":[{"command":"<project check>","result":"passed"}]
   }
   Use wrapper-returned IDs; validate withdrawn findings instead of automatically discarding them.
   node "<cross-debate-dir>/scripts/debate.mjs" code verdict --run "<run>" --round <n> --verdicts "<verdict-file>"
   A declared fix requires an actual candidate tree change; finish refuses next=continue.
   Continue iff a correction requires re-review and round < 3; repeat step 4 with the same run.
   Set `no_further_review` to true when the only changes address non-blocking findings and the verdict records
   those fixes. Amendments that mix Markdown and code still need review, including advisory fixes.
   For an editorial follow-up, inspect `git diff --ignore-submodules=none <reviewed-tree> <amended-tree>` and set the same
   flag only if the wording describes already-reviewed behavior. The verdict records which files qualified.
   A plain changelog entry can qualify with the flag alone. For a spelling correction or wording clarification,
   add an `editorial_reason` explaining how you verified that the meaning stays the same. Cite evidence for each discarded blocker.
   Changes to commands, deployment or deletion procedures, permissions, and agent instructions need another round,
   as do confirmed or modified blockers and fixes for missed issues. Use another round if the meaning is unclear.
   The runner checks both versions of the changed prose in the root README, changelog or Markdown under `docs/`.
   A single broken README link can also qualify when a fixed advisory on that line names the correct target.
   Only the destination may change. The target must already exist as a plain-prose Markdown file under `docs/`.
   Other link changes and unrecognized edits continue to another review round.
   Finish passes the exact agreed tree and discloses `unreviewedAmendment` in the report, receipt and push request.
   At round three, amended content is changed_after_review; do not claim it passed.

8. Finish:
   node "<cross-debate-dir>/scripts/debate.mjs" code finish --run "<run>"
   Unfixed blockers record blocked and keep the candidate active: while round < 3, amend the fix and code review --run "<run>" again on a changed tree.
   At round 3, exhausted_with_blockers stays frozen; only an explicitly approved waive can close it.
   Every waiver, including a prose typo/comment-only candidate, requires explicit user approval:
   code waive --run "<run>" --reason "user approved: <actual instruction>".
   If HEAD is still the original base and the worktree is clean, this abandons the run without a review receipt
   or publication approval. It also frees the worktree for another candidate or scope disable.
   Security, auth, config, migration, and dependency changes are not trivial by size.
   Failure, blockers, secrets_detected, or unreviewed corrections require explicit user approval before waiver.

   After review, finding verification, and verdict/finish processing, use exactly three sections in the final
   code-candidate chat status report, in this order:

   - **Changed:** summarize the implementation, identify the candidate SHA, and state publication status.
   - **Found:** state the actual review outcome, relevant checks, and verified unresolved findings. Include
     retained advisories from the existing run history/report without creating issues or promising follow-up.
     Include skipped checks, limitations, and required failure, waiver, and unreviewed-change warnings; never
     describe waived or unreviewed content as passed.
   - **Blocked on me:** name specific user decisions or approvals needed; write **None for this task** when
     none are needed. For a local candidate, also state that it remains local and that pushing or releasing
     it would require explicit user approval. When publication is required by the task, replace that note
     with an approval request identifying the exact candidate and destination after presenting the concrete result.

   This code-specific order refines generic long-run reporting guidance; explicit user instructions still prevail.
   Apply it only to final code-candidate chat status reports, not progress updates or intermediate questions.
   Keep working while a review is running, as steps 1 and 4 require. For a stopped-run final report awaiting
   input without a passed/waived receipt, use the required `code defer` from step 1 first and explicitly state
   that the candidate remains incomplete and local. This includes an exhausted review awaiting waiver;
   deferral never permits a completion claim or a push.

9. Request push approval only when publication is required by the task, using **Blocked on me** as above.
   After explicit approval, and waiver first if required:
   node "<cross-debate-dir>/scripts/debate.mjs" code approve-push --run "<run>" --remote "<remote>" --ref "refs/heads/<branch>" --reason "user approved: <quote>"
   Execute only the exact push command returned; it starts with cd '<worktree>' && so it works from any tool
   working directory. Do not add refs, force, tags, or another destination.
   Approval is consumed for that attempt. Failure requires a new explicit retry approval.
   Never infer publication success from a timeout. Never amend a candidate after publication approval.

   Deleting a merged PR's branch needs no run, only explicit user approval, one branch per approval:
   node "<cross-debate-dir>/scripts/debate.mjs" code approve-delete --cwd "<worktree>" --remote "<remote>" --ref "refs/heads/<branch>" --pr "<PR URL>" --reason "user approved: <quote>"
   The PR must be the one merged into the intended upstream. It verifies with gh that the PR is merged from that
   branch of the remote's push repository and that the branch hasn't moved since, and refuses the default branch.
   Execute only the returned command; its --force-with-lease makes Git refuse the delete if the branch moved.
