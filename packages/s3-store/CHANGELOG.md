# @tus/s3-store

## 2.1.7

### Patch Changes

- b66b96f: Clean up the remaining expired uploads if one of them can not be deleted. Since 2.1.2,
  `server.cleanUpExpiredUploads()` stopped at the page of the first upload whose lock or
  deletion failed, so later uploads were never cleaned up while it kept failing. The first
  error is still thrown, but only after every expired upload was tried.

## 2.1.6

### Patch Changes

- 4438540: Do not report an upload as finished while its object is missing. If S3 stored all bytes but
  completing the multipart upload failed, `HEAD` returned the full offset, so clients reported
  success without an object. `HEAD` now completes such an upload first, and fails if that fails.
  This needs the version of `@tus/server` that is released together with this one. As before,
  `onUploadFinish` does not run for a `HEAD` request.
  
  A `PATCH` or `POST` also no longer fails if S3 completed the upload, but its answer was lost and
  the retry of the AWS SDK found no multipart upload. It succeeds if the object has the parts of this
  request, and `onUploadFinish` runs.
- Updated dependencies [4438540]
  - @tus/utils@0.7.8

## 2.1.5

### Patch Changes

- 358e4e4: Accept a `PATCH` without data after the last byte of a finished upload. It answered 500,
  which failed uploads of empty files from clients that always send a `PATCH`, such as
  tus-java-client before 0.5.3. Like with the other stores, `onUploadFinish` and `POST_FINISH`
  run again for such a request.

## 2.1.4

### Patch Changes

- 9fbf6d3: Delete finished uploads from S3. `DELETE` answered 404 and left the object and its `.info`
  behind, because S3 has no multipart upload to abort anymore. Set
  `disableTerminationForFinishedUploads` if clients should not be able to delete finished
  uploads. If S3 fails to delete something, another `DELETE` can now remove the rest.
  
  An upload that another request has finished is no longer deleted when a late request fails
  to complete it on S3 servers such as MinIO.
- Updated dependencies [9fbf6d3]
  - @tus/utils@0.7.6

## 2.1.3

### Patch Changes

- f00a5c7: Do not cache a declared upload length before it is saved to `.info`. If saving failed, the
  upload could be finished without a length in `.info`, and every `HEAD` request after that
  got a 500 response.
- bf440fa: Fix an expired upload being reported as complete if `server.cleanUpExpiredUploads()` deleted it but could not remove it
  from the cache. The cache is now also cleared before the multipart upload is aborted, so the next cleanup tries again.
- 3095992: Do not report an upload as missing when S3 fails to return its `.info` object. A temporary
  error, such as `SlowDown`, got a 404 response, after which clients give up on the upload and
  forget its URL. Only a missing object gets a 404 response now, other errors get a 500
  response.
  
  S3 answers `AccessDenied` instead of `NoSuchKey` for a missing object if the credentials do
  not have the `s3:ListBucket` permission. Add it if requests for unknown uploads now get a
  500 response.

## 2.1.2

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
- Updated dependencies [ad4477e]
  - @tus/utils@0.7.5

## 2.1.1

### Patch Changes

- 956d68d: Reject a write when the request stream fails while the incomplete part is loading, instead of never responding. A chunked `PATCH` larger than the remaining upload length now gets a 413 response.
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
- 7f95d32: Keep late and failed S3 writes from corrupting a resumed upload. S3 cannot refuse a write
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
- Updated dependencies [7f95d32]
  - @tus/utils@0.7.4

## 2.1.0

### Minor Changes

- 697bebf: Forward the `contentEncoding` upload metadata to S3 as `Content-Encoding` when creating the multipart upload, matching `contentType` and `cacheControl`.

### Patch Changes

- 15e647e: Update cached metadata after declaring a deferred upload length so uploads can finish with caches that return copies such as RedisKvStore, IoRedisKvStore and FileKvStore.
  `remove` now awaits cache eviction so a failing cache rejects the termination instead of causing an unhandled rejection.
  Expiration cleanup also evicts cached metadata.
- Updated dependencies [15e647e]
  - @tus/utils@0.7.3

## 2.0.9

### Patch Changes

- 6498076: Delete the incomplete part object (`<id>.part`) when removing an upload so terminating an upload that has a pending sub-minimum-size chunk no longer leaves an orphaned object in the bucket.
- Updated dependencies [206f892]
- Updated dependencies [73bd7f0]
  - @tus/utils@0.7.2

