import { readProjectSourcePage, type SourceFilePage } from './source-read.ts';

export const PM_SESSION_SOURCE_PATH = '.pm/sessions.json' as const;
export const PM_SESSION_SOURCE_PAGE_BYTES = 1_024;

export interface PmSessionSourceRead {
  readonly available: boolean;
  readonly authority: 'authoritative-pm-sessions.json';
  readonly snapshot_id: string | null;
  readonly source_sha256: string | null;
  readonly complete: boolean;
  readonly has_more: boolean;
  readonly next_cursor: string | null;
  readonly page: SourceFilePage | null;
  readonly reason?: string;
  readonly untrusted: true;
}

/** Read original PM session history as exact source bytes; never reshape it into a summary. */
export async function readPmSessionSourcePage(root: string, options: { readonly snapshotId?: string; readonly cursor?: string; readonly pageBytes?: number } = {}): Promise<PmSessionSourceRead> {
  try {
    const page = await readProjectSourcePage(root, {
      file: PM_SESSION_SOURCE_PATH,
      allowPmFile: PM_SESSION_SOURCE_PATH,
      ...(options.snapshotId === undefined ? {} : { snapshotId: options.snapshotId }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      pageBytes: options.pageBytes ?? PM_SESSION_SOURCE_PAGE_BYTES,
    });
    return {
      available: true,
      authority: 'authoritative-pm-sessions.json',
      snapshot_id: page.snapshot_id,
      source_sha256: page.content_sha256,
      complete: page.complete,
      has_more: page.has_more,
      next_cursor: page.next_cursor,
      page,
      untrusted: true,
    };
  } catch (error) {
    return {
      available: false,
      authority: 'authoritative-pm-sessions.json',
      snapshot_id: null,
      source_sha256: null,
      complete: false,
      has_more: false,
      next_cursor: null,
      page: null,
      reason: error instanceof Error ? error.message : String(error),
      untrusted: true,
    };
  }
}
