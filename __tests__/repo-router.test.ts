/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * RepoRouter name resolution (E3 / task #54). Pure matrix: exact → unique
 * suffix → ambiguous → unknown, plus the empty-instance case. No registry, no
 * Spanner — just resolveRepoName against a fixed repo list.
 */

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RepoRouter, resolveRepoName, type RepoInfo } from '../src/mcp/repo-router';
import { MCPEngine, __setLoadCodeGraphForTests } from '../src/mcp/engine';
import { globalConfigPath, writeConnectionProfile } from '../src/setup/global-config';
import { __clearAttachCachesForTests, resolveAttachBackend } from '../src/db/attach-resolver';
import { CodeGraph } from '../src/index';
import type { RegistryRepoRow } from '../src/registry/registry-store';

const repo = (repoId: string): RepoInfo => ({
  repoId, graphDatabase: `cg-${repoId.replace(/\//g, '-')}`, headSha: null, languages: null, updatedAt: new Date(0).toISOString(),
});

const REPOS = [
  repo('jetbrains/intellij-community'),
  repo('spring-projects/spring-framework'),
  repo('acme/service-a'),
  repo('acme/payments'),
  repo('legacy/payments'),
];

describe('resolveRepoName', () => {
  it('exact repo_id wins', () => {
    const r = resolveRepoName('acme/service-a', REPOS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.repo.repoId).toBe('acme/service-a');
  });

  it('unique last-segment prefix resolves ("intellij" → jetbrains/intellij-community)', () => {
    const r = resolveRepoName('intellij', REPOS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.repo.repoId).toBe('jetbrains/intellij-community');
  });

  it('unique suffix resolves ("service-a" → acme/service-a)', () => {
    const r = resolveRepoName('service-a', REPOS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.repo.repoId).toBe('acme/service-a');
  });

  it('case-insensitive', () => {
    const r = resolveRepoName('IntelliJ', REPOS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.repo.repoId).toBe('jetbrains/intellij-community');
  });

  it('ambiguous last-segment returns the candidates, never guesses', () => {
    const r = resolveRepoName('payments', REPOS);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('ambiguous');
      expect(r.candidates.map((c) => c.repoId).sort()).toEqual(['acme/payments', 'legacy/payments']);
    }
  });

  it('unknown name returns the full list to self-heal from', () => {
    const r = resolveRepoName('nonesuch', REPOS);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('unknown');
      expect(r.candidates.length).toBe(REPOS.length);
    }
  });

  it('empty name is unknown (with the full list)', () => {
    const r = resolveRepoName('  ', REPOS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('unknown');
  });

  it('empty instance → unknown with no candidates', () => {
    const r = resolveRepoName('anything', []);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.candidates.length).toBe(0);
  });
});

function fakeRegistryRow(over: Partial<RegistryRepoRow> = {}): RegistryRepoRow {
  return {
    repo_id: 'acme/service-a',
    git_remote: null,
    default_branch: 'main',
    graph_database: 'cg-acme-service-a',
    languages: ['typescript'],
    head_sha: '11111111',
    extractor_version: '25',
    artifact_policy: 'scip',
    writer_epoch: 1,
    active_job_id: null,
    updated_at: '2026-11-05T10:00:00.000Z',
    ...over,
  };
}

