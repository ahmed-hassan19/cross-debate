# Debate operations

## Optional plan judge recovery

`judging` and `judge_failed` pause only the judge stage; paired reviews and their retry budget stay intact.
A valid request with failed preflight remains pending without an attempt. Restore the saved lane binding,
then repeat the identical submission or use `plan judge --run <id> --retry`; preflight retries are free.
For a launched failure, use that retry command once per plan run. Rate limits exhaust it immediately;
read-only violations require investigation/remediation, recorded with `--reason`, before retry.
After exhaustion, ask the user. Their authorization grants one attempt on the original snapshot:
`plan judge --run <id> --resume --seat <seat> --session <id> --reason "user authorized: <actual instruction>"`.
Use the original owner, add --detach outside Claude, and observe with plan wait. Resume grants no fresh
automatic retry; never switch agents or bypass the pending judge by finishing or rerunning the reviewers.

`<cross-debate-dir>` is the installed skill directory, resolved as SKILL.md describes. Substitute it before executing commands; use the quoted, literal absolute entrypoint path for native permission matching.

## Scope

Automatic coverage is evaluated at invocation time for every seat. Git repositories receive automatic reviews by default, including existing repositories, newly initialized repositories, separate clones, and linked worktrees. There is no repository list, enrollment scan, or registry. Non-repositories receive no automatic review reminders or receipt gates. Minimal session bookkeeping (cwd, transcript, prompt generation) remains available for explicit invocations, without automatic baselines or candidate ledgers outside scope.

Inspect or change scope using the existing allowlisted entrypoint:

```sh
node "<cross-debate-dir>/scripts/debate.mjs" scope status --cwd "<repo>"
node "<cross-debate-dir>/scripts/debate.mjs" scope disable --cwd "<repo>"
node "<cross-debate-dir>/scripts/debate.mjs" scope enable --cwd "<repo>"
```

Status is read-only. Scope uses direct repository-local Git boolean `debate.enabled`, shared by linked worktrees; global/system/includes cannot change the default. Missing or true means enabled; explicit false means disabled. Invalid or unreadable local-config reads mean disabled with a diagnostic. If Git cannot identify the repository, scope remains disabled with the existing null-identity behavior. Use `scope disable` to opt out and `scope enable` to reverse it: transitions supersede unconsumed push and delete approvals across linked worktrees. Disable refuses active candidates; finish or explicitly waive first. Missing/prunable/unreadable worktrees or ledgers require explicit repair before changing scope. Re-enabling never revives an old approval. Candidate ledgers remain worktree-specific.

A separate repository-local Git boolean `debate.gitGate` (shared by linked worktrees) controls only the commit/push gate. Missing or true keeps it on. Explicit false keeps plan review, reminders, and the Stop receipt gate, but treats commits and pushes as in an opted-out worktree: no candidate-lineage, `--no-verify`, or permit enforcement; unsupported push syntax stays denied. Invalid or unreadable values keep the gate on with a diagnostic. `scope status` and `setup doctor` report it. Switch it with `scope git-gate disable|enable --cwd "<repo>"` only on an explicit user request; like `scope enable|disable`, the switch takes the scope lock and supersedes unconsumed push and delete approvals across linked worktrees, but it is allowed while a candidate is active. Push approval is still required. The Stop gate still expects one reviewed candidate, so squash extra commits before `code review`. Push and delete approvals recorded while the gate is off are marked `ungated` and never become permits after it is turned back on (even when the key is edited with raw `git config`); request a new approval.

Native `.git` write permissions still apply. After reversing an opt-out with `scope enable`, start fresh agent sessions to record a baseline. If Stop needs a baseline after mid-session activation, register the known before-change commit.

Literal `cd` and `git -C` targets determine mutation scope, not the starting shell directory. A guarded push must occupy the whole command, optionally after one literal `cd <dir> &&`; Git `-c`, `--config-env`, `--exec-path`, and `--namespace` overrides are unsupported for guarded mutations. The only other permitted push form is the lease-guarded branch delete returned by `approve-delete`, valid once under its approval. Unsupported push syntax remains denied even outside scope: wrappers, substitutions, pipelines, unresolved/non-worktree targets, Git directory overrides, and GIT_* environment overrides. An ordinary literal push in an opted-out worktree bypasses the automatic permit gate. Explicit skill use still requires candidate/destination approval; do not claim permit enforcement or consumption when guards are off. `DEBATE=off`, the debate-home off file, and child-session suppression retain their existing semantics.

