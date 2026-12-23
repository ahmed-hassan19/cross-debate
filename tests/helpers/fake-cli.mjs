// Shared fake-CLI test seam with scrubbed PATH (no ambient codex/claude/opencode).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Create a scrubbed bin/ directory containing only essential POSIX tools (git, sh, env, node)
 * plus any requested fake reviewer CLIs (codex, claude, opencode) written from script strings.
 */
export function makeFakeBin(dir, scripts = {}) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const tool of ['git', 'sh', 'bash', 'env']) {
    const dest = path.join(binDir, tool);
    if (fs.existsSync(dest)) continue;
    const found = spawnSync('which', [tool], { encoding: 'utf8' });
    if (found.status === 0 && found.stdout.trim()) {
      fs.symlinkSync(found.stdout.trim(), dest);
    }
  }
  const nodeDest = path.join(binDir, 'node');
  if (!fs.existsSync(nodeDest)) fs.symlinkSync(process.execPath, nodeDest);
  for (const [name, source] of Object.entries(scripts)) {
    const target = path.join(binDir, name);
    fs.writeFileSync(target, source, { mode: 0o755 });
  }
  return binDir;
}

/** Write a native cross-agent-review.config.v1 file under `<xdg>/cross-agent-review/config.json`. */
export function writeCrossDebateConfig(xdgDir, doc) {
  const file = path.join(xdgDir, 'cross-agent-review', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 'cross-agent-review.config.v1', ...doc }, null, 2));
  return file;
}
