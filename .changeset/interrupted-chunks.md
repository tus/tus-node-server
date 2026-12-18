---
"@tus/utils": patch
"@tus/s3-store": patch
---

Clean up when the stream fails while `StreamSplitter` starts or finishes a chunk.

- `StreamSplitter` closes and removes a chunk file that opens after the stream was
  destroyed. The file handle used to stay open until it was garbage collected, which is an
  uncaught error on Node 26, and the file stayed on disk.
- `StreamSplitter` does not open a chunk file, and does not emit `chunkStarted` or
  `chunkFinished`, once the stream is destroyed.
- `@tus/s3-store` gives back a part upload permit that is granted after the request stream
  failed. The permit used to be lost, and an instance that lost all of them could not
  upload another part.
- `@tus/s3-store` no longer releases the permit of a part that is still uploading when the
  request stream fails.
