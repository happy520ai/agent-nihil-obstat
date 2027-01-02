import { createHash, timingSafeEqual } from 'node:crypto';

/** The HTTP server was asked for TLS without usable key material. */
export class HttpTransportConfigError extends Error {
  readonly code = 'TLS_CONFIG_INVALID';

  constructor(message: string) {
    super(`[TLS_CONFIG_INVALID] ${message}`);
    this.name = 'HttpTransportConfigError';
  }
}

/**
 * Constant-time Bearer token check (hashed to fixed 32-byte digests first).
 * Rejects leading/trailing whitespace, missing/empty tokens, and any embedded
 * whitespace or control characters in linear time without regex backtracking.
 */
export function verifyBearerToken(headerValue: string | undefined, expectedToken: string): boolean {
  if (typeof headerValue !== 'string' || !expectedToken) return false;
  if (headerValue.length < 8 || headerValue.slice(0, 6).toLowerCase() !== 'bearer') return false;
  let tokenStart = 6;
  while (tokenStart < headerValue.length && (headerValue[tokenStart] === ' ' || headerValue[tokenStart] === '\t')) {
    tokenStart += 1;
  }
  if (tokenStart === 6 || tokenStart >= headerValue.length) return false;
  for (let i = tokenStart; i < headerValue.length; i += 1) {
    const code = headerValue.charCodeAt(i);
    // Reject ASCII/Unicode whitespace and control characters; tokens must be visible ASCII (0x21..0x7e).
    if (code < 0x21 || code > 0x7e) return false;
  }
  const supplied = headerValue.slice(tokenStart);
  const suppliedHash = createHash('sha256').update(supplied).digest();
  const expectedHash = createHash('sha256').update(expectedToken).digest();
  return timingSafeEqual(suppliedHash, expectedHash);
}

export interface TlsTransportPolicyInput {
  readonly requireTls?: boolean;
  readonly tls?: {
    readonly key?: string | Buffer;
    readonly cert?: string | Buffer;
    readonly ca?: string | Buffer;
  };
}

/** Fail-closed validation for TLS server/client transport configuration. */
export function assertTlsTransportConfig(options: TlsTransportPolicyInput): void {
  if (options.requireTls === true) {
    const key = options.tls?.key;
    const cert = options.tls?.cert;
    if (!key || !cert || key.length === 0 || cert.length === 0) {
      throw new HttpTransportConfigError('requireTls=true requires non-empty tls.key and tls.cert');
    }
  }
}
