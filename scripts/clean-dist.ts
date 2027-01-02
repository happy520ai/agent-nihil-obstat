import { rm } from 'node:fs/promises';

// tsc never deletes output. Without this, a moved or deleted source keeps
// shipping its old compiled file in the package.
await rm(new URL('../dist/', import.meta.url), { recursive: true, force: true });
