import { createHash } from 'node:crypto';

export interface KnowledgeSliceDigestInput {
  readonly slice_id: string;
  readonly source_ref: string;
  readonly text: string;
  readonly locator: string;
  readonly fields?: Readonly<Record<string, string>> | null;
  readonly source_digest?: string;
  readonly captured_at?: string;
  readonly valid_from?: string;
  readonly valid_to?: string | null;
  readonly status?: string;
}

function canonical(value: unknown): string {
  if (typeof value !== 'string') return JSON.stringify(value) ?? 'null';
  return value;
}

/** Deterministic digest binding a slice to its provenance (rebuildable). */
export function knowledgeSliceDigest(slice: KnowledgeSliceDigestInput): string {
  return createHash('sha256').update(canonical({
    slice_id: slice.slice_id,
    source_ref: slice.source_ref,
    text: slice.text,
    locator: slice.locator,
    fields: slice.fields ?? {},
  })).digest('hex');
}
