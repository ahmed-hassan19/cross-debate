# Recorded review outcomes

This snapshot covers reviews that started from September 10 to December 21, 2026: **646 plan and code runs with detailed
records**. The workflow tables exclude 730 runs with summary data only. The report counts 47 standalone reviews separately.

We froze 1,011 metadata files on December 22 at 21:43:02 UTC. In addition to the current history and standalone cache,
we included three archives, in this order: the September 30 cleanup, the October 3 snapshot's workflow history and the
December 13 snapshot. The private files and their SHA-256 inventory stay outside the repository.

[Aggregate JSON snapshot](field-report.json) · [Regeneration procedure](https://github.com/ahmed-hassan19/cross-agent-review/blob/main/CONTRIBUTING.md#regenerating-the-field-report)

Dataset start range (UTC): 2026-09-10T20:03:38.098Z to 2026-12-21T23:43:03.252Z; 1423 recorded starts.

Reviews that started at or after 2026-12-22T00:00:00.000Z are left out: 14.

One maintainer's changing workflows. These are recorded outcomes, not a benchmark against another method.

## Source coverage

| Selected source | Records |
| --- | --- |
| currentRaw | 410 |
| archiveRaw | 236 |
| currentStatsOnly | 730 |
| archiveStatsOnly | 0 |
| standalone | 47 |

1011 metadata files read; 960 valid raw records, 3257 valid stats rows, 47 valid standalone records before reconciliation.

300 duplicate raw records; 1878 duplicate stats rows; 649 stats records replaced by raw records; 6131 audit rows excluded.

0 malformed and 0 unsupported records; 0 symlinks skipped.

Stats-only coverage: 730 runs (plan: 223; code: 507). These lack raw finding joins and are excluded from the workflow tables.

## Workflow occurrences

| Metric | Plan | Code |
| --- | --- | --- |
| Raw workflow runs | 166 | 480 |
| Runs with verdicts | 152 | 438 |
| Rounds / runs with rounds | 329 / 166 | 655 / 455 |
| Attempts / failures | 365 / 51 | 758 / 122 |
| Runs with attempts | 166 | 455 |
| Runs with failed attempts | 30 | 94 |
| Finding occurrences / adjudicated | 1770 / 1730 | 1895 / 1895 |
| Confirm / modify / discard | 1423 / 248 / 59 | 1519 / 114 / 262 |
| Runs with findings / adjudicated findings | 152 / 150 | 270 / 270 |
| Runs with confirm / modify / discard | 145 / 100 / 39 | 251 / 47 / 87 |
| Runs with accepted findings | 149 | 254 |
| Accepted blocking occurrences / runs | 326 / 83 | 429 / 105 |
| Recorded fixed occurrences / runs | 0 / 0 | 859 / 164 |
| Recorded blocking fixes / runs | 0 / 0 | 326 / 86 |
| Backend-agreed occurrences discarded / runs | 0 / 0 | 214 / 69 |
| Unadjudicated findings / unmatched verdicts | 40 / 0 | 0 / 0 |
| Runs with unadjudicated findings / unmatched verdicts | 4 / 0 | 0 / 0 |

## Rates and measured changes

| Measure | Plan | Code |
| --- | --- | --- |
| Passed or completed outcome | 147 of 166 (89%) | 371 of 480 (77%) |
| Runs with verdicts that accepted findings | 149 of 152 (98%) | 254 of 438 (58%) |
| Runs with verdicts that accepted blocking findings | 83 of 152 (55%) | 105 of 438 (24%) |
| Runs with verdicts that fixed blocking findings | not recorded | 86 of 438 (20%) |
| Adjudicated findings accepted (confirm or modify) | 1671 of 1730 (97%) | 1633 of 1895 (86%) |
| Adjudicated findings discarded | 59 of 1730 (3%) | 262 of 1895 (14%) |
| Accepted findings marked fixed | not recorded | 859 of 1633 (53%) |
| Accepted blocking findings marked fixed | not recorded | 326 of 429 (76%) |
| Reviewer rating, first → last round (median) | 6 → 8 | n/a |
| Multi-round runs whose rating improved / unchanged / declined | 80% / 19% / 1% of 108 | n/a |
| Multi-round runs rated 8+, first → last round | 16% → 76% of 108 | n/a |
| Accepted blocking findings, each problem once per round | 263 | n/a |
| Runs with verdicts that accepted one of those | 83 of 152 (55%) | n/a |
| First-round accepted findings with a recorded plan change, each problem once | 791 | n/a |

Rates use the counts above; denominators are shown in each cell. Ratings are the reviewers' combined score (the lower of the two) for the plan text each round reviewed. A later round reviews the revised plan, so a rise reflects revisions made after review, scored by reviewers who saw the earlier round; it is not an independent quality measure. Runs with fewer than two rated rounds are excluded from rating rows. Plan change prose is not a recorded fix, so plan fix rates are not recorded.

Plan reviewers report separately, so one problem can be recorded twice. The last three rows leave out 237 second copies, identified by reading them. Code reviewers merge their findings, so those rows do not apply to code. A problem that comes back in a later round still counts again.

plan: recorded statuses: running: 1; awaiting_verdict: 4; stopped: 4; review_failed: 1; finished: 156. Recorded outcomes: completed: 147; failed: 9; missing: 10.

plan: review states: failed: 15; unfinished: 5; changedAfterReview: 131; finishedWithVerdict: 15. Attempt states: running: 1; completed: 313; failed: 51.

code: recorded statuses: new: 1; running: 1; finished: 478. Recorded outcomes: passed: 371; failed: 1; waived: 99; changed_after_review: 2; missing: 2; other: 5.

code: review states: failed: 1; waived: 104; unfinished: 2; changedAfterReview: 62; finishedWithVerdict: 311. Attempt states: running: 1; completed: 635; failed: 122.

Each occurrence is identified by (runId, round, findingId) internally. Verdicts join only to findings in the same round. Confirm/modify counts as accepted; blocking uses that finding's recorded severity. Fixes require an accepted verdict with fixed=true. Plans have no fixed flag; their verdicts describe the change made to the plan, which is not counted as a fix. Occurrences can repeat a bug across rounds; these are not unique bugs or semantic deduplication.

A finished/completed label alone does not establish successful review. Failed, waived, unfinished, blocked, and changed-after-review records remain separate. Finished-with-verdict is a coverage category, not a quality judgment.

## Time and usage coverage

| Measurement | Recorded / eligible | Missing | Total | Median |
| --- | --- | --- | --- | --- |
| plan: recorded attempt seconds | 362 / 365 | 3 | 147163 | 326 |
| plan: wall elapsed seconds | 156 / 166 | 10 | 347132.914 | 924.2165 |
| code: recorded attempt seconds | 754 / 758 | 4 | 353349 | 377 |
| code: wall elapsed seconds | 478 / 480 | 2 | 1364319.841 | 476.89 |
| standalone: recorded stage seconds | 110 / 110 | 0 | 20820 | 127 |
| standalone: wall elapsed seconds | 43 / 47 | 4 | 21387.162 | 492.989 |

Attempt time is the recorded attempt.seconds field; its measurement differs across workflow versions. Wall elapsed time is finishedAt minus createdAt/startedAt and can include waiting and interruptions. These are not interchangeable. Missing or invalid values are excluded, not zero-filled.

| Measurement | Recorded / eligible | Missing | Total | Median |
| --- | --- | --- | --- | --- |
| plan: provider-reported inputTokens | 564 / 704 | 140 | 358008657 | 405476.5 |
| plan: provider-reported outputTokens | 564 / 704 | 140 | 5029490 | 4864.5 |
| plan: provider-reported cacheReadTokens | 564 / 704 | 140 | 288750465 | 339860 |
| plan: provider-reported cacheWriteTokens | 564 / 704 | 140 | 13182437 | 0 |
| plan: provider-reported costUsd | 296 / 704 | 408 | 695.5921 | 1.7227 |
| code: provider-reported inputTokens | 1558 / 1950 | 392 | 880516920 | 340502 |
| code: provider-reported outputTokens | 1558 / 1950 | 392 | 11528955 | 3986 |
| code: provider-reported cacheReadTokens | 1558 / 1950 | 392 | 708107926 | 248029.5 |
| code: provider-reported cacheWriteTokens | 1558 / 1950 | 392 | 29365006 | 0 |
| code: provider-reported costUsd | 778 / 1950 | 1172 | 1157.5836 | 1.0688 |

Usage denominators are recorded agent entries, not every possible provider call. Cost is provider-reported USD coverage, not total spend or ROI. Cache fields are already represented in provider input accounting where applicable; do not add them to input totals. No model rankings, causal comparisons, or time-saved claims are made.

| Measurement | Recorded / eligible | Missing | Total | Median |
| --- | --- | --- | --- | --- |
| plan: orchestrator inputTokens (non-additive) | 152 / 166 | 14 | 535838215 | 2593710.5 |
| plan: orchestrator outputTokens (non-additive) | 152 / 166 | 14 | 2691522 | 13583.5 |
| code: orchestrator inputTokens (non-additive) | 402 / 480 | 78 | 2222064863 | 2592893 |
| code: orchestrator outputTokens (non-additive) | 402 / 480 | 78 | 6766271 | 6269 |

Orchestrator tokens cover transcript windows and may overlap other work. They remain separate and must not be added to reviewer totals.

## Standalone cache coverage

47 records: 23 local and 24 PR reviews. 38 contain both main and debate stages; 38 contain a rendered review; 43 have a finished timestamp. A timestamp is also written on failure and does not prove success or posting.

126 source finding occurrences. Final backend dispositions: agreed: 112; contested: 6; withdrawn: 2. Orchestrator verdicts: 0. These records do not establish accepted fixes. Provider usage is not recorded in this metadata schema.

## Cohorts and limitations

Workflow input is `runs/*/run.json` plus `stats.jsonl`. Explicit archives also allow `stats.jsonl.bak`. Raw wins over stats, current sources win over archives within each class, later archive arguments win archive ties, stats.jsonl wins over its backup, and the last row within a file wins. Audit events, sessions, receipts, and nested code backend files are not additional runs.

Standalone input is limited to `<owner>__<repo>/<pr>/<sha12>/run.json` and `local/<repo>/<branch>/<sha12>/run.json`. clones/, arbitrary deeper files, symlinks, and custom --out-dir locations outside these layouts are excluded. Cached paths can overwrite earlier executions; absence of metadata does not prove no review occurred.

Only explicitly supplied archives are included. Private source records, prompts, narratives, identities, and paths are excluded from public output. Computation is reproducible locally from frozen metadata; readers cannot independently audit the private source records. Record the inventory cutoff beside a published snapshot.

[Regeneration and private snapshot procedure](https://github.com/ahmed-hassan19/cross-agent-review/blob/main/CONTRIBUTING.md#regenerating-the-field-report).
