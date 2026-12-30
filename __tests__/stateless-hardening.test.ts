/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Regression tests for stateless SCIP hydration (PR #39 hardening) and remote
 * aggregate stamping (PR #65 hardening). Runs purely against local SQLite and
 * mocked SpannerStore instances — no Omni connection required.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { hydrateScratchFromRemote, hydrateDirtyFilesForPush } from '../src/db/spanner-hydrate';
import { stampMetadata, extractorVersion } from '../src/db/spanner-push';
import type { SpannerStore } from '../src/db/spanner-store';
import type { Edge, FileRecord, Node } from '../src/types';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function varint(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}
function field(num: number, wireType: number): number[] {
  return varint((num << 3) | wireType);
}
function lenDelim(num: number, payload: number[] | Buffer): number[] {
  const bytes = Array.isArray(payload) ? payload : [...payload];
  return [...field(num, 2), ...varint(bytes.length), ...bytes];
}
function str(num: number, s: string): number[] {
  return lenDelim(num, Buffer.from(s, 'utf8'));
}
function vint(num: number, n: number): number[] {
  return [...field(num, 0), ...varint(n)];
}
function occurrence(line: number, symbol: string, roles = 0): number[] {
  const range = [...vint(1, line), ...vint(2, 0), ...vint(3, 1)];
  return lenDelim(2, [...lenDelim(8, range), ...str(2, symbol), ...(roles ? vint(3, roles) : [])]);
}
function scipDocument(relativePath: string, parts: number[][]): number[] {
  return lenDelim(2, [...str(1, relativePath), ...parts.flat()]);
}
function scipIndex(docs: number[][]): Buffer {
  return Buffer.from(docs.flat());
}

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-stateless-harden-'));
  const conn = DatabaseConnection.initialize(path.join(dir, 'spannercg.db'));
  cleanups.push(() => {
    conn.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const queries = new QueryBuilder((conn as unknown as { db: ConstructorParameters<typeof QueryBuilder>[0] }).db);
  const raw = (conn as unknown as { db: { prepare(sql: string): { all(): Array<{ source: string; target: string; provenance: string | null }> } } }).db;
  const allEdges = () => raw.prepare('SELECT source, target, provenance FROM edges').all();
  return { dir, conn, queries, allEdges };
}

function makeNode(id: string, name: string, filePath: string, kind: Node['kind'] = 'function'): Node {
  return {
    id,
    kind,
    name,
    qualifiedName: `${filePath}#${name}`,
    filePath,
    language: 'typescript',
    startLine: 1,
    endLine: 2,
    startColumn: 0,
    endColumn: 0,
    isExported: true,
    isAsync: false,
    isStatic: false,
    isAbstract: false,
    updatedAt: 1,
  };
}

function makeEdge(source: string, target: string, sourceFilePath: string, provenance: Edge['provenance']): Edge & {
  targetName: string;
  targetKind: string;
  sourceFilePath: string;
} {
  return {
    source,
    target,
    kind: 'calls',
    line: 1,
    column: 0,
    provenance,
    targetName: target,
    targetKind: 'function',
    sourceFilePath,
  };
}

describe('PR #39 hardening: stateless SCIP hydration', () => {
  it('tracks multiple SCIP documents mapping to the same file and detects hash changes in any doc', async () => {
    const { dir, queries } = makeFixture();
    const fileContent = 'export function keep() {}\n';
    const filePath = 'pkg/a.ts';
    fs.mkdirSync(path.join(dir, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, filePath), fileContent);
    const { createHash } = await import('crypto');
    const contentHash = createHash('sha256').update(fileContent).digest('hex');

    // Two distinct SCIP relative paths that both suffix-match `pkg/a.ts`:
    //   - `pkg/a.ts` (exact) carries reference to `targetFromExact`
    //   - `a.ts` (suffix) carries reference to `targetFromSuffix` and a different docHash
    const scipPath = path.join(dir, 'index.scip');
    fs.writeFileSync(scipPath, scipIndex([
      scipDocument('a.ts', [occurrence(0, 'x b/targetFromSuffix().')]),
      scipDocument('pkg/a.ts', [occurrence(0, 'x b/targetFromExact().')]),
    ]));

    // Pre-compute the exact docHash of `pkg/a.ts` so only `a.ts` differs.
    const { hashScipDocuments } = await import('../src/extraction/scip-adapter');
    const exactHash = hashScipDocuments(scipPath).get('pkg/a.ts')!.docHash;

    const requestedNames: string[] = [];
    const store = {
      getAllFiles: async () => [{
        path: filePath,
        contentHash,
        language: 'typescript',
        size: fileContent.length,
        modifiedAt: 1,
        indexedAt: 1,
        nodeCount: 1,
        errors: [],
        extractorVersion: extractorVersion(),
        scipDocHash: exactHash,
      }],
      streamNodesByNames: async (names: string[]) => {
        requestedNames.push(...names);
        return { rows: 0, firstRowMs: 0, procMs: 0 };
      },
      streamNodesByFilePaths: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
      streamNodesByIds: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
      getNodesByFilePaths: async () => [],
      getEdgesBySourceFiles: async () => [],
      getIncomingEdgesForFiles: async () => [],
      getFailedRefsByFilePaths: async () => [],
      getNodesByIds: async () => new Map(),
      getFailedRefsByTails: async () => [],
      getImplementsEdgesByTargetNames: async () => [],
      getMethodsOfClasses: async () => ({ methods: [], edges: [] }),
      streamVerifiedOverridesBySourceIds: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
    } as unknown as SpannerStore;

    const res = await hydrateScratchFromRemote({ queries, store, projectRoot: dir, scipIndexPath: scipPath });
    expect(res.rescipped).toEqual([filePath]);
    expect(requestedNames).toContain('targetFromExact');
    expect(requestedNames).toContain('targetFromSuffix');
  });

  it('drops stale remote scip incoming edges from rescipped files while keeping non-scip edges', async () => {
    const { dir, queries, allEdges } = makeFixture();
    const aPath = 'a.ts';
    const bPath = 'b.ts';
    const aContent = 'export function a() {}\n';
    const bContent = 'export function b() {}\n';
    fs.writeFileSync(path.join(dir, aPath), aContent);
    fs.writeFileSync(path.join(dir, bPath), bContent);
    const { createHash } = await import('crypto');
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');

    const scipPath = path.join(dir, 'index.scip');
    fs.writeFileSync(scipPath, scipIndex([
      scipDocument('b.ts', [occurrence(0, 'x a/a().')]),
    ]));

    const nodeA = makeNode('n-a', 'a', aPath);
    const nodeB = makeNode('n-b', 'b', bPath);
    const staleScip = makeEdge(nodeB.id, nodeA.id, bPath, 'scip');
    const keptTs = { ...makeEdge(nodeB.id, nodeA.id, bPath, 'tree-sitter'), line: 2 };

    const store = {
      getAllFiles: async () => [
        {
          path: aPath,
          contentHash: hash('old-a'), // changed
          language: 'typescript',
          size: aContent.length,
          modifiedAt: 1,
          indexedAt: 1,
          nodeCount: 1,
          errors: [],
          extractorVersion: extractorVersion(),
          scipDocHash: null,
        },
        {
          path: bPath,
          contentHash: hash(bContent), // unchanged, but scipDocHash differs -> rescipped
          language: 'typescript',
          size: bContent.length,
          modifiedAt: 1,
          indexedAt: 1,
          nodeCount: 1,
          errors: [],
          extractorVersion: extractorVersion(),
          scipDocHash: 'old-hash',
        },
      ],
      streamNodesByFilePaths: async (_c: string[], sink: (nodes: Node[]) => void) => {
        sink([nodeA]);
        return { rows: 1, firstRowMs: 0, procMs: 0 };
      },
      streamNodesByIds: async (ids: string[], sink: (nodes: Node[]) => void) => {
        const rows = ids.includes(nodeB.id) ? [nodeB] : [];
        if (rows.length) sink(rows);
        return { rows: rows.length, firstRowMs: 0, procMs: 0 };
      },
      streamNodesByNames: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
      getIncomingEdgesForFiles: async () => [staleScip, keptTs],
      getNodesByFilePaths: async () => [nodeB],
      getEdgesBySourceFiles: async () => [],
      getFailedRefsByFilePaths: async () => [],
      getNodesByIds: async () => new Map([[nodeA.id, nodeA], [nodeB.id, nodeB]]),
      getFailedRefsByTails: async () => [],
      getImplementsEdgesByTargetNames: async () => [],
      getMethodsOfClasses: async () => ({ methods: [], edges: [] }),
      streamVerifiedOverridesBySourceIds: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
    } as unknown as SpannerStore;

    await hydrateScratchFromRemote({ queries, store, projectRoot: dir, scipIndexPath: scipPath });
    const edges = allEdges();
    expect(edges.some((e) => e.provenance === 'scip' && e.source === nodeB.id && e.target === nodeA.id)).toBe(false);
    expect(edges.some((e) => e.provenance === 'tree-sitter' && e.source === nodeB.id && e.target === nodeA.id)).toBe(true);
  });

  it('surfaces insertFailedRefRow errors in pullWholeFiles instead of swallowing them', async () => {
    const { queries } = makeFixture();
    const dirtyPath = 'dirty.ts';
    const nodeD = makeNode('n-d', 'd', dirtyPath);
    queries.upsertFile({
      path: dirtyPath,
      contentHash: 'h',
      language: 'typescript',
      size: 1,
      modifiedAt: 1,
      indexedAt: 1,
      nodeCount: 1,
      errors: [],
    });
    queries.setMetadata('push_dirty_files', JSON.stringify([dirtyPath]));
    queries.setMetadata('push_dirty_deleted', '[]');

    const badRef = {
      from_node_id: 'missing-node-fk-violation',
      reference_name: 'foo',
      reference_kind: 'calls',
      line: 1,
      col: 0,
      candidates: null,
      file_path: dirtyPath,
      language: 'typescript',
      name_tail: 'foo',
    };
    const store = {
      getNodesByFilePaths: async () => [nodeD],
      getEdgesBySourceFiles: async () => [],
      getIncomingEdgesForFiles: async () => [],
      getFailedRefsByFilePaths: async () => [badRef],
      getNodesByIds: async () => new Map(),
    } as unknown as SpannerStore;

    await expect(
      hydrateDirtyFilesForPush({
        queries,
        store,
        hydrated: { changed: [], removed: [], rescipped: [], retryNames: [] },
      })
    ).rejects.toThrow(/FOREIGN KEY/i);
  });

  it('excludes rescipped files from incoming edges replayed in hydrateDirtyFilesForPush', async () => {
    const { queries, allEdges } = makeFixture();
    const dirtyPath = 'dirty.ts';
    const rescippedPath = 'rescipped.ts';
    const otherPath = 'other.ts';
    const nodeD = makeNode('n-d', 'd', dirtyPath);
    const nodeR = makeNode('n-r', 'r', rescippedPath);
    const nodeO = makeNode('n-o', 'o', otherPath);
    queries.setMetadata('push_dirty_files', JSON.stringify([dirtyPath]));
    queries.setMetadata('push_dirty_deleted', '[]');

    const store = {
      getNodesByFilePaths: async () => [nodeD],
      getEdgesBySourceFiles: async () => [],
      getIncomingEdgesForFiles: async () => [
        makeEdge(nodeR.id, nodeD.id, rescippedPath, 'scip'),
        makeEdge(nodeO.id, nodeD.id, otherPath, 'tree-sitter'),
      ],
      getFailedRefsByFilePaths: async () => [],
      getNodesByIds: async (ids: string[]) => {
        const m = new Map<string, Node>();
        for (const n of [nodeR, nodeO]) if (ids.includes(n.id)) m.set(n.id, n);
        return m;
      },
    } as unknown as SpannerStore;

    const count = await hydrateDirtyFilesForPush({
      queries,
      store,
      hydrated: { changed: [], removed: [], rescipped: [rescippedPath], retryNames: [] },
    });
    expect(count).toBe(1);
    const edges = allEdges();
    expect(edges.some((e) => e.source === nodeR.id && e.target === nodeD.id)).toBe(false);
    expect(edges.some((e) => e.source === nodeO.id && e.target === nodeD.id)).toBe(true);
  });
});

describe('PR #65 hardening: stampAggregatesFromRemote', () => {
  function seedFile(queries: QueryBuilder, filePath: string, inFileEdges = 0): void {
    queries.upsertFile({
      path: filePath,
      contentHash: `h-${filePath}`,
      language: 'typescript',
      size: 10,
      modifiedAt: 1,
      indexedAt: 1,
      nodeCount: inFileEdges > 0 ? 2 : 1,
      errors: [],
    });
    const a = makeNode(`${filePath}:a`, 'a', filePath);
    queries.insertNodes([a]);
    if (inFileEdges > 0) {
      const b = makeNode(`${filePath}:b`, 'b', filePath);
      queries.insertNodes([b]);
      const edges: Edge[] = Array.from({ length: inFileEdges }, (_, i) => ({
        source: a.id,
        target: b.id,
        kind: 'calls',
        line: i + 1,
        column: 0,
      }));
      queries.insertEdges(edges);
    }
  }

  function makeMockStore(opts: {
    initialMeta?: Record<string, string>;
    computeStats?: () => Promise<unknown>;
    computeDominantFile?: () => Promise<{ filePath: string; edgeCount: number; nextEdgeCount: number } | null>;
  }) {
    const meta = new Map<string, string>(Object.entries(opts.initialMeta ?? {}));
    let dominantCalls = 0;
    const store = {
      getMetadata: async (k: string) => meta.get(k) ?? null,
      setMetadata: async (k: string, v: string) => { meta.set(k, v); },
      computeStats: opts.computeStats ?? (async () => ({
        nodeCount: 1, edgeCount: 0, fileCount: 1,
        nodesByKind: {}, edgesByKind: {}, filesByLanguage: {},
        dbSizeBytes: 0, walSizeBytes: 0, lastUpdated: 1,
      })),
      computeDominantFile: async () => {
        dominantCalls++;
        return opts.computeDominantFile ? opts.computeDominantFile() : null;
      },
    } as unknown as SpannerStore;
    return { store, meta, getDominantCalls: () => dominantCalls };
  }

  it('catches getFileOrderByRowid failure, invalidates agg_graph_stats on computeStats failure, and still recomputes agg_dominant_file', async () => {
    const { dir, queries } = makeFixture();
    queries.partialGraph = true;
    seedFile(queries, 'a.ts', 1);
    const orig = queries.getFileOrderByRowid.bind(queries);
    queries.getFileOrderByRowid = () => { throw new Error('sqlite boom'); };

    const { store, meta, getDominantCalls } = makeMockStore({
      initialMeta: {
        agg_graph_stats: '{"nodeCount":999}',
        agg_file_order: JSON.stringify(['a.ts']),
        agg_dominant_file: JSON.stringify({ filePath: 'a.ts', edgeCount: 30, nextEdgeCount: 10 }),
      },
      computeStats: async () => { throw new Error('stats boom'); },
      computeDominantFile: async () => ({ filePath: 'b.ts', edgeCount: 25, nextEdgeCount: 0 }),
    });

    await expect(stampMetadata(store, queries, dir, ['a.ts'])).resolves.toBeUndefined();
    queries.getFileOrderByRowid = orig;
    expect(meta.get('agg_graph_stats')).toBe('');
    expect(meta.get('agg_file_order')).toBe('null');
    expect(getDominantCalls()).toBe(1);
    expect(JSON.parse(meta.get('agg_dominant_file')!)).toEqual({ filePath: 'b.ts', edgeCount: 25, nextEdgeCount: 0 });
  });

  it('rejects incomplete prior agg_file_order missing an unchanged hydrated file', async () => {
    const { dir, queries } = makeFixture();
    queries.partialGraph = true;
    seedFile(queries, 'a.ts');
    seedFile(queries, 'unchanged.ts');

    const { store, meta } = makeMockStore({
      initialMeta: {
        // Missing `unchanged.ts` which is present in the hydrated scratch.
        agg_file_order: JSON.stringify(['a.ts']),
        agg_dominant_file: 'null',
      },
    });

    await stampMetadata(store, queries, dir, ['a.ts']);
    expect(meta.get('agg_file_order')).toBe('null');
  });

  it('recomputes agg_dominant_file on winner edit, null->20+, and overtake; skips on small unrelated edit', async () => {
    const { dir, queries } = makeFixture();
    queries.partialGraph = true;
    seedFile(queries, 'small.ts', 5);
    seedFile(queries, 'big.ts', 25);
    seedFile(queries, 'winner.ts', 1);

    // 1. Small unrelated edit while winner is untouched and small.ts < 20 -> skip recompute.
    const m1 = makeMockStore({
      initialMeta: {
        agg_file_order: JSON.stringify(['small.ts', 'big.ts', 'winner.ts']),
        agg_dominant_file: JSON.stringify({ filePath: 'winner.ts', edgeCount: 100, nextEdgeCount: 20 }),
      },
    });
    await stampMetadata(m1.store, queries, dir, ['small.ts']);
    expect(m1.getDominantCalls()).toBe(0);

    // 2. Edit of the current winner -> recompute.
    const m2 = makeMockStore({
      initialMeta: {
        agg_dominant_file: JSON.stringify({ filePath: 'winner.ts', edgeCount: 100, nextEdgeCount: 20 }),
      },
      computeDominantFile: async () => ({ filePath: 'big.ts', edgeCount: 25, nextEdgeCount: 0 }),
    });
    await stampMetadata(m2.store, queries, dir, ['winner.ts']);
    expect(m2.getDominantCalls()).toBe(1);

    // 3. Prior null with changed file >= 20 edges -> recompute.
    const m3 = makeMockStore({
      initialMeta: { agg_dominant_file: 'null' },
      computeDominantFile: async () => ({ filePath: 'big.ts', edgeCount: 25, nextEdgeCount: 0 }),
    });
    await stampMetadata(m3.store, queries, dir, ['big.ts']);
    expect(m3.getDominantCalls()).toBe(1);

    // 4. Changed file beats prior nextEdgeCount (25 > 20) -> recompute.
    const m4 = makeMockStore({
      initialMeta: {
        agg_dominant_file: JSON.stringify({ filePath: 'winner.ts', edgeCount: 100, nextEdgeCount: 20 }),
      },
      computeDominantFile: async () => ({ filePath: 'winner.ts', edgeCount: 100, nextEdgeCount: 25 }),
    });
    await stampMetadata(m4.store, queries, dir, ['big.ts']);
    expect(m4.getDominantCalls()).toBe(1);

    // 5. Runner-up below 20 edges: 30-edge leader vs 5-edge runner-up, edited file has 5 edges? Wait: seed 15-edge file.
    seedFile(queries, 'mid.ts', 15);
    const m5 = makeMockStore({
      initialMeta: {
        agg_dominant_file: JSON.stringify({ filePath: 'winner.ts', edgeCount: 30, nextEdgeCount: 5 }),
      },
      computeDominantFile: async () => ({ filePath: 'winner.ts', edgeCount: 30, nextEdgeCount: 15 }),
    });
    await stampMetadata(m5.store, queries, dir, ['mid.ts']);
    expect(m5.getDominantCalls()).toBe(1);
  });

  it('invalidates malformed agg_file_order JSON and rejects merged order shorter than remote fileCount', async () => {
    const { dir, queries } = makeFixture();
    queries.partialGraph = true;
    seedFile(queries, 'a.ts');

    const mMalformed = makeMockStore({
      initialMeta: {
        agg_file_order: '{not-valid-json',
        agg_dominant_file: 'null',
      },
    });
    await stampMetadata(mMalformed.store, queries, dir, ['a.ts']);
    expect(mMalformed.meta.get('agg_file_order')).toBe('null');

    const mTruncated = makeMockStore({
      initialMeta: {
        // Remote has 3 files (a, b, c) but prior order omits c.
        agg_file_order: JSON.stringify(['a.ts', 'b.ts']),
        agg_dominant_file: 'null',
      },
      computeStats: async () => ({
        nodeCount: 3, edgeCount: 0, fileCount: 3,
        nodesByKind: {}, edgesByKind: {}, filesByLanguage: {},
        dbSizeBytes: 0, walSizeBytes: 0, lastUpdated: 1,
      }),
    });
    await stampMetadata(mTruncated.store, queries, dir, ['a.ts']);
    expect(mTruncated.meta.get('agg_file_order')).toBe('null');
  });

  it('hydrates unchanged Nix files only when a Nix file changes and skips duplicate flake refs in hydrateDirtyFilesForPush', async () => {
    const { createHash } = await import('crypto');
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');

    // Case 1: Nix file changed -> hydrates unchanged Nix nodes, edges, and flake refs.
    {
      const { dir, queries, allEdges } = makeFixture();
      const optPath = 'options.nix';
      const conPath = 'consumer.nix';
      const optContent = '{ lib, ... }: { options.demo.enable = lib.mkEnableOption "demo"; }\n';
      const conContent = '{ config, ... }: { imports = [ config.flake.nixosModules.demo ]; }\n';
      fs.writeFileSync(path.join(dir, optPath), optContent);
      fs.writeFileSync(path.join(dir, conPath), conContent);

      const optNode: Node = { ...makeNode('n-opt', 'options.demo.enable', optPath), language: 'nix', kind: 'variable' };
      const conNode: Node = { ...makeNode('n-con', 'imports', conPath), language: 'nix', kind: 'variable' };
      const nixEdge: Edge = {
        ...makeEdge(conNode.id, optNode.id, conPath, 'heuristic'),
        kind: 'references',
        metadata: { synthesizedBy: 'nix-option-path', optionPath: 'demo.enable' },
      };
      const flakeRef = {
        from_node_id: conNode.id,
        reference_name: 'flake.nixosModules.demo',
        reference_kind: 'references',
        line: 1,
        col: 1,
        candidates: null,
        file_path: conPath,
        language: 'nix',
        name_tail: 'demo',
      };
      const otherRef = {
        from_node_id: conNode.id,
        reference_name: 'someOtherRef',
        reference_kind: 'references',
        line: 2,
        col: 1,
        candidates: null,
        file_path: conPath,
        language: 'nix',
        name_tail: 'someOtherRef',
      };

      const fetchedNodeFiles: string[] = [];
      const store = {
        getAllFiles: async () => [
          {
            path: optPath, contentHash: hash('old-opt'), language: 'nix',
            size: optContent.length, modifiedAt: 1, indexedAt: 1, nodeCount: 1,
            errors: [], extractorVersion: extractorVersion(), scipDocHash: null,
          },
          {
            path: conPath, contentHash: hash(conContent), language: 'nix',
            size: conContent.length, modifiedAt: 1, indexedAt: 1, nodeCount: 1,
            errors: [], extractorVersion: extractorVersion(), scipDocHash: null,
          },
        ],
        streamNodesByFilePaths: async (paths: string[], sink: (nodes: Node[]) => void) => {
          fetchedNodeFiles.push(...paths);
          const rows: Node[] = [];
          if (paths.includes(optPath)) rows.push(optNode);
          if (paths.includes(conPath)) rows.push(conNode);
          if (rows.length) sink(rows);
          return { rows: rows.length, firstRowMs: 0, procMs: 0 };
        },
        streamNodesByIds: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
        streamNodesByNames: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
        getIncomingEdgesForFiles: async () => [],
        getNodesByFilePaths: async (paths: string[]) => (paths.includes(conPath) ? [conNode] : []),
        getEdgesBySourceFiles: async (paths: string[]) => (paths.includes(conPath) ? [nixEdge] : []),
        getFailedRefsByFilePaths: async (paths: string[]) => (paths.includes(conPath) ? [flakeRef, otherRef] : []),
        getNodesByIds: async () => new Map([[optNode.id, optNode], [conNode.id, conNode]]),
        getFailedRefsByTails: async () => [],
        getImplementsEdgesByTargetNames: async () => [],
        getMethodsOfClasses: async () => ({ methods: [], edges: [] }),
        streamVerifiedOverridesBySourceIds: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
      } as unknown as SpannerStore;

      const hydrated = await hydrateScratchFromRemote({ queries, store, projectRoot: dir });
      expect(hydrated.nixHydrated).toBe(true);
      expect(fetchedNodeFiles).toContain(conPath);
      expect(allEdges().some((e) => e.source === conNode.id && e.target === optNode.id)).toBe(true);
      expect(queries.getNixFlakeRefs()).toHaveLength(1);

      // Mark consumer.nix dirty with the nixEdge deleted; hydrateDirtyFilesForPush must
      // exclude the stale edge AND skip re-inserting the already-hydrated flake.* ref.
      queries.deleteEdgeByIdentity(nixEdge.source, nixEdge.target, nixEdge.kind, nixEdge.line, nixEdge.column);
      queries.setMetadata('push_dirty_files', JSON.stringify([conPath]));
      queries.setMetadata('push_dirty_deleted', JSON.stringify([
        { source: nixEdge.source, target: nixEdge.target, kind: nixEdge.kind, line: nixEdge.line ?? null, col: nixEdge.column ?? null },
      ]));
      await hydrateDirtyFilesForPush({ queries, store, hydrated });
      expect(allEdges().some((e) => e.source === conNode.id && e.target === optNode.id)).toBe(false);
      expect(queries.getNixFlakeRefs()).toHaveLength(1);
    }

    // Case 2: Python-only change -> nixHydrated is false and unchanged .nix files are not fetched.
    {
      const { dir, queries } = makeFixture();
      const pyPath = 'mod.py';
      const nixPath = 'unchanged.nix';
      const pyContent = 'def f(): return 1\n';
      const nixContent = '{ a = 1; }\n';
      fs.writeFileSync(path.join(dir, pyPath), pyContent);
      fs.writeFileSync(path.join(dir, nixPath), nixContent);

      const fetchedNodeFiles: string[] = [];
      const store = {
        getAllFiles: async () => [
          {
            path: pyPath, contentHash: hash('old-py'), language: 'python',
            size: pyContent.length, modifiedAt: 1, indexedAt: 1, nodeCount: 1,
            errors: [], extractorVersion: extractorVersion(), scipDocHash: null,
          },
          {
            path: nixPath, contentHash: hash(nixContent), language: 'nix',
            size: nixContent.length, modifiedAt: 1, indexedAt: 1, nodeCount: 1,
            errors: [], extractorVersion: extractorVersion(), scipDocHash: null,
          },
        ],
        streamNodesByFilePaths: async (paths: string[]) => {
          fetchedNodeFiles.push(...paths);
          return { rows: 0, firstRowMs: 0, procMs: 0 };
        },
        streamNodesByIds: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
        streamNodesByNames: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
        getIncomingEdgesForFiles: async () => [],
        getNodesByFilePaths: async () => [],
        getEdgesBySourceFiles: async () => [],
        getFailedRefsByFilePaths: async () => [],
        getNodesByIds: async () => new Map(),
        getFailedRefsByTails: async () => [],
        getImplementsEdgesByTargetNames: async () => [],
        getMethodsOfClasses: async () => ({ methods: [], edges: [] }),
        streamVerifiedOverridesBySourceIds: async () => ({ rows: 0, firstRowMs: 0, procMs: 0 }),
      } as unknown as SpannerStore;

      const hydrated = await hydrateScratchFromRemote({ queries, store, projectRoot: dir });
      expect(hydrated.nixHydrated).toBe(false);
      expect(fetchedNodeFiles).not.toContain(nixPath);
    }
  });
});
