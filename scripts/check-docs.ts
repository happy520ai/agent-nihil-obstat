import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToolCatalogDoc, toolCatalogDoc } from './tool-catalog-doc.ts';

const expected = await renderToolCatalogDoc();
const actual = await readFile(toolCatalogDoc, 'utf8');
assert.equal(actual.replaceAll('\r\n', '\n'), expected.replaceAll('\r\n', '\n'), '生成文档过期，请运行 npm run gen-docs 并检查 diff');
console.log('Generated tool catalog is current.');
