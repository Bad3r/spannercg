/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Instance mode (CUJ-C / task #62): a daemon started with NO local project must
 * still bind the cross-repo router from the machine config / env, so `repo`-
 * targeted queries work for an engineer who has NOT checked out any repo.
 *
 * Regression: the engine's doInitialize returned early when
 * findNearestCodeGraphRoot found no `.spannercg/`, so configureRepoRouter was
 * never called and every `repo` query answered "isn't bound to a shared
 * instance" — even though `spannercg setup` had written the instance and the
 * in-process path resolved it fine.
 *
 * No backend needed: a dead local endpoint makes the (now-bound) router fail at
 * the REGISTRY level ("can't reach…") instead of the NULL-router level
 * ("isn't bound…"). The distinction between those two messages IS the fix.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MCPEngine } from '../src/mcp/engine';
import { RepoRouter } from '../src/mcp/repo-router';
import { getStaticTools } from '../src/mcp/tools';
import { __clearAttachCachesForTests } from '../src/db/attach-resolver';

const ENV_KEYS = [
  'SPANNERCG_SPANNER_BACKEND', 'SPANNERCG_SPANNER_ENDPOINT',
  'SPANNERCG_SPANNER_INSTANCE', 'SPANNERCG_SPANNER_PROJECT',
  'SPANNERCG_REGISTRY_DATABASE',
] as const;

describe('instance-mode cross-repo router (task #62)', () => {
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    // A machine-level Spanner profile (what `spannercg setup` writes), but
    // pointed at a dead LOCAL endpoint so a registry read fails fast — no
    // cloud, no ADC, deterministic.
    process.env.SPANNERCG_SPANNER_BACKEND = 'omni';
    process.env.SPANNERCG_SPANNER_ENDPOINT = '127.0.0.1:1'; // nothing listening → fast fail
    process.env.SPANNERCG_REGISTRY_DATABASE = 'codegraph-registry';
    __clearAttachCachesForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    __clearAttachCachesForTests();
  });

  it('binds the router with NO local .spannercg/, so `repo` queries are not "not bound"', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-instmode-')); // empty: no .spannercg/
    const engine = new MCPEngine();
    try {
      await engine.ensureInitialized(dir);
      const handler = engine.getToolHandler();
      const res = await handler.execute('spannercg_explore', { query: 'x', repo: 'valkey' });
      const text = res.content[0]?.text ?? '';

      // THE fix: the router is bound, so we never see the null-router message…
      expect(text).not.toContain("isn't bound to a shared instance");
      // …instead the bound router fails at the registry (dead endpoint).
      expect(text).toMatch(/reach the shared instance|registry is unavailable/i);
      // And it stays success-shaped guidance, never a hard error.
      expect(res.isError).toBeFalsy();
    } finally {
      engine.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('reuses the same router across sessions when coordinates match, warms on reuse, and replaces when coords change', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-instmode-'));
    const warmSpy = vi.spyOn(RepoRouter.prototype, 'warm').mockImplementation(() => {});
    const engine = new MCPEngine();
    const router = () => (engine.getToolHandler() as unknown as { repoRouter: unknown }).repoRouter;
    try {
      await engine.ensureInitialized(dir);
      const first = router();
      expect(first).toBeTruthy();
      expect(warmSpy).toHaveBeenCalledTimes(1);

      await engine.ensureInitialized(dir);
      expect(router()).toBe(first);
      expect(warmSpy).toHaveBeenCalledTimes(2); // reused router, warmed again

      // Exercise configureRepoRouter directly with same coords.
      (engine as unknown as { configureRepoRouter(root: string): void }).configureRepoRouter(dir);
      expect(router()).toBe(first);
      expect(warmSpy).toHaveBeenCalledTimes(3);

      process.env.SPANNERCG_SPANNER_ENDPOINT = '127.0.0.1:2';
      __clearAttachCachesForTests();
      (engine as unknown as { configureRepoRouter(root: string): void }).configureRepoRouter(dir);
      expect(router()).toBeTruthy();
      expect(router()).not.toBe(first);
    } finally {
      warmSpy.mockRestore();
      engine.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('exposes spannercg_list_repos in getStaticTools() only when registry coords resolve and no allowlist is set', () => {
    const origTools = process.env.SPANNERCG_MCP_TOOLS;
    const origXdg = process.env.XDG_CONFIG_HOME;
    const origAppData = process.env.APPDATA;
    const tmpXdg = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-static-tools-'));
    try {
      delete process.env.SPANNERCG_MCP_TOOLS;
      // 1. Env configured (from beforeEach) -> includes spannercg_list_repos.
      expect(getStaticTools().map((t) => t.name).sort()).toEqual(['spannercg_explore', 'spannercg_list_repos']);

      // 2. Explicit allowlist overrides default even when registry coords resolve.
      process.env.SPANNERCG_MCP_TOOLS = 'explore';
      expect(getStaticTools().map((t) => t.name)).toEqual(['spannercg_explore']);

      // 3. No env and empty config dir -> hides spannercg_list_repos.
      delete process.env.SPANNERCG_MCP_TOOLS;
      for (const k of ENV_KEYS) delete process.env[k];
      process.env.XDG_CONFIG_HOME = tmpXdg;
      process.env.APPDATA = tmpXdg;
      __clearAttachCachesForTests();
      expect(getStaticTools().map((t) => t.name)).toEqual(['spannercg_explore']);
    } finally {
      if (origTools === undefined) delete process.env.SPANNERCG_MCP_TOOLS;
      else process.env.SPANNERCG_MCP_TOOLS = origTools;
      if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = origXdg;
      if (origAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = origAppData;
      __clearAttachCachesForTests();
      fs.rmSync(tmpXdg, { recursive: true, force: true });
    }
  });
});
