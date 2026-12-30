/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

/**
 * spannercg_explore on names that are not callables: Nix option paths, which
 * are `variable` nodes, and file paths, which are not symbols at all.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { ToolHandler, extractQueryPaths } from '../src/mcp/tools';

describe('extractQueryPaths', () => {
  it('normalizes the spellings agents use', () => {
    expect(extractQueryPaths(
      'read `modules/a/b.nix`, ./src/x.ts:12 and (/repo/lib/y.py:3-9). Also flake.nix?', '/repo',
    )).toEqual(['modules/a/b.nix', 'src/x.ts', 'lib/y.py', 'flake.nix']);
  });
  it('ignores prose, bare words, and directories', () => {
    expect(extractQueryPaths('how does and/or work in modules/apps, version 1.2.3', '/repo')).toEqual([]);
  });
});

describe('explore: named options and files', () => {
  let dir: string;
  let cg: CodeGraph;
  let handler: ToolHandler;
  const put = (p: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), body);
  };
  const explore = async (query: string, maxFiles?: number) =>
    (await handler.execute('spannercg_explore', { query, maxFiles })).content.map((c) => c.text ?? '').join('\n');
  const sections = (text: string) => [...text.matchAll(/^\*\*`([^`]+)`\*\*/gm)].map((m) => m[1]);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'named-targets-'));
    const app = (name: string) => `{ config, lib, pkgs, ... }:
{
  options.programs.${name}.extended = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Whether to enable ${name}.";
    };
    package = lib.mkPackageOption pkgs "${name}" { };
  };
  config = lib.mkIf config.programs.${name}.extended.enable {
    environment.systemPackages = [ config.programs.${name}.extended.package ];
  };
}
`;
    for (const n of ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot']) put(`modules/apps/${n}.nix`, app(n));
    for (const d of ['one', 'two', 'three', 'four']) put(`pkgs/${d}/default.nix`, `{ marker_${d} = true; }\n`);
    put('hosts/enable.nix', '{ ... }:\n{\n  programs.delta.extended.enable = true;\n}\n');
    put('modules/leaf.nix', '{ lib, ... }:\n{\n  options.programs.leaf.enable = lib.mkEnableOption "leaf";\n  options.programs.leaf.package = lib.mkOption { };\n}\n');
    for (let i = 0; i < 12; i++) put(`hosts/h${i}.nix`, '{ ... }:\n{\n  programs.leaf = { enable = true; };\n}\n');
    put('src/enable.ts', 'export function enable(): number { return 1; }\nexport function extended(): number { return enable(); }\n');
    put('src/long.ts', Array.from({ length: 400 }, (_, i) => `export function step${i}(): number {\n  return ${i};\n}\n`).join('\n'));
    put('__tests__/long.test.ts', 'export function checksLong(): number { return 5; }\n');
    put('config/application.yml', 'db:\n  password: hunter2-secret\n');
    cg = await CodeGraph.init(dir, { silent: true } as never);
    await cg.indexAll();
    handler = new ToolHandler(cg);
  });
  afterEach(() => {
    cg.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('ranks the option declaration and its writes ahead of namesakes', async () => {
    const shown = sections(await explore('programs.delta.extended.enable'));
    expect(shown.slice(0, 2).sort()).toEqual(['hosts/enable.nix', 'modules/apps/delta.nix']);
  });

  it('resolves an option prefix to its declaration', async () => {
    expect(sections(await explore('programs.echo.extended'))[0]).toBe('modules/apps/echo.nix');
  });

  it('finds a nested option declaration that nothing sets', async () => {
    expect(sections(await explore('programs.foxtrot.extended.enable'))[0]).toBe('modules/apps/foxtrot.nix');
  });

  it('shows the module declaring an option group that many hosts set', async () => {
    const shown = sections(await explore('programs.leaf'));
    expect(shown).toContain('modules/leaf.nix');
    expect(shown.some((p) => p!.startsWith('hosts/h'))).toBe(true);
  });

  it('does not seed an unrelated file for an option nothing declares', async () => {
    const text = await explore('services.nonexistent.thing alpha', 1);
    expect(sections(text)).not.toContain('hosts/enable.nix');
  });

  it('leads with a file named by path, partial path, or unique name', async () => {
    for (const q of ['modules/apps/bravo.nix', 'apps/bravo.nix', 'bravo.nix', path.join(dir, 'modules/apps/bravo.nix')]) {
      expect(sections(await explore(q))[0], q).toBe('modules/apps/bravo.nix');
    }
    expect(sections(await explore('pkgs/three/default.nix'))[0]).toBe('pkgs/three/default.nix');
  });

  it('renders symbol sections for a named file too big to ship whole', async () => {
    const text = await explore('src/long.ts');
    expect(sections(text)[0]).toBe('src/long.ts');
    expect(text).toContain('export function step0()');
    expect(text).not.toContain('export function step399()');
    expect(text).toMatch(/^\*\*`src\/long\.ts`\*\*.*partial: 340 more symbols/m);
  });

  it('keeps a named test file', async () => {
    expect(sections(await explore('__tests__/long.test.ts src/long.ts src/enable.ts'))).toContain('__tests__/long.test.ts');
  });

  it('never renders the values of a named config file', async () => {
    expect(await explore('config/application.yml')).not.toContain('hunter2-secret');
  });
});