describe('RepoRouter handle freshness, single-flight deduplication, and Omni label', () => {
  it('formats instanceLabel as "omni @ <endpoint>" on Omni and "<instance>" on Cloud', () => {
    const omniRouter = new RepoRouter({
      backend: 'omni',
      instance: 'default',
      database: 'codegraph-registry',
      endpoint: 'localhost:15000',
    });
    expect(omniRouter.instanceLabel).toBe('omni @ localhost:15000');

    const cloudRouter = new RepoRouter({
      backend: 'cloud',
      gcpProjectId: 'my-proj',
      instance: 'cg-shared',
      database: 'codegraph-registry',
    });
    expect(cloudRouter.instanceLabel).toBe('cg-shared');
  });

  it('reuses handle when updatedAt & graphDatabase match, and disposes + reopens when updatedAt or graphDatabase changes', async () => {
    let currentRow = fakeRegistryRow({ updated_at: '2026-11-05T10:00:00.000Z' });
    let listCalls = 0;
    let openCalls = 0;
    const destroyed: number[] = [];

    const router = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        resolveFreshnessTtlMs: 0,
        listRepos: async () => {
          listCalls++;
          return [currentRow];
        },
        openGraph: async () => {
          const id = ++openCalls;
          return {
            id,
            destroy: () => {
              destroyed.push(id);
            },
          } as unknown as CodeGraph;
        },
      }
    );

    // 1. First resolve + open:
    const r1 = await router.resolve('service-a');
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const cg1 = await router.open(r1.repo);
    expect((cg1 as unknown as { id: number }).id).toBe(1);
    expect(openCalls).toBe(1);
    expect(destroyed).toEqual([]);

    // 2. Second resolve + open with unchanged updated_at reuses cg1:
    const r2 = await router.resolve('service-a');
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    const cg2 = await router.open(r2.repo);
    expect(cg2).toBe(cg1);
    expect(openCalls).toBe(1);
    expect(destroyed).toEqual([]);
    expect(listCalls).toBeGreaterThanOrEqual(2); // resolve refreshed because handle was cached

    // 3. Simulate `spannercg sync` bumping repos.updated_at in the catalog:
    currentRow = fakeRegistryRow({ updated_at: '2026-11-05T10:05:00.000Z', head_sha: '22222222' });
    const r3 = await router.resolve('service-a');
    expect(r3.ok).toBe(true);
    if (!r3.ok) return;
    expect(r3.repo.updatedAt).toBe('2026-11-05T10:05:00.000Z');
    const cg3 = await router.open(r3.repo);
    expect((cg3 as unknown as { id: number }).id).toBe(2);
    expect(destroyed).toEqual([1]); // stale handle #1 disposed

    // 4. Simulate `drop-repo` + re-index changing graph_database:
    currentRow = fakeRegistryRow({
      updated_at: '2026-11-05T10:05:00.000Z',
      graph_database: 'cg-acme-service-a-v2',
    });
    const r4 = await router.resolve('service-a');
    expect(r4.ok).toBe(true);
    if (!r4.ok) return;
    const cg4 = await router.open(r4.repo);
    expect((cg4 as unknown as { id: number }).id).toBe(3);
    expect(destroyed).toEqual([1, 2]);

    router.closeAll();
    expect(destroyed).toEqual([1, 2, 3]);

    // 5. Verify default 5_000ms resolveFreshnessTtlMs avoids redundant listRepos() within the 5s window:
    let defaultTtlListCalls = 0;
    const defaultTtlRouter = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        listRepos: async () => {
          defaultTtlListCalls++;
          return [currentRow];
        },
        openGraph: async () => ({ id: 99, destroy: () => {} } as unknown as CodeGraph),
      }
    );
    const d1 = await defaultTtlRouter.resolve('service-a');
    expect(d1.ok).toBe(true);
    if (d1.ok) await defaultTtlRouter.open(d1.repo);
    expect(defaultTtlListCalls).toBe(1);
    const d2 = await defaultTtlRouter.resolve('service-a');
    expect(d2.ok).toBe(true);
    expect(defaultTtlListCalls).toBe(1); // Skipped redundant listRepos(true) inside 5s TTL
    defaultTtlRouter.closeAll();
  });

  it('opens a repo by name without treating the temp-dir label as a checkout', async () => {
    const opened = vi.spyOn(CodeGraph, 'openAttachedFromConfig')
      .mockResolvedValue({ destroy: () => {} } as unknown as CodeGraph);
    try {
      const router = new RepoRouter(
        { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      );
      await router.open(repo('acme/service-a'));
      expect(opened.mock.calls[0]![2]).toEqual({ rootIsCheckout: false });
      router.closeAll();
    } finally {
      opened.mockRestore();
    }
  });

  it('deduplicates concurrent open(repo) calls via single-flight promise', async () => {
    let openCalls = 0;
    const router = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        openGraph: async () => {
          openCalls++;
          await new Promise((r) => setTimeout(r, 25));
          return { id: openCalls, destroy: () => {} } as unknown as CodeGraph;
        },
      }
    );

    const targetRepo: RepoInfo = {
      repoId: 'acme/service-a',
      graphDatabase: 'cg-acme-service-a',
      headSha: '11111111',
      languages: ['typescript'],
      updatedAt: '2026-11-05T10:00:00.000Z',
    };

    const results = await Promise.all(Array.from({ length: 10 }, () => router.open(targetRepo)));
    expect(openCalls).toBe(1);
    for (const cg of results) {
      expect(cg).toBe(results[0]);
    }
    router.closeAll();
  });

  it('on refresh failure with warm listCache, throws RegistryUnavailableError on Omni but serves stale cache on Cloud (R2-2b)', async () => {
    const row = fakeRegistryRow();
    let shouldFail = false;

    const omniRouter = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        listRepos: async () => {
          if (shouldFail) throw new Error('ECONNREFUSED localhost:15000');
          return [row];
        },
      }
    );
    const cloudRouter = new RepoRouter(
      { backend: 'cloud', gcpProjectId: 'p', instance: 'cg-shared', database: 'codegraph-registry' },
      {
        listRepos: async () => {
          if (shouldFail) throw new Error('14 UNAVAILABLE: transient blip');
          return [row];
        },
      }
    );

    // Warm both caches:
    expect(await omniRouter.listRepos()).toHaveLength(1);
    expect(await cloudRouter.listRepos()).toHaveLength(1);

    // Force refresh while backend fails:
    shouldFail = true;
    await expect(omniRouter.listRepos(true)).rejects.toThrow(/omni @ localhost:15000/);
    const staleCloud = await cloudRouter.listRepos(true);
    expect(staleCloud).toHaveLength(1);
    expect(staleCloud[0]?.repoId).toBe('acme/service-a');
  });
});