The `review` command is the backend invoked by `code review`. Automatic use comes through the Git default; explicit plan, code, or review requests remain supported outside automatic scope. Invoking a skill does not write Git config.

## Session identities

Prefer each host's native session ID. For a manual token on any supported seat, explicitly declare that
it and the native hook ID identify the same originating session, using the run's original seat/token:

```sh
node "<cross-debate-dir>/scripts/debate.mjs" code bind-session --run "<run>" --seat "<seat>" --session "<workflow-id>" --hook-session "<native-id>" --reason "<basis these are the same originating session>"
```

No per-use user approval is needed for this honor-based declaration. Binding is audited, requires the
same still-active worktree/candidate, and does not transfer ownership. Repeating an identical binding is
idempotent; a conflicting native binding is rejected while active. Run files, receipts and the original
review/resume IDs stay unchanged. Stop, reminders, baseline and observe recognize either identity.
Git caller checks use the bound native ID when present. Same raw IDs on different seats remain distinct.
Native-ID workflows need no binding. OpenCode/Cursor begin output announces this path; if the native ID
is unknown (Cursor, OpenCode 1.x, or no reminder was sent), the first denied commit supplies it and an exact binding command for the originating host.
Workflow-token checkpoint deferrals target the bound native session and its current prompt generation,
retaining the original workflow identity in audit metadata. A terminal finish/waiver advances both owner
baselines before removing the alias with active state. Never bind an unrelated concurrent session to clear a denial.

| Host | Shell Git gate | Stop/plan hooks | Observe passage | Explicit binding |
|---|---|---|---|---|
| Claude | Yes | Yes | Yes | Yes |
| Codex | Yes, trusted hooks | Yes, trusted hooks | Yes | Yes |
| OpenCode 2.2.1+ | Yes | Yes | Yes | Yes |
| OpenCode 1.x and older 2.x | Yes | No | CLI only | Yes |
| Antigravity (`agy`) | Yes, experimental | Yes, experimental | Yes | Yes |
| Cursor | Yes, experimental | No | CLI only | Yes |
| Any other agent (seat `other`) | No | No | CLI only | Not needed |

## Lost originating session

First restore the original host session if available. Binding declares two IDs for that same originating
session; it cannot transfer a candidate to a replacement session. Otherwise explicitly arrange recovery:

1. Inspect the old run and preserve every dirty tracked/untracked path in a named stash, for example
   `git stash push --include-untracked -m "lost-owner-recovery-<run>"`. Record the stash commit, inspect its
   contents, and verify `git status --porcelain` is empty. Preserve ignored work separately if it matters.
   Do not use reset/clean or drop the stash to clear the guard.
2. Honor the old run's restrictions. A running worker must complete or be reaped with `code wait --run <id>`;
   an awaiting verdict needs its verified verdict before closure. Reviewer failures retain their retry and
   explicit user-decision requirements. Use finish only for a valid completed review. Otherwise obtain the
   existing explicit user approval before `code waive --run <id> --reason "user approved: <actual instruction>"`.
   An awaiting-commit run at its clean base is abandoned without a receipt; an existing candidate commit
   can be waived only under the existing rules. Never fabricate a verdict, waiver approval or review pass.
3. After the old active run closes, begin using the replacement session's native ID. Apply the preserved
   stash by its recorded commit without dropping it, inspect the recovered tracked/untracked contents,
   commit and review the recovered changes. Keep the stash until restoration and review are verified.

These steps do not grant another automatic reviewer retry or authorize publication. An unrelated concurrent
session should use its own worktree; never use binding, an automatic waiver or DEBATE=off as a takeover path.

## Reviewer failure and recovery

