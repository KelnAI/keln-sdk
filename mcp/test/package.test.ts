/** What `npm pack` puts in @keln.ai/mcp, the stdio server and its papers, and the text in it. */
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const read = (file: string): string => readFileSync(new URL(file, root), 'utf8');
const pkg = JSON.parse(read('package.json')) as {
  files: string[];
  version: string;
  bin: Record<string, string>;
  repository: unknown;
};
const shippedText = ['README.md', 'CHANGELOG.md', 'src/bin.ts', 'src/server.ts'];

describe('the package', () => {
  it('lists only the stdio server and its papers', () => {
    expect(pkg.files).toEqual([
      'dist/bin.js',
      'dist/bin.js.map',
      'dist/server.js',
      'dist/server.js.map',
      'src/bin.ts',
      'src/server.ts',
      'README.md',
      'CHANGELOG.md',
      'LICENSE',
    ]);
    expect(pkg.bin).toEqual({ 'keln-mcp': './dist/bin.js' });
    // npm publishes with provenance only for the repository package.json names, letter for letter.
    expect(pkg.repository).toEqual({ type: 'git', url: 'git+https://github.com/KelnAI/keln-sdk.git', directory: 'mcp' });
  });

  it('runs the stdio server alone: bin and server import nothing else of this folder', () => {
    const local = (file: string): string[] =>
      [...read(file).matchAll(/from '(\.[^']+)'/g)].map((m) => m[1] ?? '');
    expect(local('src/bin.ts')).toEqual(['./server.js']);
    expect(local('src/server.ts')).toEqual([]);
  });

  it('ships files that import only the SDK, the MCP server library, zod and node builtins', () => {
    // So the package depends on these alone (release/check.sh packs no other dependency).
    const allowed = ['@keln.ai/sdk', '@modelcontextprotocol/server', 'zod'];
    const imports = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm;
    for (const file of ['src/bin.ts', 'src/server.ts', 'dist/bin.js', 'dist/server.js']) {
      for (const match of read(file).matchAll(imports)) {
        const specifier = match[1] ?? match[2] ?? match[3] ?? '';
        if (specifier.startsWith('.') || specifier.startsWith('node:') || builtinModules.includes(specifier)) continue;
        const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
        expect(allowed, `${file} imports ${specifier}`).toContain(name);
      }
    }
  });

  it('starts its changelog at this version', () => {
    const first = read('CHANGELOG.md').split('\n').find((line) => line.startsWith('## '));
    expect(first?.split(' ')[1]).toBe(pkg.version);
  });
});

describe('the text the package ships', () => {
  it('has no em-dashes', () => {
    for (const file of shippedText) expect(read(file).includes('\u2014'), file).toBe(false);
  });

  it('tells a Windows user how to find npx', () => {
    expect(read('README.md')).toContain('`where npx` on Windows');
  });
});
