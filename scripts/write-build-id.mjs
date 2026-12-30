#!/usr/bin/env node
/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Write `dist/build-id`: a digest of the compiled output and kernel sources.
 *
 * The daemon handshake compares it, so a client never attaches to a daemon
 * from another build that carries the same package.json version.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'dist', 'build-id');
const INPUTS = [
  'dist',
  'package-lock.json',
  'codegraph-kernel/src',
  'codegraph-kernel/third_party',
  'codegraph-kernel/build.rs',
  'codegraph-kernel/Cargo.toml',
  'codegraph-kernel/Cargo.lock',
];

function filesUnder(target) {
  if (!fs.statSync(target).isDirectory()) return [target];
  return fs.readdirSync(target).flatMap((name) => filesUnder(path.join(target, name)));
}

const hash = crypto.createHash('sha256');
const files = INPUTS.flatMap((p) => filesUnder(path.join(ROOT, p)))
  .filter((p) => p !== OUT)
  .map((p) => [path.relative(ROOT, p).split(path.sep).join('/'), p])
  .sort(([a], [b]) => (a < b ? -1 : 1));
for (const [name, full] of files) {
  const body = fs.readFileSync(full);
  hash.update(`${name}\0${body.length}\0`).update(body);
}
fs.writeFileSync(OUT, hash.digest('hex').slice(0, 12) + '\n');
