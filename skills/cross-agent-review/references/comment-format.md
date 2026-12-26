# What gets posted

One review run per head sha, posted as a GitHub `COMMENT` review. It never approves or requests changes on
the author's behalf. Inline comments
anchor to `line_start` through `line_end` on the new side of the diff.

## Levels

Severity is shown on the PR as a level, computed by the script from the contract's fields:

| Level | Meaning | Alert |
| --- | --- | --- |
| P0 | blocking on the security axis | `[!CAUTION]` (red) |
| P1 | any other blocking finding | `[!WARNING]` (yellow) |
| P2 | non-blocking | `[!NOTE]` (blue) |

GitHub renders those alert blockquotes with colour; anything else shows a plain quote, which still reads.

## Review body

```
<!-- debate-review head=<sha> main=<implementer> debate=<implementer> agreed=<n> contested=<m> p0=<a> p1=<b> p2=<c> -->
| Level | Count |
| --- | ---: |
| P0 | <a> |
| P1 | <b> |
| P2 | <c> |
| contested | <m> |

**debate-review** on `<sha7>`, main `<implementer>`, second `<implementer>`.

<final.summary>
```

With one reviewer the marker says `debate=none`, the line above the summary names only that reviewer, and contested is always 0.
The summary is left out when it may describe a finding that is not shown, because it was not confirmed or was below
the confidence limit.

## Inline comment

````
<!-- debate-review:<id> status=<agreed|contested> severity=<blocking|non-blocking> level=<P0|P1|P2> -->
> [!CAUTION | WARNING | NOTE]
> **<level>, agreed by both reviewers.** <claim>

<evidence>

Suggested: <recommendation>

```suggestion
<suggestion, only when gated in>
```

_<debate_note>_
````

A contested finding's first line reads `**<level>, contested. The second reviewer disagreed; the
main reviewer holds it, reasons below.** <claim>`. With one reviewer it is `**<level>.** <claim>`.

The `suggestion` block appears only on agreed findings that the debate reviewer confirmed (or `D*`
findings), when the final stage kept the original file and lines and the anchor covers exactly those
lines. Its fence is longer than any backtick run inside, so the content cannot close it early.

## Why the HTML markers

- Follow-up tools (for example the optional `babysit-pr` skill) find these threads by the `<!-- debate-review`
  marker, not by a `[bot]` author. The review is posted from the user's own account, so there is no bot author.
- `head=<sha>` lets a re-run detect that this push already has a review and skip it (or `--force`).
