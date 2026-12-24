# @tus/utils

## 0.7.4

### Patch Changes

- 7f95d32: Clean up when the stream fails while `StreamSplitter` starts or finishes a chunk.
  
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

## 0.7.3

### Patch Changes

- 15e647e: Define `KvStore.delete` to succeed for missing keys and implement it in `FileKvStore`.

## 0.7.2

### Patch Changes

- 206f892: Fix `FileKvStore.list()` missing or mispairing uploads whose ids share a prefix (e.g. `id` and `id.j`).
- 73bd7f0: Fix `FileKvStore.list()` to include nested upload IDs. Expiration cleanup now removes existing nested uploads that meet the expiration rules, which were previously skipped.

## 0.7.1

### Patch Changes

- d2489f2: Reject encoded path separators and NUL bytes in default upload IDs, and prevent file store paths from escaping their configured directory. Applications using nested IDs must provide a custom `getFileIdFromRequest`.

## 0.7.0

### Minor Changes

- 43152b5: Require @redis/client ^5.0.0 for the RedisKvStore

## 0.6.0

### Minor Changes

- 0f063d9: Change required Node.js version from 16 to 20.19.0
- f190875: - `POST_RECEIVE_V2` has been renamed to `POST_RECEIVE`. The deprecated version of `POST_RECEIVE` has been removed.
- 7a5a60d: Make this package ESM-only instead of CommonJS. Since Node.js >= 20.19.0 you can `require(esm)` so you can consume this package even if you don't ESM yourself yet.

## 0.5.1

### Patch Changes

- 42c6267: Consistent cancellation across streams and locks, fixing lock on file never being unlocked when the request ends prematurely.

## 0.5.0

### Minor Changes

- 8f19a53: Add IoRedisKvStore & use redis.scan instead of discouraged redis.keys

## 0.4.0

### Minor Changes

- de28c6e: Publish source maps and declaration maps

## 0.3.0

### Minor Changes

- 117e1b2: Add basic storage information to the Upload model. You can now access
  `upload.storage` which has `type` (`file`, `s3`, `gcs`), `path`, and when applicable
  `bucket`.

## 0.2.0

### Minor Changes

- 60698da: Introduce POST_RECEIVE_V2 event, which correctly fires during the stream write
  rather than after it is finished

## 0.1.0

### Minor Changes

- a896d25: Introduce @tus/utils for code sharing between packages
