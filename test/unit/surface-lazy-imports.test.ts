import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('S1-04 MCP/CLI lazy imports for WASM & heavy scanners', () => {
  it('keeps static value imports out of surface/service.ts and surface/mcp.ts', () => {
    const serviceSrc = readFileSync(resolve('src/surface/service.ts'), 'utf8');
    const mcpSrc = readFileSync(resolve('src/surface/mcp.ts'), 'utf8');

    const forbiddenStatic = [
      /^\s*import\s+(?!type\b).*from\s+['"]\.\.\/structure\/(store|analysis|risk)\.ts['"]/m,
      /^\s*import\s+(?!type\b).*from\s+['"]\.\.\/gate\/(verify|blast)\.ts['"]/m,
      /^\s*import\s+(?!type\b).*from\s+['"]\.\.\/audit\/index\.ts['"]/m,
      /^\s*import\s+(?!type\b).*from\s+['"]\.\/readiness\.ts['"]/m,
      /^\s*import\s+(?!type\b).*from\s+['"]\.\.\/connect\/index\.ts['"]/m,
    ];
    for (const pattern of forbiddenStatic) {
      assert.equal(pattern.test(serviceSrc), false, `service.ts must lazy-load ${pattern}`);
      assert.equal(pattern.test(mcpSrc), false, `mcp.ts must lazy-load ${pattern}`);
    }
  });

  it('does not load web-tree-sitter when starting MCP or running note/recall/source-read brief', () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s1-lazy-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'lazy-fixture', version: '0.0.1' }));
    writeFileSync(join(root, 'src', 'index.ts'), 'export const x = 1;\n');
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'lazy@example.invalid'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Lazy'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root, stdio: 'ignore' });

    const script = `
      import { createRequire } from 'node:module';
      import { createMcpServer } from './src/surface/mcp.ts';
      import { brief, note, recall } from './src/surface/service.ts';
      const root = ${JSON.stringify(root)};
      const server = createMcpServer(root);
      await note(root, { kind: 'memory', text: 'lazy note', anchor: { file: 'src/index.ts' }, idem_key: 'lazy-1' });
      await recall(root, { keyword: 'lazy' });
      await brief(root, { source_read: true, source_all_events: true });
      const req = createRequire(import.meta.url);
      const loaded = Object.keys(req.cache);
      const hasTreeSitter = loaded.some((p) => p.includes('web-tree-sitter'));
      console.log(JSON.stringify({ hasTreeSitter, serverCreated: Boolean(server) }));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: resolve('.'),
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout.trim()) as { hasTreeSitter: boolean; serverCreated: boolean };
    assert.equal(parsed.serverCreated, true);
    assert.equal(parsed.hasTreeSitter, false);
  });
});
