/**
 * Tauri npm/Rust version guard.
 *
 * `tauri build` refuses to package when an npm package and its Rust crate are
 * on different major/minor versions. PR CI never runs `tauri build`, and
 * Dependabot bumps the two lockfiles in separate PRs, so compare them here.
 *
 * Run via: node scripts/check-tauri-versions.mjs [repo-root]
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// scripts/ → wavis-gui/ → clients/ → repo root
const repoRoot = process.argv[2] ?? path.resolve(__dirname, '../../..');

const npmLock = JSON.parse(
  readFileSync(path.join(repoRoot, 'clients/wavis-gui/package-lock.json'), 'utf8'),
);
const cargoLock = readFileSync(path.join(repoRoot, 'Cargo.lock'), 'utf8');

const crateVersions = new Map(
  [...cargoLock.matchAll(/^name = "([^"]+)"\r?\nversion = "([^"]+)"/gm)].map((m) => [m[1], m[2]]),
);
const majorMinor = (version) => version.split('.').slice(0, 2).join('.');

let compared = 0;
const mismatches = [];
for (const [key, { version }] of Object.entries(npmLock.packages)) {
  const name = key.match(/^node_modules\/@tauri-apps\/(api|plugin-.+)$/)?.[1];
  if (!name) continue;

  const crate = name === 'api' ? 'tauri' : `tauri-${name}`;
  const crateVersion = crateVersions.get(crate);
  if (!crateVersion) continue;

  compared += 1;
  if (majorMinor(version) !== majorMinor(crateVersion)) {
    mismatches.push(
      `${crate} ${crateVersion} (Cargo.lock) vs @tauri-apps/${name} ${version} (npm)`,
    );
  }
}

if (compared === 0) {
  console.error('[tauri-versions] found no Tauri packages to compare; has a lockfile moved?');
  process.exit(1);
}
if (mismatches.length > 0) {
  console.error('[tauri-versions] npm and Rust versions must share the same major.minor:');
  for (const mismatch of mismatches) console.error(`  - ${mismatch}`);
  process.exit(1);
}

console.log(`[tauri-versions] OK (${compared} pairs)`);
