import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { renderToolCatalogDoc, toolCatalogDoc } from './tool-catalog-doc.ts';
import {
  applyClientCompatibilitySection,
  DEFAULT_COMPAT_DOC_PATH,
  DEFAULT_SUPPORT_MATRIX_PATH,
  renderClientCompatibilitySection,
  renderClientSupportMatrixJson,
} from './client-compat-doc.ts';

await mkdir(new URL('./', toolCatalogDoc), { recursive: true });
await writeFile(toolCatalogDoc, await renderToolCatalogDoc(), 'utf8');
console.log(`Generated ${fileURLToPath(toolCatalogDoc)}`);

await writeFile(DEFAULT_SUPPORT_MATRIX_PATH, renderClientSupportMatrixJson(), 'utf8');
console.log(`Generated ${DEFAULT_SUPPORT_MATRIX_PATH}`);

const compatCurrent = await readFile(DEFAULT_COMPAT_DOC_PATH, 'utf8');
const compatNext = applyClientCompatibilitySection(compatCurrent, renderClientCompatibilitySection());
await writeFile(DEFAULT_COMPAT_DOC_PATH, compatNext, 'utf8');
console.log(`Updated generated compatibility matrix in ${DEFAULT_COMPAT_DOC_PATH}`);