describe('MCPEngine config.json mtimeMs hot-reload', () => {
  it('re-binds RepoRouter and resets an attached default CodeGraph when config.json mtimeMs changes (R2-2c)', async () => {
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-engine-mtime-'));
    const emptyWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-engine-ws-'));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedAppData = process.env.APPDATA;
    process.env.XDG_CONFIG_HOME = tmpXdg;
    process.env.APPDATA = tmpXdg;
    __clearAttachCachesForTests();

    const warmSpy = vi.spyOn(RepoRouter.prototype, 'warm').mockImplementation(() => {});
    const engine = new MCPEngine({ watch: false, queryPool: false });
    try {
      // 1. Initial Cloud config:
      writeConnectionProfile(
        { backend: 'cloud', project: 'acme-prod', instance: 'cg-cloud-1' },
        { registryDatabase: 'codegraph-registry' }
      );
      __clearAttachCachesForTests();
      await engine.ensureInitialized(emptyWorkspace);

      // Attach a fake default CodeGraph (`isAttached() === true`) onto the engine + toolHandler:
      let attachedClosed = 0;
      const fakeAttachedCg = {
        isAttached: () => true,
        close: () => {
          attachedClosed++;
        },
      } as unknown as CodeGraph;
      (engine as unknown as { cg: CodeGraph | null }).cg = fakeAttachedCg;
      engine.getToolHandler().setDefaultCodeGraph(fakeAttachedCg);
      expect(engine.hasDefaultCodeGraph()).toBe(true);

      const handler = engine.getToolHandler() as unknown as { repoRouter: RepoRouter | null };
      const firstRouter = handler.repoRouter;
      expect(firstRouter).not.toBeNull();
      expect(firstRouter!.instanceLabel).toBe('cg-cloud-1');

      // 2. Calling getToolHandler() when mtimeMs is unchanged keeps the exact same RepoRouter and attached CodeGraph:
      expect((engine.getToolHandler() as unknown as { repoRouter: RepoRouter | null }).repoRouter).toBe(firstRouter);
      expect(engine.hasDefaultCodeGraph()).toBe(true);
      expect(attachedClosed).toBe(0);

      // 3. Rewrite config.json to switch to local Spanner Omni and bump mtime:
      writeConnectionProfile(
        { backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' },
        { registryDatabase: 'codegraph-registry' }
      );
      const cfgFile = globalConfigPath();
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(cfgFile, future, future);
      __clearAttachCachesForTests();

      // 4. Next getToolHandler() detects the mtimeMs change, closes & clears the attached CodeGraph, and re-binds RepoRouter to Omni:
      const secondRouter = (engine.getToolHandler() as unknown as { repoRouter: RepoRouter | null }).repoRouter;
      expect(secondRouter).not.toBeNull();
      expect(secondRouter).not.toBe(firstRouter);
      expect(secondRouter!.instanceLabel).toBe('omni @ 127.0.0.1:15000');
      expect(attachedClosed).toBe(1);
      expect(engine.hasDefaultCodeGraph()).toBe(false);

      // 5. Same coords with bumped config.json mtime STILL forces router replacement
      //    and evicts attached entries from projectCache while keeping local ones open.
      const handlerWithCache = engine.getToolHandler() as unknown as {
        repoRouter: RepoRouter | null;
        projectCache: Map<string, CodeGraph>;
      };
      let cachedAttachedClosed = 0;
      let cachedLocalClosed = 0;
      const cachedAttached = {
        isAttached: () => true,
        close: () => { cachedAttachedClosed++; },
      } as unknown as CodeGraph;
      const cachedLocal = {
        isAttached: () => false,
        close: () => { cachedLocalClosed++; },
      } as unknown as CodeGraph;
      handlerWithCache.projectCache.set('/fake/attached', cachedAttached);
      handlerWithCache.projectCache.set('/fake/local', cachedLocal);

      const touched = new Date(Date.now() + 10_000);
      fs.utimesSync(cfgFile, touched, touched);
      const thirdRouter = (engine.getToolHandler() as unknown as { repoRouter: RepoRouter | null }).repoRouter;
      expect(thirdRouter).not.toBeNull();
      expect(thirdRouter).not.toBe(secondRouter);
      expect(cachedAttachedClosed).toBe(1);
      expect(cachedLocalClosed).toBe(0);
      expect(handlerWithCache.projectCache.has('/fake/attached')).toBe(false);
      expect(handlerWithCache.projectCache.has('/fake/local')).toBe(true);
    } finally {
      warmSpy.mockRestore();
      engine.stop();
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = savedAppData;
      __clearAttachCachesForTests();
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      fs.rmSync(emptyWorkspace, { recursive: true, force: true });
    }
  });

  it('refreshes catalog for an unopened repo once resolveFreshnessTtlMs expires', async () => {
    let row = fakeRegistryRow({ graph_database: 'cg-acme-v1' });
    let listCalls = 0;
    const router = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        resolveFreshnessTtlMs: 0,
        listRepos: async () => {
          listCalls++;
          return [row];
        },
      }
    );
    const first = await router.resolve('service-a');
    expect(first.ok && first.repo.graphDatabase).toBe('cg-acme-v1');
    expect(listCalls).toBe(1);

    // Note: router.open() was NEVER called for `service-a`.
    row = fakeRegistryRow({ graph_database: 'cg-acme-v2' });
    const second = await router.resolve('service-a');
    expect(second.ok && second.repo.graphDatabase).toBe('cg-acme-v2');
    expect(listCalls).toBe(2);
    router.closeAll();
  });

  it('does not issue a second registry fetch when the first listRepos() already refreshed an expired cache', async () => {
    let listCalls = 0;
    const router = new RepoRouter(
      { backend: 'omni', instance: 'default', database: 'codegraph-registry', endpoint: 'localhost:15000' },
      {
        resolveFreshnessTtlMs: 0,
        listRepos: async () => {
          listCalls++;
          return [fakeRegistryRow({ graph_database: `cg-v${listCalls}` })];
        },
      }
    );
    const first = await router.resolve('service-a');
    expect(first.ok && first.repo.graphDatabase).toBe('cg-v1');
    expect(listCalls).toBe(1);

    // Backdate listCache beyond LIST_TTL_MS (60s) so the first listRepos() refreshes it.
    (router as unknown as { listCache: { at: number; repos: RepoInfo[] } }).listCache.at = Date.now() - 120_000;
    const second = await router.resolve('service-a');
    expect(second.ok && second.repo.graphDatabase).toBe('cg-v2');
    expect(listCalls).toBe(2); // single refresh, NOT 3
    router.closeAll();
  });

  it('does not repopulate attach resolutionCache when clearAttachCaches runs while listRepos is pending', async () => {
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-gen-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-attach-repo-'));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedAppData = process.env.APPDATA;
    try {
      process.env.XDG_CONFIG_HOME = tmpXdg;
      process.env.APPDATA = tmpXdg;
      writeConnectionProfile(
        { backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' },
        { registryDatabase: 'codegraph-registry' }
      );
      fs.writeFileSync(path.join(repoDir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/service-a' }));
      __clearAttachCachesForTests();

      let releaseFirst!: () => void;
      let calls = 0;
      const firstPromise = resolveAttachBackend(repoDir, {
        listRepos: async () => {
          calls++;
          await new Promise<void>((r) => { releaseFirst = r; });
          return [fakeRegistryRow({ graph_database: 'cg-old' })];
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      // Config switch clears attach caches while the first registry lookup is in flight.
      __clearAttachCachesForTests();
      releaseFirst();
      const firstRes = await firstPromise;
      expect(firstRes.ok && firstRes.cfg.database).toBe('cg-old');

      // Subsequent lookup MUST NOT reuse the stale `cg-old` result.
      const secondRes = await resolveAttachBackend(repoDir, {
        listRepos: async () => {
          calls++;
          return [fakeRegistryRow({ graph_database: 'cg-new' })];
        },
      });
      expect(calls).toBe(2);
      expect(secondRes.ok && secondRes.cfg.database).toBe('cg-new');
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = savedAppData;
      __clearAttachCachesForTests();
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('discards a stale attached default graph if refreshConfigIfChanged runs while openForQueries is pending', async () => {
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eng-gen-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eng-repo-'));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedAppData = process.env.APPDATA;
    const engine = new MCPEngine({ watch: false });
    try {
      process.env.XDG_CONFIG_HOME = tmpXdg;
      process.env.APPDATA = tmpXdg;
      writeConnectionProfile(
        { backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' },
        { registryDatabase: 'codegraph-registry' }
      );
      fs.writeFileSync(path.join(repoDir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/service-a' }));
      __clearAttachCachesForTests();
      // Prime configChecked / configMtimeMs on the engine.
      (engine as unknown as { configureRepoRouter(root: string): void }).configureRepoRouter(repoDir);

      let oldClosed = 0;
      let newClosed = 0;
      let call = 0;
      const oldCg = { isAttached: () => true, close: () => { oldClosed++; }, getProjectRoot: () => repoDir } as unknown as CodeGraph;
      const newCg = { isAttached: () => true, close: () => { newClosed++; }, getProjectRoot: () => repoDir } as unknown as CodeGraph;

      let releaseOld!: () => void;
      __setLoadCodeGraphForTests({
        openForQueries: async () => {
          call++;
          if (call === 1) {
            await new Promise<void>((r) => { releaseOld = r; });
            return oldCg;
          }
          return newCg;
        },
      } as unknown as typeof CodeGraph);

      const initPromise = engine.retryInitialize(repoDir);
      await new Promise((r) => setTimeout(r, 10));

      // Bump config.json mtime and trigger refreshConfigIfChanged() mid-open.
      const cfgFile = globalConfigPath();
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(cfgFile, future, future);
      engine.refreshConfigIfChanged();
      releaseOld();

      await initPromise;
      expect(call).toBe(2);
      expect(oldClosed).toBe(1);
      expect(newClosed).toBe(0);
      expect((engine as unknown as { cg: CodeGraph | null }).cg).toBe(newCg);
    } finally {
      __setLoadCodeGraphForTests(null);
      engine.stop();
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = savedAppData;
      __clearAttachCachesForTests();
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('discards a stale cold-start attached handle when config.json mtime changes before configChecked is set', async () => {
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eng-cold-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eng-cold-repo-'));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedAppData = process.env.APPDATA;
    const engine = new MCPEngine({ watch: false });
    try {
      process.env.XDG_CONFIG_HOME = tmpXdg;
      process.env.APPDATA = tmpXdg;
      writeConnectionProfile(
        { backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' },
        { registryDatabase: 'codegraph-registry' }
      );
      fs.writeFileSync(path.join(repoDir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/service-a' }));
      __clearAttachCachesForTests();
      // Deliberately do NOT call configureRepoRouter() first so configChecked === false.

      let oldClosed = 0;
      let newClosed = 0;
      let call = 0;
      const oldCg = { isAttached: () => true, close: () => { oldClosed++; }, getProjectRoot: () => repoDir } as unknown as CodeGraph;
      const newCg = { isAttached: () => true, close: () => { newClosed++; }, getProjectRoot: () => repoDir } as unknown as CodeGraph;

      let releaseOld!: () => void;
      __setLoadCodeGraphForTests({
        openForQueries: async () => {
          call++;
          if (call === 1) {
            await new Promise<void>((r) => { releaseOld = r; });
            return oldCg;
          }
          return newCg;
        },
      } as unknown as typeof CodeGraph);

      const initPromise = engine.retryInitialize(repoDir);
      await new Promise((r) => setTimeout(r, 10));

      const cfgFile = globalConfigPath();
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(cfgFile, future, future);
      releaseOld();

      await initPromise;
      expect(call).toBe(2);
      expect(oldClosed).toBe(1);
      expect(newClosed).toBe(0);
      expect((engine as unknown as { cg: CodeGraph | null }).cg).toBe(newCg);
    } finally {
      __setLoadCodeGraphForTests(null);
      engine.stop();
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = savedAppData;
      __clearAttachCachesForTests();
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('keeps the first bound default graph and closes the redundant handle on concurrent retryInitialize', async () => {
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eng-race-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-eng-race-repo-'));
    const savedXdg = process.env.XDG_CONFIG_HOME;
    const savedAppData = process.env.APPDATA;
    const engine = new MCPEngine({ watch: false });
    try {
      process.env.XDG_CONFIG_HOME = tmpXdg;
      process.env.APPDATA = tmpXdg;
      writeConnectionProfile(
        { backend: 'omni', endpoint: '127.0.0.1:15000', project: 'default', instance: 'default' },
        { registryDatabase: 'codegraph-registry' }
      );
      fs.writeFileSync(path.join(repoDir, 'spannercg.json'), JSON.stringify({ repoId: 'acme/service-a' }));
      __clearAttachCachesForTests();

      let firstClosed = 0;
      let secondClosed = 0;
      let call = 0;
      const firstCg = { isAttached: () => true, close: () => { firstClosed++; }, getProjectRoot: () => repoDir } as unknown as CodeGraph;
      const secondCg = { isAttached: () => true, close: () => { secondClosed++; }, getProjectRoot: () => repoDir } as unknown as CodeGraph;

      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      __setLoadCodeGraphForTests({
        openForQueries: async () => {
          call++;
          if (call === 1) {
            await new Promise<void>((r) => { releaseFirst = r; });
            return firstCg;
          }
          await new Promise<void>((r) => { releaseSecond = r; });
          return secondCg;
        },
      } as unknown as typeof CodeGraph);

      const p1 = engine.retryInitialize(repoDir);
      const p2 = engine.retryInitialize(repoDir);
      await new Promise((r) => setTimeout(r, 10));
      releaseFirst();
      await p1;
      releaseSecond();
      await p2;

      expect(call).toBe(2);
      expect(firstClosed).toBe(0);
      expect(secondClosed).toBe(1);
      expect((engine as unknown as { cg: CodeGraph | null }).cg).toBe(firstCg);
    } finally {
      __setLoadCodeGraphForTests(null);
      engine.stop();
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      if (savedAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = savedAppData;
      __clearAttachCachesForTests();
      fs.rmSync(tmpXdg, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
