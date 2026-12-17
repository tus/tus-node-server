---
"@tus/s3-store": patch
---

Keep late S3 writes from corrupting a resumed upload. S3 cannot refuse a write that
arrives after its request lost the upload lock, so the store now checks for one itself.

- The incomplete part is stored with the offset of its first byte (`tus-offset` user
  metadata) and only counts while that is where the uploaded parts end. A stale one is
  ignored and removed by the next write. Incomplete parts without the metadata count as
  before.
- `write` rejects with `ERRORS.INVALID_OFFSET` (409), without writing, when the upload no
  longer ends at the requested offset.
- The upload is completed with the parts the last write listed and uploaded instead of a
  new listing. If S3 answers `InvalidPart` because a part was replaced, the upload is
  removed so the client starts again.
