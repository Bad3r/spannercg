/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * SourceProvider resolution matrix (E3 / task #54). Pins the exact
 * disk-vs-stored decision and freshness label for every combination of
 * {local file present / drifted / absent} × {stored body present / absent},
 * plus the security chokepoint and per-call memoisation. No Spanner, no MCP —
 * just the resolver against fixture deps.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { createSourceProvider, makeSourceProvider, type SourceProviderDeps } from '../src/mcp/source-provider';
import type { FileRecord } from '../src/types';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function fileRecord(p: string, content: string, mtimeMs: number): FileRecord {
  return {
    path: p,
    contentHash: sha(content),
    language: 'typescript',
    size: Buffer.byteLength(content, 'utf8'),
    modifiedAt: mtimeMs,
    indexedAt: mtimeMs,
    nodeCount: 0,
  } as FileRecord;
}

describe('SourceProvider resolution matrix', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-srcprov-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const deps = (over: Partial<SourceProviderDeps>): SourceProviderDeps => ({
    projectRoot: dir,
    getFile: async () => null,
    getStoredContents: async () => new Map(),
    ...over,
  });

  it('local present + matches index → fresh, from disk (byte-identical)', async () => {
    const body = 'export const a = 1;\n';
    const abs = path.join(dir, 'a.ts');
    fs.writeFileSync(abs, body);
    const st = fs.statSync(abs);
    const rec = fileRecord('a.ts', body, st.mtimeMs);
    const src = makeSourceProvider(deps({ getFile: async () => rec }));
    const r = await src.resolve('a.ts');
    expect(r.freshness).toBe('fresh');
    expect(r.fromDisk).toBe(true);
    expect(r.text).toBe(body);
  });

  it('local drifted from index → drifted, serves the DISK body even when a stored copy exists', async () => {
    const indexedBody = 'export const a = 1;\n';
    const driftedDisk = 'export const a = 999;\n';
    fs.writeFileSync(path.join(dir, 'a.ts'), driftedDisk); // disk differs from index
    const rec = fileRecord('a.ts', indexedBody, Date.now() - 100000); // hash of the OLD body
    const src = makeSourceProvider(deps({
      getFile: async () => rec,
      getStoredContents: async () => new Map([['a.ts', indexedBody]]),
    }));
    const r = await src.resolve('a.ts');
    expect(r.freshness).toBe('drifted');
    expect(r.fromDisk).toBe(true);
    expect(r.text).toBe(driftedDisk);
    expect(r.rangesTrustworthy).toBe(false); // indexed ranges do not fit the disk bytes
  });

  it('line endings alone do not count as drift, in either direction', async () => {
    const lf = 'export const a = 1;\nexport const b = 2;\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    for (const [disk, indexed] of [[crlf, lf], [lf, crlf]] as const) {
      fs.writeFileSync(path.join(dir, 'a.ts'), disk);
      const rec = fileRecord('a.ts', indexed, Date.now() - 100000);
      const r = await makeSourceProvider(deps({ getFile: async () => rec })).resolve('a.ts');
      expect(r.freshness).toBe('fresh');
      expect(r.rangesTrustworthy).toBe(true);
      expect(r.text).toBe(disk);
    }
  });

  it('a display-only root is never read, even when a file exists there', async () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), 'planted\n');
    const src = createSourceProvider({
      getCheckoutRoot: () => null,
      getFile: async () => fileRecord('a.ts', 'real\n', Date.now()),
      getStoredFileContents: async () => new Map([['a.ts', 'real\n']]),
    });
    expect(await src.resolve('a.ts')).toMatchObject({ text: 'real\n', fromDisk: false, freshness: 'as-built' });
  });

  it('local drifted + NO stored body → drifted, serves disk bytes', async () => {
    const indexedBody = 'export const a = 1;\n';
    const driftedDisk = 'export const a = 999;\n';
    fs.writeFileSync(path.join(dir, 'a.ts'), driftedDisk);
    const rec = fileRecord('a.ts', indexedBody, Date.now() - 100000);
    const src = makeSourceProvider(deps({ getFile: async () => rec })); // no stored content
    const r = await src.resolve('a.ts');
    expect(r.freshness).toBe('drifted');
    expect(r.text).toBe(driftedDisk);
    expect(r.rangesTrustworthy).toBe(false); // drifted disk bytes — ranges NOT trustworthy
  });

  it('no local file + stored body → as-built, from stored', async () => {
    const body = 'export function f() { return 42; }\n';
    const rec = fileRecord('gone.ts', body, Date.now());
    const src = makeSourceProvider(deps({
      getFile: async () => rec,
      getStoredContents: async () => new Map([['gone.ts', body]]),
    }));
    const r = await src.resolve('gone.ts');
    expect(r.freshness).toBe('as-built');
    expect(r.fromDisk).toBe(false);
    expect(r.text).toBe(body);
    expect(r.missingFromCheckout).toBe(true); // the checkout exists, the file does not
  });

  it('display root that does not exist (repo served by name) → not flagged missing', async () => {
    const src = makeSourceProvider(deps({
      projectRoot: path.join(dir, 'no-such-checkout'),
      getStoredContents: async () => new Map([['x.ts', 'const x = 1;\n']]),
    }));
    const r = await src.resolve('x.ts');
    expect(r.text).toBe('const x = 1;\n');
    expect(r.missingFromCheckout).toBe(false);
  });

  it('no local file + no stored body → as-built, text null (honest absence)', async () => {
    const src = makeSourceProvider(deps({}));
    const r = await src.resolve('missing.ts');
    expect(r.freshness).toBe('as-built');
    expect(r.text).toBeNull();
  });

  it('checkout-free (projectRoot null) → always as-built from stored', async () => {
    const body = 'const x = 1;\n';
    const src = makeSourceProvider({
      projectRoot: null,
      getFile: async () => fileRecord('x.ts', body, Date.now()),
      getStoredContents: async () => new Map([['x.ts', body]]),
    });
    const r = await src.resolve('x.ts');
    expect(r.freshness).toBe('as-built');
    expect(r.text).toBe(body);
  });

  it('path traversal is refused (security chokepoint) → treated as no local file', async () => {
    // A `..` path escapes the root; validatePathWithinRoot returns null, so no
    // disk read happens and resolution falls through to stored (none here).
    const src = makeSourceProvider(deps({
      getStoredContents: async () => new Map(),
    }));
    const r = await src.resolve('../../../etc/passwd');
    expect(r.text).toBeNull();
    expect(r.freshness).toBe('as-built');
  });

  it('memoises per path: getStoredContents/getFile called once across text()+freshness()', async () => {
    const body = 'export const a = 1;\n';
    let getFileCalls = 0;
    let getStoredCalls = 0;
    // no disk file → drifted/as-built path exercises stored fetch
    const src = makeSourceProvider(deps({
      getFile: async () => { getFileCalls++; return fileRecord('a.ts', body, Date.now()); },
      getStoredContents: async () => { getStoredCalls++; return new Map([['a.ts', body]]); },
    }));
    await src.text('a.ts');
    await src.freshness('a.ts');
    await src.resolve('a.ts');
    expect(getStoredCalls).toBe(1); // one stored fetch despite three calls
  });

  it('prefetch warms stored bodies so per-file resolve issues no extra fetch', async () => {
    const body = 'export const a = 1;\n';
    let getStoredCalls = 0;
    const src = makeSourceProvider(deps({
      getFile: async () => null,
      getStoredContents: async (paths) => { getStoredCalls++; return new Map(paths.map((p) => [p, body])); },
    }));
    await src.prefetch(['a.ts', 'b.ts']);
    expect(getStoredCalls).toBe(1);
    expect(await src.text('a.ts')).toBe(body);
    expect(await src.text('b.ts')).toBe(body);
    expect(getStoredCalls).toBe(1); // warmed — no additional fetch
  });
});
