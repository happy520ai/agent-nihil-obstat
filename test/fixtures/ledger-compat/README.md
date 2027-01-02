# Ledger Cross-Version Compatibility Fixtures

Permanent offline regression fixtures generated from the official published GitHub Release tarballs (`v0.1.0-alpha.0` and `v0.1.0`). CI runs `test/unit/ledger-version-compat.test.ts` completely offline against these committed files.

## Published Release Sources & Verified SHA-256

| Release Tag | Tarball | GitHub Release URL | SHA-256 |
|---|---|---|---|
| `v0.1.0-alpha.0` | `agent-nihil-obstat-0.1.0-alpha.0.tgz` | `https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0-alpha.0/agent-nihil-obstat-0.1.0-alpha.0.tgz` | `77c298e01b186c2a937a71cc7694daa55fec42da322dc68500de5472d5c9b076` |
| `v0.1.0` | `agent-nihil-obstat-0.1.0.tgz` | `https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0/agent-nihil-obstat-0.1.0.tgz` | `b5fa6ae7df267465c301b8161f70ada08dd4ff510146585e98a3af7b3fee09ed` |

## Reproducing / Regenerating Fixtures

```bash
node scripts/generate-compat-fixtures.ts --download
# Or offline from pre-downloaded tarballs:
node scripts/generate-compat-fixtures.ts \
  --tarball-alpha /path/to/agent-nihil-obstat-0.1.0-alpha.0.tgz \
  --tarball-v010 /path/to/agent-nihil-obstat-0.1.0.tgz
```

## Real Published `v0.1.0` Behavior on Future Events (Recorded Output)

Because `v0.1.0` is already published and immutable, reading a ledger containing an unknown future event kind (`future.record_added`) inside a checksum-verified batch produces:

- **Library (`Ledger.open` / `replayLedger`)**:
  ```text
  LedgerIntegrityError {
    code: 'LEDGER_INTEGRITY',
    message: 'Corrupt batch 01KF0000000000000000000098: unexpected record at byte 965 (segment 2026-01-02T00-00-00-000Z-seed.jsonl)'
  }
  ```
- **CLI (`ano brief --root <tmp>`)**:
  ```text
  exit status: 1
  stderr: Corrupt batch 01KF0000000000000000000098: unexpected record at byte 965 (segment 2026-01-02T00-00-00-000Z-seed.jsonl)
  ```
- **Top-level unknown record (`{"record":"ledger.version",...}`)**:
  ```text
  LedgerIntegrityError {
    code: 'LEDGER_INTEGRITY',
    message: 'Unknown committed record at byte 0 (segment 2027-01-02T00-00-00-000Z-future.jsonl)'
  }
  ```
- **Backward-readability check**: published `v0.1.0` cleanly reads a ledger written by the current version containing `.ano/ledger/format.json` and version fields on `segment.started.payload` as long as all committed event kinds belong to the v0.1.0 vocabulary.
