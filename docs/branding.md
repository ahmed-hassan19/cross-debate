# Visual assets

| Asset | Shows |
|---|---|
| [hero.svg](assets/hero.svg) | Three rubber ducks in a row: two reviewers and the agent that decides |
| [review.svg](assets/review.svg) | One example review, claim by claim |
| [results.svg](assets/results.svg) | Totals from the [field report](field-report.md) |
| [settings.svg](assets/settings.svg) | The settings screen |

The ducks appear in the banner only.

The numbers in `results.svg` are drawn shapes, not text. When the field report changes, redraw the card, then update its alt
text and footnote in the README. A test compares the README with [the report's data](field-report.json), but it can't read the
card, so compare the card with its alt text by eye.

The lettering uses [Titan One](https://fonts.google.com/specimen/Titan+One) and
[Nunito](https://fonts.google.com/specimen/Nunito), both under the
[SIL Open Font License 1.1](https://openfontlicense.org). It is converted to outlines, so no font files are included.
`settings.svg` uses the viewer's own monospace font.

The [MIT license](../LICENSE) covers the artwork. Claude Code, Codex, OpenCode and other product names belong to their
respective owners.
