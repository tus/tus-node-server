---
"@tus/s3-store": patch
---

Keep late and failed S3 writes from corrupting a resumed upload. S3 cannot refuse a write
that arrives after its request lost the upload lock, and it completes an upload that has a
part number missing, so the store now checks for both itself.

- The incomplete part is stored with the offset of its first byte (`tus-offset` user
  metadata) and only counts while that is where the uploaded parts end. A stale one is
  ignored and removed by the next write. Incomplete parts without the metadata count as
  before.
- `write` rejects with `ERRORS.INVALID_OFFSET` (409), without writing, when the upload no
  longer ends at the requested offset.
- The upload is completed with the parts the last write listed and uploaded instead of a
  new listing. If S3 answers `InvalidPart` because a part was replaced, the upload is
  removed so the client starts again.
- Parts count up to the first missing part number. A part can be missing when it failed
  while a later part of the same request was stored. The parts after it are replaced by
  empty parts before the next write, so the upload resumes from the missing part.
- A write that resumes from an incomplete part no longer deletes it first. It stays in S3
  until the request has stored the data that replaces it, so a write that fails leaves the
  offset where the client was told it is. The new incomplete part is stored once every
  part of the request is. Incomplete parts without the metadata are deleted first, as
  before.