A code finish with outcome `blocked` keeps the candidate active and can continue before round 3 with an amendment that changes the tree followed by `review --run <run>`; at round 3, `exhausted_with_blockers` requires an explicitly approved waiver to close.

One automatic retry is allowed per run across all rounds. A rate-limited failure spends that retry immediately, because the reviewer will not recover within the retry window: the run stops with the reset hint in its warnings and `--retry` is refused. Any further failure is a user-decision checkpoint, not a successful or warning-only finish. Report the failed stage, failure class, bounded/redacted diagnostics, and reset hint if supplied. Do not invent reset times or expose credentials. Read-only violations reject all output: investigate actual side effects and remediate before retrying or offering a replacement. Git state, secret scan, and lane-configuration preflight errors require repair, not a fallback model.

### Opt-in rate-limit fallback lanes

You can configure ordered fallback chains in `~/.config/cross-debate/config.json` (or under `$XDG_CONFIG_HOME/cross-debate/config.json`) via inline `fallbacks` on `lead`/`challenger`/lane entries, per lane under `fallbackLanes`, or per CLI under `fallbackByCli` (up to 5 global targets per key, each a named lane or inline `{ cli, model?, effort?|variant? }`). Run `setup doctor` to validate every configured fallback binding, flag same-CLI entries in `fallbackByCli`, and check isolated OpenCode model reachability.

- **Resolution precedence:** the first matching tier wins (replace, not append): (1) explicit `fallbackLanes[primaryLane]` (or inline `fallbacks` on that lane), (2) seat-base `fallbackLanes[seatBaseLane]` for `plan-main-<seat>` / `plan-debate-<seat>` when not manually overridden, (3) `fallbackByCli[cli]`, which applies regardless of lane name, model, manual `--main-lane` / `--debate-lane` / `--reviewer-lane` override, or direct `review --main <cli>` / `--debate <cli>` usage. Setting an entry to `[]` explicitly opts that key out and suppresses lower tiers. The optional `plan-judge` lane stays excluded from automatic failover.
- **Global-only bindings and CLI validation:** every target in `fallbackLanes` or `fallbackByCli` must resolve from global `config.json` and use a built-in read-only reviewer CLI (`claude`, `codex`, `opencode`, or `agy`). Project-local `.delegate/config.json` and `.cross-debate/config.json` files are ignored. A fallback targeting the same CLI is allowed (for example across independent providers in `opencode`), with self-lane loops stripped and a warning surfaced by `setup doctor`.
- **Strict trigger rules:** automatic failover runs only on a verified terminal `rate_limited` failure (`status: "failed"`, `signal: null`, no read-only violation). It never triggers on `read_only_violation`, `sandbox_denied`, `timeout`, `stalled`, `aborted`, `*_unavailable`, `bad_output`, `worker_died`, or preflight errors. Terminal structured error events in `events.jsonl` take precedence over stderr; when no terminal error event is emitted, a rate-limit match in the runner error or non-retry stderr also triggers failover. OpenCode and Antigravity rate-limit failover remain unverified against a live rate-limit trace.
- **No cross-round stickiness:** every round starts at the configured primary lane. When neither `fallbackLanes` nor `fallbackByCli` matches, no automatic switching happens. Rate-limit detection still reads terminal structured error events from the tail of `events.jsonl` globally, so events-only usage limits are classified as `rate_limited` even without configured fallbacks.
- **Exhaustion and privacy:** if every fallback in a chain hits `rate_limited`, the automatic retry is spent immediately and the run stops for user decision with all reported reset hints. Failover history and any reduced-diversity warning stay in local run artifacts and are never written into GitHub PR bodies or finished plan files.

After retry exhaustion, stop work and ask the user. Use the seat's available question tool, or a concise ordinary question if unavailable. Check configured lanes, CLI presence, authentication/health using non-mutating checks where supported; installed is not proof of service availability. Say when availability is uncertain. Offer another verified reviewer, self-review by the orchestrator, pause, or the original reviewer after recovery. Do not silently delegate or infer a choice from a generic earlier “proceed.”

If the user already explicitly authorized a specific conditional fallback, honor that exact choice once and audit the actual instruction. This is prior user consent, not permission to invent further fallbacks or reset the automatic retry budget.

