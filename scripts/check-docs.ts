import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToolCatalogDoc, toolCatalogDoc } from './tool-catalog-doc.ts';
import { verifyClientCompatibilityDocs } from './client-compat-doc.ts';

const expected = await renderToolCatalogDoc();
const actual = await readFile(toolCatalogDoc, 'utf8');
assert.equal(actual.replaceAll('\r\n', '\n'), expected.replaceAll('\r\n', '\n'), '生成文档过期，请运行 npm run gen-docs 并检查 diff');
console.log('Generated tool catalog is current.');

const compatCheck = verifyClientCompatibilityDocs();
assert.equal(
  compatCheck.ok,
  true,
  `客户端兼容矩阵与实测证据不一致，请运行 npm run gen-docs：\n- ${compatCheck.errors.join('\n- ')}`,
);
console.log('Generated client compatibility matrix is current.');
