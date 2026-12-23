# Native mode

In native mode you start the reviewers with your own app's tools (T3 Code threads, Orca workers, or your host's subagents)
and hand their answers back. `debate.mjs` still writes the briefs, scans for secrets, tracks rounds and IDs, validates
answers, checks for changed files and issues the receipt. Verdicts, rounds, finish and push approval work as in
[plan](plan.md) and [code](code.md).

## When it is used

Only the user's config turns it on. Never edit that config yourself.

- `options.nativeReviewers: true`: every plan and local code review inside T3 Code or Orca. Elsewhere add `--native` to
  `plan review`, `plan judge` or `code review`, and only when the user asks for it.
- A lane with `"cli": "native"`: that reviewer, everywhere.

GitHub PR reviews and standalone `review` commands never use it. They need isolated background reviewers.

## Steps

1. Start the review as usual. The command returns at once, on Claude too, so it needs no background shell.
2. Run `plan wait` or `code wait` with `--max-wait 180s --compact`. While a reviewer is needed, the output has
   `nativeRequests`. Requests marked `"new": true` still need a reviewer; you already received the others.
3. For each new request, start one fresh reviewer on the requested provider, model and effort. "provider default" means
   you don't set that one. Send `task` unchanged and nothing else: no conversation history and no opinion of your own.
   Two new requests can run side by side.
4. When a reviewer finishes, save its complete final message, unedited, with your file tool to the file its `submit` command
   names, then run that command. Never pass the message through a heredoc or `echo`: the shell could run what the reviewer
   wrote. `--provider` and `--model` name what really ran; spell them as in the request when they match.
   If the app shows only part of the message, as Orca does without its status hooks, copy it from the reviewer's own session:
   Claude Code's transcript under `~/.claude/projects`, or `opencode session export <id>`. Find the session by the request ID.
5. If a reviewer can't be started, or ends without an answer, run the `ifItCannotStart` command with the reason. The
   review then runs in the background when that CLI is installed, and doesn't use up the retry.
6. Run `wait` again. A code review sends up to three requests, one after another. Without `nativeRequests`, the output is the
   usual review document.

You may end your turn while reviewers run, as T3 Code and Orca expect, once `wait` has given you every pending request.
For code reviews the Stop gate checks this. For plan reviews nothing does, so always run `plan wait` before you end the turn.
Requests expire with the review's `--timeout`. Don't change files in the checkout meanwhile: any change counts as the
reviewer's and voids the review.

Never answer a request yourself, and don't use another provider or model than requested. `submit` refuses a substitute
unless the user chose it: then add `--reason "user authorized: <their words>"`. After a second failure of the same review, stop
and ask, as with any [reviewer failure](operations.md#reviewer-failure-and-recovery).

## Starting a reviewer

Use a read-only or plan mode where there is one.

| App or host | How |
|---|---|
| T3 Code | `delegate_task` with `role: "review"`, `interactionMode: "plan"`, `isolation: "shared"`, `mode: "async"` and the provider and model as `target`. `orchestrator_capabilities` with `search` finds models its short list leaves out |
| Orca | `orca orchestration run-create --objective "<review>"`, `task-create --run <id> --spec "<task>"`, then `worker-start --run <id> --task <id> --worktree current --agent <provider> --model <model>`; it has no read-only option |
| Claude Code | The Agent tool with a read-only type such as `Explore`, and `model` |
| Codex | `spawn_agent` without the conversation history |
| OpenCode | The task tool with a read-only subagent |

Keep the reviewer in this checkout, not in a new worktree. The brief and the code snapshot are in a hidden
`.debate-native-*` folder inside it, which disappears when the review ends.

## Limits to tell the user about

- The reviewer isn't isolated. It loads the user's own settings and instructions and gets the permissions your app gives it,
  which in Orca can be full access. The check for changed files detects edits afterwards; it does not prevent them.
- The code snapshot lies inside the checkout. If one stage of that review runs in the background after all, its CLI can also
  read instruction files such as `CLAUDE.md` from the folders above the snapshot.
- You carry the answer, so the receipt can't prove which model wrote it. Receipts, warnings and push requests carry
  `transport: "native"`. Mention it when you report the result or ask for push approval.