On an explicit choice to resume, quote the actual instruction and use the originating seat/session:

```sh
node "<cross-debate-dir>/scripts/debate.mjs" plan resume --run "<run>" --seat "<seat>" --session "<session>" --reason "user authorized: <actual choice>" --detach
node "<cross-debate-dir>/scripts/debate.mjs" code resume --run "<run>" --seat "<seat>" --session "<session>" --reason "user authorized: <actual choice>" --detach
```

Claude uses background execution instead of `--detach`/`wait`, except `wait --max-wait 1s` to reap a task that ended without output; every other host uses detach/wait. Omit lane flags to retain the previous reviewer. Only after the user explicitly selects a replacement, add plan `--reviewer-lane <configured-lane>` or code `--main-lane <configured-lane>` / `--debate-lane <configured-lane>`. Overrides are per-run, not global config edits; code lanes must have global bindings because review clones do not carry project trust. Every reviewer must use a relay that offers `--read-only`. Default pinned lanes remain unchanged without an authorized override.

The code Stop hook lets Claude pause a turn without blocking when Claude Code's Stop payload lists the active run's non-detached `code review` or `code resume` shell task as `running` in `background_tasks` and the worker is alive or starting; the candidate stays open so verdict, failure recovery, and finish remain enforced once the task wakes the session. Without a matching running host task (including detached workers on Codex, older hosts, or dead workers), Stop blocks completion until the result is recorded. Do not launch a duplicate review or register a deferral merely because the background worker has not finished. If the worker has exited without recording a result, reap it with `wait --max-wait 1s` and follow the resulting failure/retry policy. After a review is recorded, the hook points to the required verdict or finish step.

Resume keeps all attempts and the same failed current-round snapshot; it grants exactly one attempt and leaves the automatic retry spent. A failed resumed attempt asks again. The three-round limit does not reset. A finished failure can resume only when its current round actually failed and exhausted retry, even if an earlier round succeeded. Old plan receipts are archived and invalidated, with a fresh receipt lifetime only after a new finish. Reopen the original thread for cross-session cases. Changed input needs an explicit recovery decision, never a covert retry-budget reset.

If the user chooses self-review, inspect the exact failed snapshot, write a separate report, and record it:

```sh
node "<cross-debate-dir>/scripts/debate.mjs" plan finish --run "<run>" --self-review "<report>" --reason "user authorized: <actual choice>"
node "<cross-debate-dir>/scripts/debate.mjs" code finish --run "<run>" --self-review "<report>" --reason "user authorized: <actual choice>"
```

Independent review remains failed; self-review cannot create a passed debate receipt. Code candidates stay active and require a separate explicit waiver before publication approval. Pausing requires no finish. Use code `defer` before asking if its Stop gate applies. Never fabricate the authorization quote.

Reports identify actual reviewer CLI/lane per attempt. Requested model and runtime-served model are distinct; unknown served models remain null, not inferred from lane aliases. Same-model coverage is labeled only when runtime metadata identifies both sides; a second process alone is not independent-model evidence.

## Observer acknowledgements

`code observe --cwd <dir> --seat <seat> --session <id> --reason <basis>` declares no outstanding
implementation changes of this session's own; without a baseline it covers the whole session. Make this
honor-based declaration from recorded actions, without per-use user approval. Active owners cannot use it.
It is separate from checkpoint deferrals and permits one Stop only at the same HEAD, branch, fingerprint
and prompt generation. Deferrals take priority; acknowledgement consumption precedes recursion handling.
Drift invalidates permanently, a new prompt prunes earlier generations, and reissuance replaces pending
acknowledgements. Snapshot read errors grant no exception. Session generation is re-read under the ledger
lock; this is not a transaction across session files or protection against external filesystem races.
Baselines, runs, receipts and publication approvals remain untouched. Every seat supports the CLI;
automatic passage applies only to hosts with a Stop gate (Claude, Codex, OpenCode 2.2.1+ and Antigravity). Older hooks ignore this optional ledger field.

## Dirty artifacts

