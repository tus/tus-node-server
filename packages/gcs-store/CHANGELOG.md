# @tus/gcs-store

## 2.0.4

### Patch Changes

- 0c5343c: Fix a crash of the process when Google Cloud Storage answers a download with a temporary error, such as a 503. Also keep all other downloads running when a client stops a download

## 2.0.3

### Patch Changes

- bd3b36a: Do not store data twice or mix it if two requests write to the same upload, or if a response from
  Google Cloud Storage is lost. Save the data and the metadata in one step, so that an upload can't
  lose its metadata anymore, which made it impossible to resume and stopped the server. Keep the
  upload if its first write fails, and respond with 404 for objects that are not uploads.

## 2.0.2

### Patch Changes

- a7bfaa4: Preserve the explicit `contentType` from upload metadata when a write at offset 0 replaces the GCS object, including empty writes.
- Updated dependencies [15e647e]
  - @tus/utils@0.7.3

## 2.0.1

### Patch Changes

- Updated dependencies [43152b5]
  - @tus/utils@0.7.0

## 2.0.0

### Major Changes

- 4a0fe1c: @google-cloud/storage@7 is now required as peer dependency.
- 0f063d9: Change required Node.js version from 16 to 20.19.0
- 7a5a60d: Make this package ESM-only instead of CommonJS. Since Node.js >= 20.19.0 you can `require(esm)` so you can consume this package even if you don't ESM yourself yet.

### Patch Changes

- Updated dependencies [0f063d9]
- Updated dependencies [f190875]
- Updated dependencies [7a5a60d]
  - @tus/utils@0.6.0

## 1.4.2

### Patch Changes

- 8217f5e: Correctly pass the content type from upload.metadata to GCS.

## 1.4.1

### Patch Changes

- Updated dependencies [8f19a53]
  - @tus/utils@0.5.0

## 1.4.0

### Minor Changes

- de28c6e: Publish source maps and declaration maps

### Patch Changes

- Updated dependencies [de28c6e]
  - @tus/utils@0.4.0

## 1.3.0

### Minor Changes

- 117e1b2: Add basic storage information to the Upload model. You can now access
  `upload.storage` which has `type` (`file`, `s3`, `gcs`), `path`, and when applicable
  `bucket`.

### Patch Changes

- Updated dependencies [117e1b2]
  - @tus/utils@0.3.0

## 1.2.2

### Patch Changes

- 86b8b9f: Fix CRC32 error when writing offsetted data to store
- Updated dependencies [60698da]
  - @tus/utils@0.2.0

## 1.2.1

### Patch Changes

- 29a3644: Fix incorrectly published package

## 1.2.0

### Minor Changes

- a896d25: Add new @tus/utils dependency to replace @tus/server peer dependency

### Patch Changes

- Updated dependencies [a896d25]
  - @tus/utils@0.1.0
