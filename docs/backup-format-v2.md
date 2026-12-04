# Portable backup format v2

New manual exports, local automatic backups and GitHub backups use the same format:

```text
backup.fvault                 password-encrypted account snapshot
objects/ab/<cipher-hash>.fobj immutable encrypted binary chunks
```

Always transfer the `.fvault` file **and its sibling `objects` directory**. The
encrypted `.object-index` is a local deduplication cache, not required to restore.

The encrypted container remains `fvault: 2`. New snapshots use payload version
`3` for the split entry icon fields: `domain`, original source `icon`, and local
`icon_file`. This version reads payloads 2 and 3; old apps reject payload 3 before
restoring rather than silently losing local icon references.

## Contents and encryption

- Snapshot: all accounts (including trash), sensitive fields, custom fields,
  TOTP secrets, original IDs, dates and order, nested folders, tags and links,
  password history, attachment metadata, portable settings and iOS passthrough.
- Files: decrypt original attachments with the source vault key, then split
  plaintext into 4 MiB chunks. Each unique chunk gets a random AES-256-GCM key and
  IV. Ciphertext SHA-256 determines its object filename. Plaintext hashes and
  object keys are kept inside the encrypted snapshot and encrypted local cache.
- Duplicate content, even from files encrypted with different source IVs, shares
  objects. Later snapshots reuse existing objects. Local icons, selected wallpaper
  and custom-background library files use the same encrypted object store.
- The snapshot uses PBKDF2-SHA256 (150,000 iterations, random salt), a random data
  key, and AES-GCM. Public object IDs are duplicated inside the authenticated
  encrypted payload; mismatched manifests are rejected.
- Backups stop on missing or unreadable source attachments/media. No files are
  silently skipped. Creation reads account tables in a native SQLite transaction
  and rejects concurrent source changes detected after collecting files.

## Restore

New snapshots replace the current vault after the UI confirmation. All objects
are authenticated and checked for size and plaintext/ciphertext hashes. Files
are staged before committing. Attachments are re-encrypted with the **target**
vault's key; wallpaper paths are remapped. Icon files use content-addressed 128px
PNG names, with save leases protecting shared files until references commit.
Their SHA-256 must match the filename during both backup and restore.

The native SQLite transaction compares the original target snapshot, defers
foreign-key checks for nested folders, and replaces the account tables together.
Missing files, corruption, stale target data or SQL errors do not commit. Failed
preparation removes its staged files and leaves current account references intact.
Settings handoff is stored in that same transaction and finished on startup if
the process exits between the database commit and local settings persistence.

Original deletion dates are kept, with a 30-day post-restore trash protection
period so an old snapshot is not immediately purged on first refresh.

The target machine keeps its data directory, master-password/key material and
Windows credentials. GitHub automatic upload is disabled after restore pending
local configuration/re-enabling. Original icon URLs are retained in each entry,
while `icon_file` is backed up with its bytes, including references from trash.
Normal display reads local files. Missing or corrupt network icons are repaired
in the background with bounded requests and persisted failure cooldowns. Older
payloads that stored a local path in `icon` are upgraded to `icon_file`; a source
URL absent from an old backup cannot be reconstructed. Retry state is not portable.
Bundled resources still depend on the installed app version.

Legacy v1 backups still merge accounts. Their attachments contain source-vault
ciphertext without source key metadata. If the current vault cannot decrypt them,
restore stops before writes and asks for a new backup made on the original PC.
Old files cannot be retroactively made fully portable without the original key.

## GitHub transport and retention

- Upload checks local objects first, uploads only missing objects and publishes
  the account snapshot last. Each snapshot upload names its exact local file;
  another timer cannot accidentally substitute a different latest backup.
- Download pins one Git commit and uses the raw Contents media type, including
  snapshots over 1 MB. Native code writes shared chunks directly to disk, checks
  ciphertext hashes and publishes a local snapshot only after its objects exist.
- New account snapshots are capped at 90 MiB; legacy downloads at 100 MiB. Large
  attachments are split into binary objects far below the single-file limit.
  Generation/restore currently processes one attachment at a time in memory;
  an individual attachment must still fit available memory. This is not a
  constant-memory streaming replacement for the original single-tag `.fa` format.
- Snapshot count retention keeps the configured number. Shared objects are
  conservatively retained, including unreferenced objects, to avoid damaging
  historical or concurrently uploaded snapshots. This is **not** a repository
  byte quota. Removing tracked files does not remove them from Git history.

## Verification

```powershell
node scripts/test-backup.mjs
cargo test --manifest-path src-tauri/Cargo.toml --offline backup_ -- --nocapture
npm run build
```

The JS suite uses real application crypto and temporary filesystem fixtures,
with Tauri IPC/SQL replaced at the boundary. It checks multi-chunk attachments,
deduplication across snapshots and machines, different key salts, original file
bytes, missing/corrupt objects, wrong passwords, tampered manifests and portable
account/settings metadata. Native tests exercise SQLite rollback/concurrency
and real HTTP uploads/raw downloads against a local fixture, without GitHub
credentials or changes to a live repository. No desktop GUI automation is used.