Keep clean-worktree checks for review, finish, approval, and guarded publication. Inspect exact paths first. For expected generated files, and local-only files the user keeps uncommitted (e.g. `CLAUDE.md`, `AGENTS.md`), propose a narrow project `.gitignore` entry or local `.git/info/exclude`; for Python checks, `PYTHONDONTWRITEBYTECODE=1` can avoid bytecode. Do not globally ignore untracked files, stage junk, delete unknown files, or re-review an unchanged tree merely because a passed receipt coexists with artifacts. Report the receipt and dirty paths; remove only known task-created artifacts when authorized.

Receipts cover the parent repository tree and gitlinks. Candidate review warns about uncommitted edits inside submodules. With a registered baseline, Stop can accept a reviewed parent checkout while a submodule has uncommitted edits. Without a baseline, Stop checks each initialized submodule for uncommitted changes, including untracked files, and requires visible index entries before it accepts a clean checkout.

Untracked-file fingerprints use size and floored mtime as a cheap change detector; same-size edits with unchanged timestamps are outside this drift-guard threat model.

## Hooks and verification

Every adapter supplies their validated native caller identity for shell commit/amend checks. With the
Git gate enabled and a resolved active candidate, only its effective native owner can commit or amend.
When bound, the native alias is the Git identity; original IDs remain valid for lifecycle/recovery commands.
A denial names caller and workflow owner, supplies an exact binding command on the originating host when
unbound, and links the conditional lost-session recovery path. Helpers omitting caller identity retain
compatibility. Target cwd and literal git -C resolution, scope opt-outs and exact push/delete permits stay
unchanged. This guards workflow operations, not exclusive file access: files and staging remain shared.
Host-marked subagent shell events use the native session ID actually supplied; no parent ID is inferred.
Subagent reminders, SessionStart, Stop and plan events remain skipped. Native file writes, unsupported
shell wrappers and deliberately bypassed DEBATE_CHILD/automation environments are outside attribution
guarantees. Prefer separate worktrees when concurrent sessions implement changes.

Hooks are best-effort workflow guards, not a security boundary; the shell parser recognizes a limited set of command forms, not arbitrary scripts or aliases. Heredoc bodies (`<<`, `<<-`, including `$(cat <<'EOF' ... EOF)` commit messages) are prose, so apostrophes and the word `push` inside them are harmless; a bare-delimited body still has its `$(...)` and backquote substitutions analyzed, and a body fed to `bash`, `sh`, `zsh`, `dash`, or `ksh` is tokenized as commands, so a push inside either is still gated. Line continuations are joined and leading reserved words (`{`, `!`, `if`, `then`, `do`, …) skipped before the command word is read; a command word or Git subcommand produced by expansion (`$g push`, `git $p`) is denied because it cannot be classified. A heredoc still counts as a substitution for commit forms while a candidate is active.

Owner lifecycle checks precede baseline, receipt and promotion shortcuts. Pending review, dead-worker,
verdict, next-round and finish states remain with the owner; failed reviews require retry/user-decision
recovery. Owners cannot reset their baseline. New/open runs retain unchanged-checkout checkpoints.
Other sessions never receive instructions to reap, verdict, amend or finish the foreign run. Shared dirt
has unknown authorship: use observe only without own outstanding edits, otherwise a legitimate checkpoint
or a separate worktree. This remains true after an active owner closes its run.

The code Stop gate recognizes a promotion turn without a ledger write. A clean HEAD passes when it carries a passed/waived receipt by commit or by tree from the ledger of any worktree of the repository, or when every commit in `<session baseline>..HEAD` that is not on a remote-tracking ref is receipted (by commit or tree) or is a merge commit; published commits never appear in that list, so a pull, fast-forward, squash merge, or checkout of a published branch passes. Merge commits are trusted structurally: manual conflict edits inside one are not reviewed. A rebase that produced new trees still blocks, with a hint to register the promoted HEAD through `baseline --base "<HEAD>" --reason "promotion: ..."`; receipts match by commit or tree and ignore the base. Stop skips promotion checks when the checkout matches its baseline. For a moved HEAD, it checks worktree registrations and reads the ledgers of the current repository. It repeats the check on each Stop until `baseline` records the promotion. Codex skips new or changed hook definitions until trusted; the installer trusts its own through the Codex app-server and `setup doctor` reports their trust, with `/hooks` as the fallback. Headless runs are not proof of interactive TUI behavior.

