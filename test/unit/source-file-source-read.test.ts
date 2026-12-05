import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  readProjectSourcePage,
  SOURCE_FILE_PAGE_MAX_BYTES,
  SOURCE_FILE_PAGE_MIN_BYTES,
  SourceFileChangedError,
  type SourceFilePage,
} from '../../src/surface/source-read.ts';

async function rootFor(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'ano-source-file-stream-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function reconstruct(root: string, file: string, pageBytes: number, fromEnd: boolean): Promise<{ pages: SourceFilePage[]; bytes: Buffer }> {
  const first = await readProjectSourcePage(root, { file, pageBytes, fromEnd });
  const pages = [first];
  const fragments: Buffer[] = [];
  const append = (page: SourceFilePage) => {
    const bytes = Buffer.from(page.fragment, 'utf8');
    assert.equal(bytes.length, page.fragment_bytes);
    assert.equal(sha256(bytes), page.fragment_sha256);
    fragments.push(bytes);
    assert.ok(bytes.length <= pageBytes);
  };
  append(first);
  let cursor = first.next_cursor;
  while (cursor !== null) {
    const page = await readProjectSourcePage(root, { file, pageBytes, fromEnd, snapshotId: first.snapshot_id, cursor });
    assert.equal(page.snapshot_id, first.snapshot_id);
    assert.equal(page.content_sha256, first.content_sha256);
    assert.equal(page.content_bytes, first.content_bytes);
    assert.equal(page.offset_bytes, fromEnd ? first.content_bytes - fragments.reduce((sum, item) => sum + item.length, 0) : fragments.reduce((sum, item) => sum + item.length, 0));
    append(page);
    pages.push(page);
    cursor = page.next_cursor;
    assert.ok(pages.length < 100, 'paging terminates');
  }
  assert.equal(pages.at(-1)!.complete, true);
  assert.equal(pages.at(-1)!.has_more, false);
  const ordered = fromEnd ? pages.toReversed() : pages;
  return { pages: ordered, bytes: Buffer.concat(ordered.flatMap((page) => [Buffer.from(page.fragment, 'utf8')])) };
}

test('source files above 8 MiB reconstruct byte-exactly in both directions without a size refusal', async (t) => {
  const root = await rootFor(t);
  const file = 'src/above-cache-limit.ts';
  await mkdir(join(root, 'src'), { recursive: true });
  // The first maximum-size page ends inside the emoji, exercising boundary
  // alignment as well as bounded capture of a formerly rejected file size.
  const unit = `${'a'.repeat(SOURCE_FILE_PAGE_MAX_BYTES - 2)}🙂中文\n`;
  const content = unit.repeat(Math.ceil((8 * 1024 * 1024 + 1024) / Buffer.byteLength(unit)));
  const bytes = Buffer.from(content, 'utf8');
  assert.ok(bytes.length > 8 * 1024 * 1024);
  assert.ok(bytes.length < 9 * 1024 * 1024);
  await writeFile(join(root, file), bytes);

  for (const fromEnd of [false, true]) {
    const { pages, bytes: reconstructed } = await reconstruct(root, file, SOURCE_FILE_PAGE_MAX_BYTES, fromEnd);
    assert.ok(pages.length > 1);
    assert.deepEqual(reconstructed, bytes);
    assert.equal(reconstructed.toString('utf8'), content);
    assert.equal(pages[0]!.content_bytes, bytes.length);
    assert.equal(pages[0]!.content_sha256, sha256(bytes));
    assert.equal(pages[0]!.encoding, 'utf-8');
    assert.equal(pages[0]!.untrusted, true);
  }
});

test('large-file continuations rehash the full file and reject same-size, same-mtime mutations', async (t) => {
  const root = await rootFor(t);
  const file = 'src/changed.ts';
  await mkdir(join(root, 'src'), { recursive: true });
  const bytes = Buffer.from(`${'x'.repeat(8 * 1024 * 1024 + 128)}tail`);
  await writeFile(join(root, file), bytes);
  const fixedMtime = new Date('2026-12-01T00:00:00.000Z');
  await utimes(join(root, file), fixedMtime, fixedMtime);
  const first = await readProjectSourcePage(root, { file, pageBytes: SOURCE_FILE_PAGE_MIN_BYTES });
  assert.ok(first.next_cursor);
  assert.equal(first.fragment_bytes, SOURCE_FILE_PAGE_MIN_BYTES);

  const before = await stat(join(root, file));
  const changed = Buffer.from(bytes);
  changed.write('T', changed.length - 5);
  await writeFile(join(root, file), changed);
  await utimes(join(root, file), before.atime, before.mtime);
  const after = await stat(join(root, file));
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  await assert.rejects(
    readProjectSourcePage(root, { file, pageBytes: SOURCE_FILE_PAGE_MAX_BYTES, snapshotId: first.snapshot_id, cursor: first.next_cursor }),
    SourceFileChangedError,
  );

  const cursor = JSON.parse(Buffer.from(first.next_cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
  cursor['offset_bytes'] = 1;
  await assert.rejects(
    readProjectSourcePage(root, { file, cursor: Buffer.from(JSON.stringify(cursor)).toString('base64url') }),
    (error: unknown) => (error as { code?: string }).code === 'SOURCE_CURSOR_INVALID',
  );
});

test('minimum and maximum page sizes handle empty and small UTF-8 files exactly', async (t) => {
  const root = await rootFor(t);
  await writeFile(join(root, 'empty.txt'), '');
  await writeFile(join(root, 'small.txt'), 'a🙂中\n');
  for (const pageBytes of [SOURCE_FILE_PAGE_MIN_BYTES, SOURCE_FILE_PAGE_MAX_BYTES]) {
    for (const [file, content] of [['empty.txt', ''], ['small.txt', 'a🙂中\n']] as const) {
      for (const fromEnd of [false, true]) {
        const { pages, bytes } = await reconstruct(root, file, pageBytes, fromEnd);
        assert.equal(pages.length, 1);
        assert.equal(pages[0]!.fragment, content);
        assert.deepEqual(bytes, Buffer.from(content));
      }
    }
  }
});
