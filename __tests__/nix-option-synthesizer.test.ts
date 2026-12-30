/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * Nix module-system option wiring (nix-option-path synthesizer).
 *
 * An option is DECLARED in one module (`options.launchd.user.agents =
 * mkOption { ... }`) and SET in others (`launchd.user.agents.yabai = { ... }`)
 * — the module-system evaluator unifies them by option path, so there is no
 * static edge to follow. The synthesizer links each config write to the
 * declaration whose path is the longest plain-segment prefix of the write
 * path, and these tests pin its precision gates: ambiguous declarations bail,
 * dynamic path heads never match, 1-segment paths never register (a package's
 * `meta = { ... }` must not link to `options.meta`), and submodule-internal
 * `options` blocks are quarantined.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';
import { ToolHandler } from '../src/mcp/tools';
import { nameMatchBonus } from '../src/search/query-utils';

describe('nix-option-path synthesizer', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nix-option-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  async function synthEdges(d: string): Promise<any[]> {
    const cg = await CodeGraph.init(d, { silent: true });
    await cg.indexAll();
    const db = (cg as any).db.db;
    const rows = db
      .prepare(
        `SELECT s.name source, s.file_path sf, t.name target, t.file_path tf,
                json_extract(e.metadata,'$.optionPath') optionPath
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE json_extract(e.metadata,'$.synthesizedBy') = 'nix-option-path'`
      )
      .all();
    cg.destroy();
    return rows;
  }

  it('links a cross-file config write to its flat option declaration', async () => {
    fs.mkdirSync(path.join(dir, 'modules'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'modules', 'launchd.nix'),
      `{ config, lib, ... }:
{
  options.launchd.user.agents = lib.mkOption {
    type = lib.types.attrsOf (lib.types.submodule {});
    default = {};
    description = "launchd agents";
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'modules', 'yabai.nix'),
      `{ config, lib, ... }:
{
  config = lib.mkIf config.services.yabai.enable {
    launchd.user.agents.yabai = {
      command = "yabai";
      keepAlive = true;
    };
  };
}
`
    );

    const edges = await synthEdges(dir);
    const hit = edges.find((e) => e.source === 'launchd.user.agents.yabai');
    expect(hit).toBeDefined();
    expect(hit.target).toBe('options.launchd.user.agents');
    expect(hit.tf).toBe('modules/launchd.nix');
    expect(hit.optionPath).toBe('launchd.user.agents');
  });

  it('composes nested declaration spellings and prefers the longest declared prefix', async () => {
    fs.writeFileSync(
      path.join(dir, 'git-module.nix'),
      `{ lib, ... }:
{
  options = {
    programs.git = {
      enable = lib.mkOption {
        type = lib.types.bool;
        default = false;
      };
      signing.key = lib.mkOption {
        type = lib.types.str;
        default = "";
      };
    };
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'user-config.nix'),
      `{ ... }:
{
  programs.git.enable = true;
  programs.git.signing.key = "ABCD1234";
}
`
    );

    const edges = await synthEdges(dir);
    const enable = edges.find((e) => e.source === 'programs.git.enable');
    const key = edges.find((e) => e.source === 'programs.git.signing.key');
    expect(enable).toBeDefined();
    // Longest declared prefix wins: the leaf `enable` declaration, not `programs.git`.
    expect(enable.optionPath).toBe('programs.git.enable');
    expect(enable.target).toBe('enable');
    expect(key).toBeDefined();
    expect(key.optionPath).toBe('programs.git.signing.key');
    expect(key.target).toBe('signing.key');
  });

  it('matches through a quoted segment only up to the static prefix', async () => {
    fs.writeFileSync(
      path.join(dir, 'xdg.nix'),
      `{ lib, ... }:
{
  options.xdg.configFile = lib.mkOption {
    type = lib.types.attrsOf (lib.types.anything);
    default = {};
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'writer.nix'),
      `{ ... }:
{
  xdg.configFile."git/config".text = "[user]";
}
`
    );

    const edges = await synthEdges(dir);
    const hit = edges.find((e) => e.sf === 'writer.nix');
    expect(hit).toBeDefined();
    expect(hit.optionPath).toBe('xdg.configFile');
    expect(hit.target).toBe('options.xdg.configFile');
  });

  it('anchors quoted writes to their own quoted declaration, never a sibling', async () => {
    // NSGlobalDomain-style enumerated quoted options: each quoted write must
    // hit ITS declaration; an undeclared quoted write must not fall back to a
    // same-prefix sibling.
    fs.writeFileSync(
      path.join(dir, 'domain.nix'),
      `{ lib, ... }:
{
  options = {
    system.defaults.NSGlobalDomain."com.apple.keyboard.fnState" = lib.mkOption {
      type = lib.types.nullOr lib.types.bool;
      default = null;
    };
    system.defaults.NSGlobalDomain."com.apple.mouse.tapBehavior" = lib.mkOption {
      type = lib.types.nullOr lib.types.int;
      default = null;
    };
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'writer.nix'),
      `{ ... }:
{
  system.defaults.NSGlobalDomain."com.apple.mouse.tapBehavior" = 1;
  system.defaults.NSGlobalDomain."com.apple.undeclared.domain" = 2;
}
`
    );

    const edges = await synthEdges(dir);
    const tap = edges.filter((e) => e.sf === 'writer.nix' && e.source.includes('tapBehavior'));
    expect(tap).toHaveLength(1);
    expect(tap[0].target).toContain('tapBehavior');
    expect(tap[0].optionPath).toBe('system.defaults.NSGlobalDomain."com.apple.mouse.tapBehavior"');
    // No parent declaration exists, so the undeclared quoted write stays silent.
    expect(edges.filter((e) => e.source.includes('undeclared'))).toEqual([]);
  });

  it('bails on ambiguous declarations and dynamic path heads; never registers 1-segment paths', async () => {
    fs.writeFileSync(
      path.join(dir, 'dup-a.nix'),
      `{ lib, ... }: { options.services.dup = lib.mkOption { default = {}; }; }
`
    );
    fs.writeFileSync(
      path.join(dir, 'dup-b.nix'),
      `{ lib, ... }:
{
  options.services.dup = lib.mkOption {
    default = {};
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'meta-decl.nix'),
      `{ lib, ... }:
{
  options.meta = lib.mkOption {
    default = {};
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'writers.nix'),
      `{ name, ... }:
{
  services.dup.enable = true;
  services.\${name}.enable = true;
  meta.maintainers = [ "someone" ];
}
`
    );

    const edges = await synthEdges(dir);
    // services.dup is declared in two files → ambiguous → no edge at all.
    expect(edges.filter((e) => e.source === 'services.dup.enable')).toEqual([]);
    // The interpolated head leaves <2 static segments → no edge.
    expect(edges.filter((e) => e.sf === 'writers.nix' && e.optionPath?.startsWith('services'))).toEqual([]);
    // `options.meta` is a 1-segment path → never registered, `meta.*` writes stay unlinked.
    expect(edges.filter((e) => e.source?.startsWith('meta.'))).toEqual([]);
  });

  it('quarantines submodule-internal options blocks', async () => {
    fs.writeFileSync(
      path.join(dir, 'agents.nix'),
      `{ lib, ... }:
{
  options.launchd.agents = lib.mkOption {
    type = lib.types.attrsOf (lib.types.submodule {
      options = {
        command.text = lib.mkOption {
          type = lib.types.str;
          default = "";
        };
      };
    });
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'writer.nix'),
      `{ ... }:
{
  command.text = "not an option write";
  launchd.agents.myapp = { };
}
`
    );

    const edges = await synthEdges(dir);
    // The submodule's own `command.text` namespace is not globally addressable.
    expect(edges.filter((e) => e.source === 'command.text')).toEqual([]);
    // The outer attrsOf declaration still anchors writes into the attr set.
    const hit = edges.find((e) => e.source === 'launchd.agents.myapp');
    expect(hit).toBeDefined();
    expect(hit.optionPath).toBe('launchd.agents');
  });

  it('composes nested-attrset config writes without duplicating inner keys and barriers dynamic heads', async () => {
    fs.writeFileSync(
      path.join(dir, 'options.nix'),
      `{ lib, ... }:
{
  options.programs.spannercg.extended = {
    enable = lib.mkEnableOption "spannercg";
  };
  options.services.spannercgIndex = lib.mkOption {
    type = lib.types.attrsOf (lib.types.anything);
    default = {};
  };
  options.programs.gitMirror.enable = lib.mkEnableOption "gitMirror";
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'host.nix'),
      `{ metaOwner, lib, ... }:
{
  config = lib.mkIf true {
    programs = {
      spannercg.extended = {
        enable = true;
      };
    };
    services.spannercgIndex = {
      enable = true;
      repositories.nixos = {
        path = "/home/vx/nixos";
      };
    };
    home-manager.users.\${metaOwner.username}.programs.gitMirror = {
      enable = true;
    };
  };
}
`
    );

    const edges = await synthEdges(dir);
    // Nested `programs -> spannercg.extended -> enable` hits the leaf declaration.
    const enableHit = edges.find((e) => e.sf === 'host.nix' && e.optionPath === 'programs.spannercg.extended.enable');
    expect(enableHit).toBeDefined();
    expect(enableHit.target).toBe('enable');

    // `services.spannercgIndex` matches once; inner `repositories.nixos` / `path` do not duplicate the edge.
    const idxHits = edges.filter((e) => e.sf === 'host.nix' && e.optionPath === 'services.spannercgIndex');
    expect(idxHits).toHaveLength(1);
    expect(idxHits[0].source).toBe('services.spannercgIndex');

    // Dynamic `${metaOwner.username}` sets a barrier so inner `enable` never links to `programs.gitMirror.enable`.
    expect(edges.filter((e) => e.optionPath === 'programs.gitMirror.enable')).toEqual([]);
  });

  it('synthesizes Dendritic cross-file flake module and lib edges including aggregate imports', async () => {
    fs.writeFileSync(
      path.join(dir, 'spannercg-mod.nix'),
      `_: {
  flake.nixosModules.apps.spannercg = { lib, ... }: {
    options.programs.spannercg.extended.enable = lib.mkEnableOption "spannercg";
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'agents-lib.nix'),
      `_: {
  flake = {
    lib = {
      agents.skills = {
        spannercg = { name = "spannercg"; };
      };
    };
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'common-a.nix'),
      `_: {
  flake.nixosModules.hosts-common.imports = [ { a = 1; } ];
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'common-b.nix'),
      `_: {
  flake.nixosModules.hosts-common.imports = [ { b = 2; } ];
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'consumer.nix'),
      `{ config, self, ... }:
{
  myMod = config.flake.nixosModules.apps.spannercg;
  mySkill = config.flake.lib.agents.skills.spannercg;
  common = self.nixosModules.hosts-common;
}
`
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const db = (cg as any).db.db;
    const flakeEdges = db
      .prepare(
        `SELECT s.file_path sf, t.name target, t.file_path tf,
                json_extract(e.metadata,'$.flakePath') flakePath
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE json_extract(e.metadata,'$.synthesizedBy') = 'nix-flake-module'`
      )
      .all() as Array<{ sf: string; target: string; tf: string; flakePath: string }>;
    cg.destroy();

    const modHit = flakeEdges.find((e) => e.sf === 'consumer.nix' && e.tf === 'spannercg-mod.nix');
    expect(modHit).toBeDefined();
    expect(modHit!.flakePath).toBe('flake.nixosModules.apps.spannercg');

    const skillHit = flakeEdges.find((e) => e.sf === 'consumer.nix' && e.tf === 'agents-lib.nix');
    expect(skillHit).toBeDefined();
    expect(skillHit!.flakePath).toBe('flake.lib.agents.skills.spannercg');

    const aggFiles = flakeEdges
      .filter((e) => e.sf === 'consumer.nix' && e.flakePath === 'flake.nixosModules.hosts-common')
      .map((e) => e.tf)
      .sort();
    expect(aggFiles).toEqual(['common-a.nix', 'common-b.nix']);
  });

  it('ranks dotted Nix option declarations ahead of writes in searchNodes and ToolHandler', async () => {
    fs.writeFileSync(
      path.join(dir, 'decl.nix'),
      `{ lib, ... }:
{
  options.programs.spannercg.extended = lib.mkOption { default = {}; };
  options.localMirrors.enable = lib.mkEnableOption "mirrors";
  options.programs.scip-python.extended = lib.mkOption { default = {}; };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'writes.nix'),
      `{ ... }:
{
  programs.spannercg.extended.enable = true;
  programs.spannercg.extended.package = "pkg";
  localMirrors.enable = true;
  programs.scip-python.extended.enable = true;
}
`
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    try {
      for (const [q, expected] of [
        ['programs.spannercg.extended', 'options.programs.spannercg.extended'],
        ['options.programs.spannercg.extended', 'options.programs.spannercg.extended'],
        ['localMirrors.enable', 'options.localMirrors.enable'],
        ['programs.scip-python.extended', 'options.programs.scip-python.extended'],
      ] as const) {
        const res = await cg.searchNodes(q, { limit: 10 });
        expect(res.length).toBeGreaterThan(0);
        expect(res[0]!.node.name).toBe(expected);
        expect(res[0]!.node.filePath).toBe('decl.nix');
      }

      const handler = new ToolHandler(cg);
      const found = await (handler as unknown as {
        findAllSymbols(c: CodeGraph, sym: string): Promise<{ nodes: Array<{ name: string; filePath: string }> }>;
      }).findAllSymbols(cg, 'programs.scip-python.extended');
      expect(found.nodes.length).toBeGreaterThan(0);
      expect(found.nodes[0]!.name).toBe('options.programs.scip-python.extended');
      expect(found.nodes[0]!.filePath).toBe('decl.nix');
    } finally {
      cg.destroy();
    }
  });

  it('handles function-valued writes, inline nested bindings, select defaults, and language-gated option bonus', async () => {
    // Language gate & multi-word guard on nameMatchBonus.
    expect(nameMatchBonus('options.ts', 'config.ts', 'typescript')).toBe(0);
    // Multi-word query must not earn the 85-point joined Nix alias bonus (falls back to generic 15 allMatch).
    expect(nameMatchBonus('options.programs.foobar', 'programs.foo bar', 'nix')).toBe(15);
    expect(nameMatchBonus('options.programs.foo', 'programs.foo bar', 'nix')).toBe(55);
    expect(nameMatchBonus('options.programs.foo', 'options.programs.foo enable', 'nix')).toBe(60);

    fs.writeFileSync(
      path.join(dir, 'opt.nix'),
      `{ lib, ... }:
{
  options.services.foo.transform = lib.mkOption { default = x: x; };
  options.services.nginx.enable = lib.mkEnableOption "nginx";
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'cfg.nix'),
      `{ ... }:
{
  config.services.foo.transform = x: x;
  services = { nginx.enable = true; };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'lib-a.nix'),
      `_: { flake = { lib.helper = x: x; lib.fallback = x: x; lib.tools.imports = []; }; }
`
    );
    fs.writeFileSync(
      path.join(dir, 'mod-a.nix'),
      `_: {
  flake.nixosModules.default = {
    imports = [ { a = 1; } ];
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'mod-b.nix'),
      `_: {
  flake.nixosModules.default = {
    imports = [ { b = 2; } ];
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'use.nix'),
      `{ self, ... }:
{
  picked = self.lib.helper or self.lib.fallback;
  defMod = self.nixosModules.default;
  libUnrelated = self.lib.tools.unrelated;
}
`
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const db = (cg as any).db.db;
    const optEdges = db
      .prepare(
        `SELECT s.name source, s.file_path sf, t.file_path tf,
                json_extract(e.metadata,'$.optionPath') optionPath
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE json_extract(e.metadata,'$.synthesizedBy') = 'nix-option-path'`
      )
      .all() as Array<{ source: string; sf: string; tf: string; optionPath: string }>;
    const flakeEdges = db
      .prepare(
        `SELECT s.file_path sf, t.file_path tf,
                json_extract(e.metadata,'$.flakePath') flakePath
         FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
         WHERE json_extract(e.metadata,'$.synthesizedBy') = 'nix-flake-module'`
      )
      .all() as Array<{ sf: string; tf: string; flakePath: string }>;
    cg.destroy();

    expect(optEdges.some((e) => e.sf === 'cfg.nix' && e.optionPath === 'services.foo.transform')).toBe(true);
    expect(optEdges.some((e) => e.sf === 'cfg.nix' && e.optionPath === 'services.nginx.enable')).toBe(true);

    expect(flakeEdges.some((e) => e.sf === 'use.nix' && e.flakePath === 'flake.lib.helper')).toBe(true);
    expect(flakeEdges.some((e) => e.sf === 'use.nix' && e.flakePath === 'flake.lib.fallback')).toBe(true);
    expect(flakeEdges.some((e) => e.sf === 'use.nix' && e.flakePath === 'flake.lib.tools')).toBe(false);
    expect(
      flakeEdges
        .filter((e) => e.sf === 'use.nix' && e.flakePath === 'flake.nixosModules.default')
        .map((e) => e.tf)
        .sort()
    ).toEqual(['mod-a.nix', 'mod-b.nix']);
  });

  it('attributes flake references to their owning binding and lets nested functions take precedence', async () => {
    fs.writeFileSync(
      path.join(dir, 'base.nix'),
      `_: {
  flake.nixosModules.base = { a = 1; };
  flake.lib.helper = x: x;
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'desktop.nix'),
      `{ self, ... }:
{
  flake.nixosModules.desktop.imports = [ self.nixosModules.base ];
  wrapper = {
    innerFn = x: self.lib.helper x;
  };
}
`
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const db = (cg as any).db.db;
    const flakeEdges = db
      .prepare(
        `SELECT s.name sourceName, s.kind sourceKind, s.file_path sf,
                json_extract(e.metadata,'$.flakePath') flakePath
         FROM edges e JOIN nodes s ON s.id = e.source
         WHERE json_extract(e.metadata,'$.synthesizedBy') = 'nix-flake-module'
           AND s.file_path = 'desktop.nix'`
      )
      .all() as Array<{ sourceName: string; sourceKind: string; sf: string; flakePath: string }>;
    cg.destroy();

    const impEdge = flakeEdges.find((e) => e.flakePath === 'flake.nixosModules.base');
    expect(impEdge).toBeDefined();
    expect(impEdge!.sourceName).toBe('flake.nixosModules.desktop.imports');
    expect(impEdge!.sourceKind).toBe('variable');

    const fnEdge = flakeEdges.find((e) => e.flakePath === 'flake.lib.helper');
    expect(fnEdge).toBeDefined();
    expect(fnEdge!.sourceName).toBe('innerFn');
    expect(fnEdge!.sourceKind).toBe('function');
  });

  it('re-synthesizes Nix option and flake edges during incremental sync and tracks push dirty files', async () => {
    fs.writeFileSync(
      path.join(dir, 'options.nix'),
      `{ lib, ... }:
{
  options.programs.demo.extended.enable = lib.mkEnableOption "demo";
  options.programs.demo.extra = lib.mkOption { default = ""; };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'flake-mod.nix'),
      `{
  flake.nixosModules.demo = {
    programs.demo.extended.enable = false;
  };
}
`
    );
    fs.writeFileSync(
      path.join(dir, 'consumer.nix'),
      `{ config, ... }:
{
  imports = [ config.flake.nixosModules.demo ];
  config.programs.demo.extended = {
    enable = true;
  };
}
`
    );

    const cg = await CodeGraph.init(dir, { silent: true });
    try {
      await cg.indexAll();
      const db = (cg as any).db.db;
      const queries = (cg as any).queries;
      const countNixTag = (tag: string, sf?: string): number => {
        const sql = sf
          ? `SELECT COUNT(*) AS c FROM edges e JOIN nodes n ON n.id = e.source WHERE e.provenance = 'heuristic' AND json_extract(e.metadata,'$.synthesizedBy') = ? AND n.file_path = ?`
          : `SELECT COUNT(*) AS c FROM edges e WHERE e.provenance = 'heuristic' AND json_extract(e.metadata,'$.synthesizedBy') = ?`;
        return (sf ? db.prepare(sql).get(tag, sf) : db.prepare(sql).get(tag)).c;
      };
      expect(countNixTag('nix-option-path', 'consumer.nix')).toBe(1);
      expect(countNixTag('nix-flake-module', 'consumer.nix')).toBe(1);
      expect(countNixTag('nix-option-path', 'flake-mod.nix')).toBe(1);

      // 1. Comment-only edit to consumer.nix preserves both synthesized edges.
      fs.writeFileSync(
        path.join(dir, 'consumer.nix'),
        `{ config, ... }:
{
  # comment-only edit
  imports = [ config.flake.nixosModules.demo ];
  config.programs.demo.extended = {
    enable = true;
  };
}
`
      );
      queries.setMetadata('push_dirty_files', '[]');
      queries.setMetadata('push_dirty_deleted', '[]');
      await cg.sync();
      expect(countNixTag('nix-option-path', 'consumer.nix')).toBe(1);
      expect(countNixTag('nix-flake-module', 'consumer.nix')).toBe(1);

      // 2. Removing options.programs.demo.extended.enable cleans up unchanged consumers
      // and records them in push_dirty_files + push_dirty_deleted.
      fs.writeFileSync(
        path.join(dir, 'options.nix'),
        `{ lib, ... }:
{
  options.programs.demo.extra = lib.mkOption { default = ""; };
}
`
      );
      queries.setMetadata('push_dirty_files', '[]');
      queries.setMetadata('push_dirty_deleted', '[]');
      await cg.sync();
      expect(countNixTag('nix-option-path', 'consumer.nix')).toBe(0);
      expect(countNixTag('nix-option-path', 'flake-mod.nix')).toBe(0);
      const dirtyRemoved = JSON.parse(queries.getMetadata('push_dirty_files') ?? '[]') as string[];
      const deletedRemoved = JSON.parse(queries.getMetadata('push_dirty_deleted') ?? '[]') as Array<{ source: string; target: string }>;
      expect(dirtyRemoved).toEqual(expect.arrayContaining(['consumer.nix', 'flake-mod.nix']));
      expect(deletedRemoved.length).toBeGreaterThanOrEqual(2);

      // 3. Re-adding options.programs.demo.extended.enable synthesizes edges back
      // onto unchanged consumers and marks them dirty for push.
      fs.writeFileSync(
        path.join(dir, 'options.nix'),
        `{ lib, ... }:
{
  options.programs.demo.extended.enable = lib.mkEnableOption "demo";
  options.programs.demo.extra = lib.mkOption { default = ""; };
}
`
      );
      queries.setMetadata('push_dirty_files', '[]');
      queries.setMetadata('push_dirty_deleted', '[]');
      await cg.sync();
      expect(countNixTag('nix-option-path', 'consumer.nix')).toBe(1);
      expect(countNixTag('nix-option-path', 'flake-mod.nix')).toBe(1);
      const dirtyAdded = JSON.parse(queries.getMetadata('push_dirty_files') ?? '[]') as string[];
      expect(dirtyAdded).toEqual(expect.arrayContaining(['consumer.nix', 'flake-mod.nix']));

      // 4. Deleting options.nix cleans up unchanged consumers and marks them dirty.
      fs.unlinkSync(path.join(dir, 'options.nix'));
      queries.setMetadata('push_dirty_files', '[]');
      queries.setMetadata('push_dirty_deleted', '[]');
      await cg.sync();
      expect(countNixTag('nix-option-path', 'consumer.nix')).toBe(0);
      expect(countNixTag('nix-option-path', 'flake-mod.nix')).toBe(0);
      const dirtyDelFile = JSON.parse(queries.getMetadata('push_dirty_files') ?? '[]') as string[];
      const deletedDelFile = JSON.parse(queries.getMetadata('push_dirty_deleted') ?? '[]') as Array<{ source: string; target: string }>;
      expect(dirtyDelFile).toEqual(expect.arrayContaining(['consumer.nix', 'flake-mod.nix']));
      expect(deletedDelFile.length).toBeGreaterThanOrEqual(2);
    } finally {
      cg.destroy();
    }
  });
});
