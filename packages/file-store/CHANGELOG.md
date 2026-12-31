# @tus/file-store

## 2.1.4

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

## 2.1.3

### Patch Changes

- 72fa73e: Return 404 when removing an ID that refers to the metadata file of an upload instead of an upload. Uploads with a custom ID ending in `.json` can still be removed.
- Updated dependencies [7f95d32]
  - @tus/utils@0.7.4

## 2.1.2

### Patch Changes

- 670e47b: Preserve completed uploads during expiration cleanup by checking the actual file size instead of the persisted metadata offset. Skip uploads that disappear during cleanup.
- Updated dependencies [15e647e]
  - @tus/utils@0.7.3

## 2.1.1

### Patch Changes

- d2489f2: Reject encoded path separators and NUL bytes in default upload IDs, and prevent file store paths from escaping their configured directory. Applications using nested IDs must provide a custom `getFileIdFromRequest`.
- Updated dependencies [d2489f2]
  - @tus/utils@0.7.1

## 2.1.0

### Minor Changes

- 43152b5: Require @redis/client ^5.0.0 for the RedisKvStore

### Patch Changes

- Updated dependencies [43152b5]
  - @tus/utils@0.7.0

## 2.0.0

### Major Changes

- 0f063d9: Change required Node.js version from 16 to 20.19.0
- 7a5a60d: Make this package ESM-only instead of CommonJS. Since Node.js >= 20.19.0 you can `require(esm)` so you can consume this package even if you don't ESM yourself yet.

### Patch Changes

- Updated dependencies [0f063d9]
- Updated dependencies [f190875]
- Updated dependencies [7a5a60d]
  - @tus/utils@0.6.0

## 1.5.1

### Patch Changes

- Updated dependencies [8f19a53]
  - @tus/utils@0.5.0

## 1.5.0

### Minor Changes

- de28c6e: Publish source maps and declaration maps

### Patch Changes

- Updated dependencies [de28c6e]
  - @tus/utils@0.4.0

## 1.4.0

### Minor Changes

- 117e1b2: Add basic storage information to the Upload model. You can now access
  `upload.storage` which has `type` (`file`, `s3`, `gcs`), `path`, and when applicable
  `bucket`.

### Patch Changes

- Updated dependencies [117e1b2]
  - @tus/utils@0.3.0

## 1.3.3

### Patch Changes

- Updated dependencies [60698da]
  - @tus/utils@0.2.0

## 1.3.2

### Patch Changes

- 54b7321: Fix dead links in README

## 1.3.1

### Patch Changes

- 29a3644: Fix incorrectly published package

## 1.3.0

### Minor Changes

- a896d25: Add new @tus/utils dependency to replace @tus/server peer dependency

### Patch Changes

- Updated dependencies [a896d25]
  - @tus/utils@0.1.0
