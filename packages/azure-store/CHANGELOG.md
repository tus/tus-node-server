# @tus/azure-store

## 2.0.5

### Patch Changes

- 2738c53: Answer 404 instead of 500 if an upload does not exist, or if its blob has no data of tus.
  Clients can then start a new upload instead of trying again.

## 2.0.4

### Patch Changes

- 338a82e: Do not remove the declared length of an upload if an earlier write saves its metadata late.
  The upload was then complete, but never counted as finished. A length that is declared while
  another request adds data can also not end up below the stored data anymore.
- 338a82e: Always ask Azure for the current state of an upload instead of using a cache. If a declared
  length could not be saved, the upload could look finished until the server restarted. With
  several servers, an outdated offset could also stop an upload from being continued. The `cache`
  option is not used anymore. Compared to a cached upload, `HEAD` needs one more call to Azure,
  and `PATCH` normally up to three. If you use a SAS token, it needs the read permission.

## 2.0.3

### Patch Changes

- 8bdff11: Do not store data twice if a response from Azure is lost. The Azure SDK then sends the request
  again, which corrupted the upload without an error. Also respond with an error when a request
  fails or Azure does not store its data. Before, the request could stay without a response, the
  upload stayed locked, and the server could stop because of an unhandled rejection.
- Updated dependencies [aada7cd]
  - @tus/utils@0.7.7

## 2.0.2

### Patch Changes

- 0973e28: Fix downloads failing when upload metadata is loaded from Azure Blob Storage.
- b603c51: Allow consumers to provide a configured Azure `ContainerClient`.

## 2.0.1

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

## 0.1.3

### Patch Changes

- f47f371: Fix error on saving metadata when it contains non-ASCII characters

## 0.1.2

### Patch Changes

- 37dcd55: Correctly publish dist folder

## 0.1.1

### Patch Changes

- Updated dependencies [8f19a53]
  - @tus/utils@0.5.0

## 0.1.0

### Minor Changes

- 919cd85: Add basic store for Azure
