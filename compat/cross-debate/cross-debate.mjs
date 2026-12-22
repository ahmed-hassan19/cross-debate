#!/usr/bin/env node
// cross-debate was renamed to cross-agent-review. This package only passes commands on, so old notes keep working.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.dirname(createRequire(import.meta.url).resolve('cross-agent-review/package.json'));
// stderr, because scripts parse what some commands print.
console.error('cross-debate is now cross-agent-review. From now on, run: npx cross-agent-review (the old name does not update)');
const result = spawnSync(process.execPath, [path.join(root, 'bin', 'cross-agent-review.mjs'), ...process.argv.slice(2)], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
