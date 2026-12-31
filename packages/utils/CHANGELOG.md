# @tus/utils

## 0.7.8

### Patch Changes

- 4438540: Stores can set `needsCompletion` on the upload that `getUpload` returns, if all bytes are stored
  but the upload still has to be finished. `HEAD` requests then finish it with an empty `write`
  before they report the offset, or respond with 410 if it expired. Nothing changes for stores that
  do not set it.

## 0.7.7

### Patch Changes

- aada7cd: Do not store all bytes of an upload when the client sends more than `Upload-Length` without a
  `Content-Length`. The request got 413, but the upload could look finished after that, so
  clients did not send another request and `onUploadFinish` and `POST_FINISH` never ran.

## 0.7.6

### Patch Changes

- 9fbf6d3: Delete finished uploads from S3. `DELETE` answered 404 and left the object and its `.info`
  behind, because S3 has no multipart upload to abort anymore. Set
  `disableTerminationForFinishedUploads` if clients should not be able to delete finished
  uploads. If S3 fails to delete something, another `DELETE` can now remove the rest.
  
  An upload that another request has finished is no longer deleted when a late request fails
  to complete it on S3 servers such as MinIO.

## 0.7.5

### Patch Changes

- ad4477e: Do not delete an upload that a request is still writing to in
  `server.cleanUpExpiredUploads()`. The `PATCH` used to succeed and call `onUploadFinish`
  although the upload was gone.
  
  - The server passes a function to `DataStore#deleteExpired` that runs a callback while
    holding the lock of an upload. `@tus/file-store` and `@tus/s3-store` use it and check that
    the upload is still unfinished before they delete it. Update the store and the server
    together to get the fix. Other stores keep working and can ignore the argument.
  - A request that is writing to an expired upload is asked to stop, like when another request
    needs the lock. The upload is kept if it finishes within `lockDrainTimeout`.
  - An upload that can not be locked in time is skipped until the next cleanup.
  - `@tus/s3-store` no longer aborts an expired multipart upload if S3 could not delete its
    `.info` or `.part` object. The upload could look finished after that.
  - Cleaning up with `@tus/s3-store` now also needs the `s3:ListMultipartUploadParts`
    permission, which uploading already needs.
  - Uploads are still deleted without a lock if `options.locker` is a function.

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
