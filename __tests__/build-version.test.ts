/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * The daemon handshake compares build versions, so two builds that share a
 * package.json version must still differ.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { withBuildId } from '../src/mcp/version';
import { canonicalVersionTag } from '../src/upgrade/update-check';
import { isUpdateAvailable } from '../src/upgrade';

const ROOT = path.resolve(__dirname, '..');

describe('build version', () => {
  it('appends the build id as SemVer build metadata', () => {
    expect(withBuildId('0.1.19', 'abc')).toBe('0.1.19+abc');
    expect(withBuildId('0.1.19+bad3r.1', 'abc')).toBe('0.1.19+bad3r.1.abc');
    expect(withBuildId('0.1.19', null)).toBe('0.1.19');
  });

  it('fork metadata neither triggers nor hides an update notice', () => {
    const current = canonicalVersionTag('0.1.19+bad3r.1')!;
    expect(isUpdateAvailable(current, 'v0.1.19')).toBe(false);
    expect(isUpdateAvailable(current, 'v0.1.20')).toBe(true);
  });

  it('the build id is stable for one build and changes with every input', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-id-'));
    try {
      for (const d of ['scripts', 'dist/mcp', 'codegraph-kernel/src', 'codegraph-kernel/third_party']) fs.mkdirSync(path.join(dir, d), { recursive: true });
      fs.copyFileSync(path.join(ROOT, 'scripts/write-build-id.mjs'), path.join(dir, 'scripts/write-build-id.mjs'));
      const inputs = [
        'dist/mcp/tools.js', 'package-lock.json', 'codegraph-kernel/src/lib.rs', 'codegraph-kernel/third_party/scanner.c',
        'codegraph-kernel/build.rs', 'codegraph-kernel/Cargo.toml', 'codegraph-kernel/Cargo.lock',
      ];
      for (const p of inputs) {
        fs.writeFileSync(path.join(dir, p), p);
      }
      const build = () => {
        execFileSync(process.execPath, [path.join(dir, 'scripts/write-build-id.mjs')]);
        return fs.readFileSync(path.join(dir, 'dist/build-id'), 'utf8').trim();
      };
      const first = build();
      expect(first).toMatch(/^[0-9a-f]{12}$/);
      expect(build()).toBe(first);
      for (const p of inputs) {
        fs.writeFileSync(path.join(dir, p), 'changed');
        expect(build(), p).not.toBe(first);
        fs.writeFileSync(path.join(dir, p), p);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