Codex, OpenCode and Antigravity plan-mode Stop passes when the final message has no `<proposed_plan>`; the hook cannot verify a plan that was not emitted in that form.

On OpenCode the plan and code gates run when a session goes idle. A blocked session continues once per user prompt with the gate's reason as a message; if it goes idle again without fixing the problem, it stops. Turns the user stopped, failed turns, sessions waiting for a subagent, and subagent sessions are not gated. Headless `opencode run` sessions are gated like interactive ones. The gates check the session's own directory, so edits made after changing into another worktree are not seen at idle; the Git gate still follows the shell into that worktree.

On Antigravity the hooks fire on `agy`'s Stop event, with the same limit of one continuation per user prompt. Failed or cancelled turns, turns waiting for a subagent, and subagent conversations are not gated. Other background commands do not hold the gates back. `agy` does not report plan mode to hooks, so a prompt counts as plan mode when it starts with `/plan`, which `--mode plan` adds by itself. If you enter plan mode another way and the prompt lacks that prefix, the plan gate does not run and the session gets the code reminder. The final message and the start of a new prompt are read from the conversation transcript; if it cannot be read, no reminder is sent and the plan gate passes, while the code gate still runs.

Read-only violations reject output; absent or null tripwire reports remain accepted with a warning, except Codex coverage is recorded as `sandbox` when no explicit tripwire result exists. Code reviewers are launched by the `review` backend.

Every Codex reviewer launch, including plan reviews and judges, passes `--ignore-user-config` and
`-c project_doc_max_bytes=0`. Project `AGENTS.md`, overrides and fallback filenames are not loaded automatically;
user-level instructions in `CODEX_HOME` still load, and reviewers can still read files through tools.
The flags are sent on every attempt, including retries and resumed sessions. Code reviews retain
checkout quarantine and standards supplied from the base commit. Plan reviews use the project directory
without quarantine; put required project guidance in the review input.

### Web lookup

Reviewers may check outside facts, such as a library's behaviour or a standard, online. They can also read any file your
account can, so text planted in someone else's pull request could try to make one send a file to a URL. Reviews of
GitHub pull requests therefore cannot open pages.

| Reviewer | Plans, judges and local code reviews | GitHub pull requests | `webLookup: false` |
|---|---|---|---|
| Claude | WebSearch and WebFetch | WebSearch | no web tools |
| Codex | the CLI's default search, from OpenAI's cached index | the same, pinned to the cached index | no web search |
| OpenCode | search and page fetches | search; page fetches, the shell and edits are denied | search is denied too |
| Antigravity | search | search | search; `agy` 1.6.1 cannot turn it off |

A local review counts as your own code. If you checked out someone else's branch, set `DEBATE_WEB_LOOKUP=0` for it.
Queries go to the reviewer's search provider. Reviewers never install packages or call APIs for a test; they name the
check in the finding, and your agent runs it.

On pull requests and with web lookup off, OpenCode reviewers also lose their shell and file edits. The shell has no
sandbox, so `curl` would still work, and a subagent could otherwise write files anywhere your account can. OpenCode 1.x
reviewers are not isolated: if your own config gives the `plan` agent a `"*": "allow"` rule, that rule can still win, so
use 2.x to review other people's pull requests.

### OpenCode isolation

Every OpenCode 2.x reviewer launch (plan, judge and code reviews) runs isolated (`--standalone` with a private
config root). A provider defined by a plugin (for example `agent-platform`) disappears with the rest, so list its
absolute path under `opencodeKeepPlugins` in `~/.config/cross-debate/config.json`; the runner copies each file into
the isolated root.
Only readable `.js` and `.ts` files load, each copied on its own, so a plugin that imports sibling files will not
load. `setup doctor` lists the models an isolated server reaches with those plugins (`opencode models
--standalone`, no reviewer launch) and fails each OpenCode lane whose model is missing, or a saved list the runner
would refuse. On 1.x, where `--standalone` isolation is unavailable, doctor warns that reviewers are not isolated. When
`opencode --version` cannot be read, reviewers still request isolation; the runner probes again and refuses it on 1.x.