## 2.0.8

### Patch Changes

- ecd2bbb: Close temporary part file readers after S3 uploads succeed or fail, and remove the downloaded incomplete part when deleting it from S3 fails, preventing file descriptor and disk space leaks.

## 2.0.7

### Patch Changes

- 8107262: Stop reporting an upload as complete when listing its parts fails with a generic `NotFound`, which the AWS SDK assigns to any 404 without an S3 error code. Only `NoSuchUpload` and `NoSuchKey` indicate a finished multipart upload, as before 2.0.6.

## 2.0.6

### Patch Changes

- 69253d9: Return a file-not-found error when S3 reports that an upload or object does not exist

## 2.0.5

### Patch Changes

- 185447d: vendor semaphore implementation

## 2.0.4

### Patch Changes

- 8c1c03a: Bump @aws-sdk/client-s3 from ^3.758.0 to ^3.1045.0

## 2.0.3

### Patch Changes

- 0f3ec0c: Handle zero byte uploads gracefully
- Updated dependencies [43152b5]
  - @tus/utils@0.7.0

## 2.0.2

### Patch Changes

- 85ec849: Ensure deferred promises are never uncaught

## 2.0.1

### Patch Changes

- 011ac76: Fix offset being returned as `NaN` when there are no S3 parts found

## 2.0.0

### Major Changes

- 0f063d9: Change required Node.js version from 16 to 20.19.0
- 7a5a60d: Make this package ESM-only instead of CommonJS. Since Node.js >= 20.19.0 you can `require(esm)` so you can consume this package even if you don't ESM yourself yet.

### Patch Changes

- Updated dependencies [0f063d9]
- Updated dependencies [f190875]
- Updated dependencies [7a5a60d]
  - @tus/utils@0.6.0

## 1.9.1

### Patch Changes

- 274a0d1: Bump @aws-sdk/client-s3 from 3.717.0 to 3.758.0
- 81eb03a: Add missing documentation for `maxMultipartParts` option added in #712
- c8e78bd: Fix unhandled promise rejection when uploading a part fails, in which case we returned too early, leaving other parts running in the background.

## 1.9.0

### Minor Changes

- 7db2f17: Add `maxMultipartParts` option. This can be used when using S3-compatible storage provider with different part number limitations.

## 1.8.0

### Minor Changes

- 6351485: Add `minPartSize` option. This can be used alongside `partSize` to guarantee that all non-trailing parts are _exactly_ the same size, which is required for Cloudflare R2.

### Patch Changes

- c970858: Fix zero byte files only storing a .info file. Now correctly stores an empty file.

## 1.7.0

### Minor Changes

- b1c07bc: Change private modifier to protected

### Patch Changes

- 8236c05: Bump @aws-sdk/client-s3 from 3.703.0 to 3.717.0
- Updated dependencies [42c6267]
  - @tus/utils@0.5.1

## 1.6.2

### Patch Changes

- 32d847d: Fix increment for part numbers
- fdad8ff: Bump @aws-sdk/client-s3 from 3.701.0 to 3.703.0

## 1.6.1

### Patch Changes

- Updated dependencies [8f19a53]
  - @tus/utils@0.5.0

## 1.6.0

### Minor Changes

- de28c6e: Publish source maps and declaration maps

### Patch Changes

- Updated dependencies [de28c6e]
  - @tus/utils@0.4.0

## 1.5.0

### Minor Changes

- 117e1b2: Add basic storage information to the Upload model. You can now access
  `upload.storage` which has `type` (`file`, `s3`, `gcs`), `path`, and when applicable
  `bucket`.

### Patch Changes

- Updated dependencies [117e1b2]
  - @tus/utils@0.3.0

## 1.4.3

### Patch Changes

- Updated dependencies [60698da]
  - @tus/utils@0.2.0

## 1.4.2

### Patch Changes

- 54b7321: Fix dead links in README

## 1.4.1

### Patch Changes

- 29a3644: Fix incorrectly published package

## 1.4.0

### Minor Changes

- 0393e75: Introduce backpressure to avoid writing more temporary files to disk than we
  can upload & fix offset calculation by downloading the incomplete part first
- a896d25: Add new @tus/utils dependency to replace @tus/server peer dependency

### Patch Changes

- Updated dependencies [a896d25]
  - @tus/utils@0.1.0
