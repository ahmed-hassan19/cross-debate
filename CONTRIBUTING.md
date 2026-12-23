# Contributing

Use Node 22+ and Git on macOS or Linux. Start with:

```sh
npm ci --ignore-scripts
npm test
```

The runtime also supports Node 18. Keep its scripts free of npm dependencies. Installer dependencies belong
in `bin/`; hooks must keep working after the npm cache is removed. Tests use temporary homes and stub
reviewers. Never point installation tests at your real agent settings.

For packaging changes, run the archive installation check directly:

```sh
node --test tests/package.test.mjs
```

It packs the repository, extracts it outside the checkout, installs locked dependencies offline from the
cache populated by `npm ci`, and runs the wizard with scripted answers. It then removes the extracted npm
package and checks the installed runtime. This checks packaging and configuration, not model quality or
Codex hook trust against a real app-server.

Keep each pull request focused. Describe the user-visible change and the checks you ran. Add a regression
case for behavior changes. Do not include local `AGENTS.md`, `CLAUDE.md`, review transcripts, credentials,
or generated archives.

## Reporting a problem

[Open an issue](https://github.com/ahmed-hassan19/cross-agent-review/issues) with your install command and version,
OS, `node --version`, host, reviewer CLIs, expected result, and the smallest reproduction. Include relevant
`setup doctor` output. Remove tokens, private repository URLs, personal paths, and source code you cannot share.
For a workflow problem, include the failed stage and error class; a full session transcript is rarely needed.

## Releasing

1. Use a clean, reviewed commit. Run `npm ci --ignore-scripts` and `npm test`; verify the CI matrix passes.
2. Choose the release version and update `package.json` and `package-lock.json` together with
   `npm version <version> --no-git-tag-version`. Review the resulting diff and record user-visible changes.
3. Run `node --test tests/package.test.mjs` on the release candidate. Inspect `npm pack --dry-run` for
   unexpected files and confirm the skill includes both its own license and upstream notices.
4. In a scratch project, install interactively, restart a supported host, confirm Codex shows no `/hooks` trust
   warning (the installer trusts its own hooks), and exercise a plan review and local code review. Record host/CLI versions and any unperformed checks.
5. After committing the reviewed release candidate, run `npm whoami`, create the archive with `npm pack`, and
   publish it with `npm publish <archive.tgz> --access public`. npm authentication and any required 2FA belong
   to the maintainer.
6. Verify the registry version and run `npx cross-agent-review@<version> --help` from outside the checkout. Create a
   matching version tag and GitHub release with the changes and known limitations. Never move a published tag
   or reuse a published version. Switch the README and installer hints to the shorter npm registry command
   only after registry verification.

`compat/cross-debate` is the package's old npm name, which passes commands on. Publish it again only when its
dependency range must change, which means at each new major version. Give it that release's version, which the range starts
from. In between, people who still run the old name keep the version `npx` cached, and its notice tells them so.

Keep publication separate from ordinary test and pull-request workflows. A failed publication is not a release.

## Regenerating the field report

`node scripts/history-report.mjs --help` describes the accepted metadata layouts. The reporter reads local
files without modifying them, calling models, or making network requests. It is intentionally excluded from
the npm package. Archives are opt-in; custom `--out-dir` locations outside the documented layouts are excluded.

Before publishing a snapshot, copy the selected metadata into a private directory outside the repository,
preserving each root's relative layout. Include the current debate home, the standalone cache, and every
explicitly selected archive (the initial snapshot includes the 2026-09-30-cleanup archive). Freeze these copies.
Keep an inventory there with the capture start/cutoff, ordered source roots, relative copied filenames,
byte sizes, and SHA-256 digests. Verify those digests before regeneration; never substitute mutable live inputs.
The inventory and copied files can contain private content and must not enter a commit or public artifact.

Plan reviewers report separately, so a problem both raised is recorded twice. Read the accepted plan findings and list the
copies to leave out in a private JSON file beside the inventory: `[{"runId": "…", "round": 1, "findingId": "S1"}]`. Where
only one copy is blocking, list the other one, so that the problem still counts as blocking.

Replace the placeholder paths and the end of the window below; repeat `--archive` in the recorded order:

```sh
node scripts/history-report.mjs --home /private/frozen/home --review-cache /private/frozen/review-cache \
  --archive /private/frozen/archive-1 --until 2026-12-22 --repeats /private/frozen/repeats.json --format json > /tmp/field-report.json
node scripts/history-report.mjs --home /private/frozen/home --review-cache /private/frozen/review-cache \
  --archive /private/frozen/archive-1 --until 2026-12-22 --repeats /private/frozen/repeats.json --format markdown > /tmp/field-report.md
```

Compare the JSON values with the published aggregate snapshot (whitespace may differ). Record the inventory
cutoff beside the generated report and link the aggregate JSON. Keep the cohort definitions, coverage, and
limitations intact. Update the numbers in the README and its [results card](docs/branding.md) to match; a test compares the README with the JSON. Review public output for private identifiers, paths, hashes, narratives, and quotations;
publish only the allowlisted aggregates. Run both `tests/history-report*.test.mjs` suites and the package check.
Readers can reproduce the computation with their own local records, but cannot independently audit the private
records behind the published snapshot. This is one maintainer's recorded history, not a comparative benchmark.