### Antigravity reviewers

An `agy` reviewer may read files. Deny rules block edits, commands, URLs and MCP tools, for its subagents too.
`agy` 1.6.1 has no rule that blocks its web search or image generation ([Web lookup](#web-lookup)).
It keeps its own config and conversations in `agy-home` under `DEBATE_HOME`, so your `~/.gemini` hooks, MCP servers,
skills and `GEMINI.md` do not load. Your Antigravity sign-in still applies on macOS, where it lives in the
keychain; Linux is untested. Later plan rounds resume the reviewer's
conversation from that directory.

`agy` always starts hooks, MCP servers and plugins it finds in a repository's `.agents`, `.agent`, `_agents` or `_agent`
directory, and has no setting to stop that. Plan reviews and judges run in your real checkout, so they refuse to
launch `agy` when one of those directories, from the working directory up to the repository root, contains `hooks.json`,
`mcp_config.json` or `plugins`. `setup doctor` warns about it. Use another reviewer for plans there. Code reviews still
work, because their disposable checkout has those directories removed.

Review child processes set `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` so Claude reviewers do not add advisor calls
inside a cross-debate pass. This covers plan reviews, judges, and code/PR reviews, including retries. The
parent process and saved Claude advisor preference are unchanged.

The offline suite exercises every host adapter, lifecycle gates, scope transitions, failure/resume state, and one-use publication approval without model calls. Real interactive validation needs the user: launch the agent, confirm hooks are trusted (`/hooks` in Codex if doctor warns), exercise a plan decision, deny then approve a manual escalation, and verify the hook events in the resulting transcript. Scripted auto-approval cannot verify human prompts. Record unperformed checks as pending, not passed.

## Hosts

| Host | Hook events | Plan gate | Code Stop gate | Git commit/push gate |
|---|---|---|---|---|
| Claude Code | SessionStart, UserPromptSubmit, PreToolUse (Bash, ExitPlanMode), Stop | ExitPlanMode | yes | yes |
| Codex | SessionStart, UserPromptSubmit, PreToolUse (Bash), Stop | final `proposed_plan` at Stop | yes | yes |
| Cursor (experimental) | beforeShellExecution | manual use only | no | yes |
| OpenCode 2.2.1+ | a generated plugin: the `prompt`, `context` and `experimental.idle` session hooks; the tool hook names the session and the shell's `create.before` hook gates the directory the command runs in | final `proposed_plan` at idle, for the `plan` agent | yes | yes |
| Antigravity `agy` (experimental) | SessionStart, PreInvocation, PreToolUse (`run_command`), Stop | final `proposed_plan` at Stop, for `/plan` prompts | yes | yes |
| OpenCode 1.x and 2.x builds without session hooks | the same plugin on 2.x; `tool.execute.before` on 1.x | manual use only | no | yes |
| Any other agent that reads `~/.agents/skills` (seat `other`) | none | manual use only | no | no |

`setup hooks --agent <host>` prints the exact entries; `setup doctor` reports which are installed. The OpenCode plugin uses the 2.x plugin API (`shell` tool) unless `opencode --version` reports 1.x, which gets the 1.x API (`bash` tool); doctor warns when the installed plugin's API does not match the installed OpenCode, because OpenCode then never loads the gate. It also warns when the plugin predates the plan and code gates, or when the installed OpenCode is older than 2.2.1. Every hook runs `debate.mjs hook <host> <event>`, exits 0 on internal errors (fail open), and passes unmapped events through. Claude reminds only in plan mode or while it owns an active candidate; Codex, OpenCode and Antigravity receive a plan or code instruction on every prompt. Antigravity reads the shared `~/.agents/skills` directory, so the installer adds its hooks but no skill link.

On OpenCode 2.2.1+ and Antigravity, use the session ID from the reminder in your instructions. No reminder is sent on Cursor, on older OpenCode versions, to agents with the seat `other`, or in opted-out repositories. There, invoke the plan and code workflows yourself with your seat, and use the actual host session ID if available and valid, or choose a unique token for this task, such as `review-20261002-task`. A valid ID has 1–128 characters, starts with a letter or number, and contains only ASCII letters, numbers, `.`, `_`, `:` or `-`. For a manual code token, bind it to the native ID with `code bind-session` as described in [Session identities](#session-identities); the first denied commit reveals an unknown native ID. Reuse the original workflow value for every `--session` in the task's plan and code commands, including `baseline`, `defer` and `resume`; resume requires the original seat and session. Outside automatic scope, Claude and Codex can also choose a token for an explicit review when no native session ID is available.

### Desktop apps

T3 Code and Orca start the real CLIs with your own settings, so the hooks above run there too. `lib/apps.mjs` lists where
an app differs from a terminal:

| App | Plans | Commits and pushes | Not gated |
|---|---|---|---|
| T3 Code | Users cannot turn on plan mode, so their threads have no plan gate; a thread an agent starts in plan mode is gated as usual. Claude threads get a reminder with every prompt; Codex threads get none, because T3 does not tell Codex hooks that they run in T3. | As in a terminal. In Claude and Codex threads, `pull_request_create` is also denied until its branch is published. | `pull_request_create` in OpenCode and Antigravity threads; Antigravity threads as a whole, because T3 gives them their own profile without our hooks |
| Orca (experimental) | As in a terminal, with `/plan` in Claude and Codex chats | As in a terminal | Sessions under an extra Codex account, which has its own `CODEX_HOME` |

In T3 Code, cross-review every plan before you present it for approval, whether or not a reminder appeared.

`pull_request_create` pushes the thread's branch itself. The hook allows it when the local branch and its
remote-tracking branch are the same commit, so the tool has nothing new to push. Otherwise get approval, run the push from
`code approve-push`, and call the tool again. It is also denied on a detached HEAD, when the remote is unclear (set
`remote.pushDefault`), with `private: true` (which pushes to another repository), and with the `environmentId` of another
machine. Uncommitted files do not matter, because the tool never commits.

Buttons in an app's own window, such as push or create pull request, are the user's own actions. No hook sees them.

## Removal

If you need automatic reviews off before removing the hooks, run `npx --yes cross-debate scope disable --cwd "/path/to/project"` for each clone. If a candidate is active, finish it or explicitly waive it before disabling. Linked worktrees share the opt-out.

Then close your agent sessions and remove the following entries in your editor. Preserve unrelated settings; do not restore a whole old settings backup over newer edits.

| Location (default) | Remove |
|---|---|
| `~/.claude/settings.json` | Hook commands ending in `debate.mjs" hook claude <event>`, and `permissions.allow` entries for this skill's `scripts/debate.mjs` |
| `~/.codex/hooks.json` | Hook commands ending in `debate.mjs" hook codex <event>` |
| `~/.cursor/hooks.json` | Hook commands ending in `debate.mjs" hook cursor <event>` |
| `~/.gemini/config/hooks.json` | The `cross-debate` entry |
| `~/.config/opencode/plugins/debate.js` | This generated file, after checking its `Generated by` header points to this skill |
| Each host's `skills/cross-debate` registration | The skill directory or symlink; remove a symlink itself, not its source checkout |
| `~/.agents/skills/cross-debate` | The copied skill, after removing hooks and other registrations |

Custom `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `XDG_CONFIG_HOME` change those locations. If upgrading left a `skills/debate` compatibility directory, remove it only after checking no other host still uses it. In Codex's `config.toml`, remove this skill's state path from `sandbox_workspace_write.writable_roots` if nothing else uses it; leave other roots and the shared `features.hooks` setting intact.

Remove `~/.config/cross-debate/config.json` (or `$XDG_CONFIG_HOME/cross-debate/config.json`) if you no longer need reviewer configuration. Keep `~/.local/share/debate` (or `DEBATE_HOME`) and `~/.cache/debate-review` if you want review history, Antigravity reviewer conversations and installer backups; deleting them is optional. Restart the agent after removal.
