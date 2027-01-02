import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { renderToolCatalogDoc, toolCatalogDoc } from './tool-catalog-doc.ts';

await mkdir(new URL('./', toolCatalogDoc), { recursive: true });
await writeFile(toolCatalogDoc, await renderToolCatalogDoc(), 'utf8');
console.log(`Generated ${fileURLToPath(toolCatalogDoc)}`);
