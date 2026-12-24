# Visual assets

| Asset | Shows |
|---|---|
| [hero.svg](assets/hero.svg) | Three rubber ducks in a row: two reviewers and the agent that decides |
| [review.svg](assets/review.svg) | One example review, claim by claim |
| [results.svg](assets/results.svg) | Totals from the [field report](field-report.md) |
| [settings.svg](assets/settings.svg) | The settings screen |

The ducks appear in the banner only. Their colours follow log levels: red finds a problem, yellow questions it, and green has
checked it. The face and the sign on the wing say the same thing, so the colours are never the only clue.

The numbers in `results.svg` are drawn shapes, not text. When the field report changes, redraw the card, then update its alt
text and footnote in the README. A test compares the README with [the report's data](field-report.json), but it can't read the
card, so compare the card with its alt text by eye.

The lettering uses [Titan One](https://fonts.google.com/specimen/Titan+One) and
[Nunito](https://fonts.google.com/specimen/Nunito), both under the
[SIL Open Font License 1.1](https://openfontlicense.org). It is converted to outlines, so no font files are included.
`settings.svg` uses the viewer's own monospace font.

The [MIT license](../LICENSE) covers the original artwork. Claude Code, Codex, OpenCode and other product names and logos belong
to their respective owners.

## Agent logos

The banner shows each logo beside the agent's name on a white plate. Keep the logos in their own colours and add no effects,
because their owners don't allow either.

The OpenCode logo is the light version from [its brand page](https://opencode.ai/brand). The Codex and Claude Code logos come from
[Lobe Icons](https://github.com/lobehub/lobe-icons) (`@lobehub/icons-static-svg` 1.107.0), under this license:

```text
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
