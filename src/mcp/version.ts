/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Resolved package and build versions, computed once at module load.
 *
 * The build version is the rendezvous datum between cooperating daemon and
 * proxy processes: the daemon advertises it in the hello line, and the proxy
 * refuses to share IPC across a mismatch (falls back to direct mode). The
 * package version alone is not enough, because successive commits share it. Keeping the resolution in one place avoids drift between the CLI
 * `--version` output (which reads `package.json` directly) and the daemon
 * handshake.
 *
 * Resolution strategy: read the bundled `package.json` two levels up from
 * this file — same relative position whether we're loaded from `src/mcp/` or
 * the `dist/mcp/` output, since `tsc` preserves the layout. If reading fails
 * (e.g. the package was unpacked oddly), fall back to "0.0.0-unknown" — a
 * sentinel that will never match a real version, so the proxy harmlessly
 * falls back to direct mode.
 */

import * as fs from 'fs';
import * as path from 'path';

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(__dirname, '..', '..', 'package.json');
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === 'string' && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Fall through to sentinel.
  }
  return '0.0.0-unknown';
}

/** Append the build id as SemVer build metadata; unchanged without one. */
export function withBuildId(version: string, buildId: string | null): string {
  if (!buildId) return version;
  return `${version}${version.includes('+') ? '.' : '+'}${buildId}`;
}

/** Digest written by scripts/write-build-id.mjs, or null for an unbuilt tree. */
function readBuildId(): string | null {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '..', '..', 'dist', 'build-id'), 'utf8').trim();
    return /^[0-9a-f]{12}$/.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

export const CodeGraphPackageVersion = readPackageVersion();
export const CodeGraphBuildVersion = withBuildId(CodeGraphPackageVersion, readBuildId());
