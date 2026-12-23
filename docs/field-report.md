# Recorded review outcomes

The December 13, 2026 snapshot covers **536 plan and code runs with detailed records**.
The workflow tables exclude 730 runs with summary data only. The report counts 46 standalone reviews separately.

We froze 585 metadata files at 05:19:45 UTC. In addition to the current history and standalone cache,
we included the September 30 cleanup archive and the October 3 snapshot’s workflow history, in that order.
The private files and their SHA-256 inventory stay outside the repository.

[Aggregate JSON snapshot](field-report.json) · [Regeneration procedure](https://github.com/ahmed-hassan19/cross-agent-review/blob/main/CONTRIBUTING.md#regenerating-the-field-report)

Dataset start range (UTC): 2026-09-10T20:03:38.098Z to 2026-12-13T05:16:22.439Z; 1312 recorded starts.

One maintainer's changing workflows. These are recorded outcomes, not a benchmark against another method.

## Source coverage

| Selected source | Records |
| --- | --- |
| currentRaw | 300 |
| archiveRaw | 236 |
| currentStatsOnly | 730 |
| archiveStatsOnly | 0 |
| standalone | 46 |

585 metadata files read; 536 valid raw records, 1676 valid stats rows, 46 valid standalone records before reconciliation.

0 duplicate raw records; 421 duplicate stats rows; 525 stats records replaced by raw records; 3107 audit rows excluded.

0 malformed and 0 unsupported records; 0 symlinks skipped.

Stats-only coverage: 730 runs (plan: 223; code: 507). These lack raw finding joins and are excluded from the workflow tables.

## Workflow occurrences

| Metric | Plan | Code |
| --- | --- | --- |
| Raw workflow runs | 152 | 384 |
| Runs with verdicts | 139 | 355 |
| Rounds / runs with rounds | 295 / 152 | 532 / 369 |
| Attempts / failures | 328 / 46 | 609 / 93 |
| Runs with attempts | 152 | 369 |
| Runs with failed attempts | 27 | 67 |
| Finding occurrences / adjudicated | 1574 / 1534 | 1546 / 1546 |
| Confirm / modify / discard | 1260 / 221 / 53 | 1229 / 80 / 237 |
| Runs with findings / adjudicated findings | 139 / 137 | 214 / 214 |
| Runs with confirm / modify / discard | 132 / 90 / 35 | 198 / 33 / 75 |
| Runs with accepted findings | 136 | 199 |
| Accepted blocking occurrences / runs | 286 / 71 | 360 / 87 |
| Recorded fixed occurrences / runs | 0 / 0 | 722 / 124 |
| Recorded blocking fixes / runs | 0 / 0 | 289 / 73 |
| Backend-agreed occurrences discarded / runs | 0 / 0 | 199 / 61 |
| Unadjudicated findings / unmatched verdicts | 40 / 0 | 0 / 0 |
| Runs with unadjudicated findings / unmatched verdicts | 4 / 0 | 0 / 0 |

## Rates and measured changes

| Measure | Plan | Code |
| --- | --- | --- |
| Passed or completed outcome | 135 of 152 (89%) | 297 of 384 (77%) |
| Runs with verdicts that accepted findings | 136 of 139 (98%) | 199 of 355 (56%) |
| Runs with verdicts that accepted blocking findings | 71 of 139 (51%) | 87 of 355 (25%) |
| Runs with verdicts that fixed blocking findings | not recorded | 73 of 355 (21%) |
| Adjudicated findings accepted (confirm or modify) | 1481 of 1534 (97%) | 1309 of 1546 (85%) |
| Adjudicated findings discarded | 53 of 1534 (3%) | 237 of 1546 (15%) |
| Accepted findings marked fixed | not recorded | 722 of 1309 (55%) |
| Accepted blocking findings marked fixed | not recorded | 289 of 360 (80%) |
| Reviewer rating, first → last round (median) | 6 → 8 | n/a |
| Multi-round runs whose rating improved / unchanged / declined | 78% / 21% / 1% of 97 | n/a |
| Multi-round runs rated 8+, first → last round | 18% → 76% of 97 | n/a |

Rates use the counts above; denominators are shown in each cell. Ratings are the reviewers' combined score (the lower of the two) for the plan text each round reviewed. A later round reviews the revised plan, so a rise reflects revisions made after review, scored by reviewers who saw the earlier round; it is not an independent quality measure. Runs with fewer than two rated rounds are excluded from rating rows. Plan change prose is not a recorded fix, so plan fix rates are not recorded.

plan: recorded statuses: running: 1; awaiting_verdict: 4; stopped: 5; review_failed: 1; finished: 141. Recorded outcomes: completed: 135; failed: 6; missing: 11.

plan: review states: failed: 13; unfinished: 5; changedAfterReview: 119; finishedWithVerdict: 15. Attempt states: running: 1; completed: 281; failed: 46.

code: recorded statuses: running: 1; stopped: 1; finished: 382. Recorded outcomes: passed: 297; failed: 1; waived: 80; changed_after_review: 2; missing: 2; other: 2.

code: review states: failed: 2; waived: 82; unfinished: 1; changedAfterReview: 40; finishedWithVerdict: 259. Attempt states: running: 1; completed: 515; failed: 93.

Each occurrence is identified by (runId, round, findingId) internally. Verdicts join only to findings in the same round. Confirm/modify counts as accepted; blocking uses that finding's recorded severity. Fixes require an accepted verdict with fixed=true. Plan change prose is not a recorded fix. Occurrences can repeat a bug across rounds; these are not unique bugs or semantic deduplication.

A finished/completed label alone does not establish successful review. Failed, waived, unfinished, blocked, and changed-after-review records remain separate. Finished-with-verdict is a coverage category, not a quality judgment.

## Time and usage coverage

| Measurement | Recorded / eligible | Missing | Total | Median |
| --- | --- | --- | --- | --- |
| plan: recorded attempt seconds | 325 / 328 | 3 | 128830 | 323 |
| plan: wall elapsed seconds | 141 / 152 | 11 | 327492.367 | 891.26 |
| code: recorded attempt seconds | 605 / 609 | 4 | 292331 | 385 |
| code: wall elapsed seconds | 382 / 384 | 2 | 953231.614 | 484.2 |
| standalone: recorded stage seconds | 107 / 107 | 0 | 20149 | 127 |
| standalone: wall elapsed seconds | 42 / 46 | 4 | 20715.401 | 478.2755 |

Attempt time is the recorded attempt.seconds field; its measurement differs across workflow versions. Wall elapsed time is finishedAt minus createdAt/startedAt and can include waiting and interruptions. These are not interchangeable. Missing or invalid values are excluded, not zero-filled.

| Measurement | Recorded / eligible | Missing | Total | Median |
| --- | --- | --- | --- | --- |
| plan: provider-reported inputTokens | 489 / 617 | 128 | 253901656 | 377411 |
| plan: provider-reported outputTokens | 489 / 617 | 128 | 3779721 | 4536 |
| plan: provider-reported cacheReadTokens | 489 / 617 | 128 | 223280211 | 321792 |
| plan: provider-reported cacheWriteTokens | 489 / 617 | 128 | 9304667 | 0 |
| plan: provider-reported costUsd | 245 / 617 | 372 | 483.6199 | 1.4887 |
| code: provider-reported inputTokens | 1229 / 1541 | 312 | 639115989 | 317743 |
| code: provider-reported outputTokens | 1229 / 1541 | 312 | 9431943 | 4436 |
| code: provider-reported cacheReadTokens | 1229 / 1541 | 312 | 564741636 | 262528 |
| code: provider-reported cacheWriteTokens | 1229 / 1541 | 312 | 22488226 | 0 |
| code: provider-reported costUsd | 604 / 1541 | 937 | 741.5037 | 0.9519 |

Usage denominators are recorded agent entries, not every possible provider call. Cost is provider-reported USD coverage, not total spend or ROI. Cache fields are already represented in provider input accounting where applicable; do not add them to input totals. No model rankings, causal comparisons, or time-saved claims are made.

| Measurement | Recorded / eligible | Missing | Total | Median |
| --- | --- | --- | --- | --- |
| plan: orchestrator inputTokens (non-additive) | 137 / 152 | 15 | 476156882 | 2404610 |
| plan: orchestrator outputTokens (non-additive) | 137 / 152 | 15 | 2370736 | 12575 |
| code: orchestrator inputTokens (non-additive) | 331 / 384 | 53 | 1920232733 | 2662719 |
| code: orchestrator outputTokens (non-additive) | 331 / 384 | 53 | 5800890 | 6428 |

Orchestrator tokens cover transcript windows and may overlap other work. They remain separate and must not be added to reviewer totals.

## Standalone cache coverage

46 records: 22 local and 24 PR reviews. 37 contain both main and debate stages; 37 contain a rendered review; 42 have a finished timestamp. A timestamp is also written on failure and does not prove success or posting.

125 source finding occurrences. Final backend dispositions: agreed: 112; contested: 6; withdrawn: 1. Orchestrator verdicts: 0. These records do not establish accepted fixes. Provider usage is not recorded in this metadata schema.

## Cohorts and limitations

Workflow input is `runs/*/run.json` plus `stats.jsonl`. Explicit archives also allow `stats.jsonl.bak`. Raw wins over stats, current sources win over archives within each class, later archive arguments win archive ties, stats.jsonl wins over its backup, and the last row within a file wins. Audit events, sessions, receipts, and nested code backend files are not additional runs.

Standalone input is limited to `<owner>__<repo>/<pr>/<sha12>/run.json` and `local/<repo>/<branch>/<sha12>/run.json`. clones/, arbitrary deeper files, symlinks, and custom --out-dir locations outside these layouts are excluded. Cached paths can overwrite earlier executions; absence of metadata does not prove no review occurred.

Only explicitly supplied archives are included. Private source records, prompts, narratives, identities, and paths are excluded from public output. Computation is reproducible locally from frozen metadata; readers cannot independently audit the private source records. Record the inventory cutoff beside a published snapshot.

[Regeneration and private snapshot procedure](https://github.com/ahmed-hassan19/cross-agent-review/blob/main/CONTRIBUTING.md#regenerating-the-field-report).
