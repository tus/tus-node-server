# @tus/server

## 2.4.19

### Patch Changes

- a07c7e5: Always close the stored file when a `GET` request fails or is cancelled, and respond with a 500 to responses with invalid headers
- a07c7e5: Fix the 500 response for downloads of uploads whose `filename` has characters outside Latin-1

## 2.4.18

### Patch Changes

- 4c42cb2: Accept a `PATCH` request that repeats the `Upload-Length` an upload already has, instead of
  answering 400. Some clients, such as tus-js-client 4, do this when they resume an upload with
  a deferred length after a lost connection. Another length is still refused

## 2.4.17

### Patch Changes

- 941f6cd: Fix missing `Location` and other response headers in Next.js Pages API routes with compression enabled

## 2.4.16

### Patch Changes

- c4f6880: Do not save a deferred length that equals the current offset when the same request sends more
  data without a `Content-Length`. The request got 413, but the upload looked finished after
  that, without the data that followed.

## 2.4.15

### Patch Changes

- 9114a3d: Run `onUploadFinish` and `POST_FINISH` if a `HEAD` request finishes an upload. With `@tus/s3-store`,
  this happens if S3 stored all bytes but completing the upload failed before. Clients report success
  after that request, but the app was never told about the upload.
  
  Your hook and listeners can now get a `HEAD` request. The `status_code` and `headers` that the hook
  returns are used for the response, but not the `body`, and not headers that the server has set
  itself. If the hook fails, the `HEAD` request fails, and clients may send the file again as a new
  upload.

## 2.4.14

### Patch Changes

- 4438540: Stores can set `needsCompletion` on the upload that `getUpload` returns, if all bytes are stored
  but the upload still has to be finished. `HEAD` requests then finish it with an empty `write`
  before they report the offset, or respond with 410 if it expired. Nothing changes for stores that
  do not set it.
- Updated dependencies [4438540]
  - @tus/utils@0.7.8

## 2.4.13

### Patch Changes

- aada7cd: Document that `onUploadFinish` and `POST_FINISH` can run more than once for the same upload.
- aada7cd: Do not store all bytes of an upload when the client sends more than `Upload-Length` without a
  `Content-Length`. The request got 413, but the upload could look finished after that, so
  clients did not send another request and `onUploadFinish` and `POST_FINISH` never ran.
- Updated dependencies [aada7cd]
  - @tus/utils@0.7.7

## 2.4.12

### Patch Changes

- 97054c1: Send `Cache-Control: no-store` with error responses to `HEAD` requests too. Caches may store
  a 404 or 410 without it.
- 97054c1: Respond with 415 instead of 400 to `PATCH` requests with another `Content-Type` than
  `application/offset+octet-stream`, as the protocol recommends.
- 97054c1: Respond with 412 and `Tus-Version` when the version in `Tus-Resumable` is not supported, as
  the protocol requires. It answered 400 without `Tus-Version`.

## 2.4.11

### Patch Changes

- 200f84c: Do not send the messages of unexpected errors to clients. They can contain internal details,
  such as paths or the AWS account. If a hook throws an error whose message clients should see,
  give it a `status_code` or a `body`. `onResponseError` still receives the original error.
- 5022c7c: Stop a request that is passed to `handleWeb()` when its `signal` aborts, for example because
  the client disconnected. It kept the lock of the upload until another request asked for it.

## 2.4.10

### Patch Changes

- c2e7bc9: Do not let a request take a lock of `MemoryLocker` if it was aborted before it asked for the
  lock, for example while `onIncomingRequest` was running.
- caf19af: Fix `POST` requests that finish an upload failing with 410 or 404 if `onUploadFinish` moves
  or deletes the file and the store has an expiration period.
- 7915377: Fix three examples in the README: Next.js App router (`server.handleWeb` was called without
  its server), Koa (uploads could not be created) and access control (the token was never
  found).
- 9fbf6d3: Delete finished uploads from S3. `DELETE` answered 404 and left the object and its `.info`
  behind, because S3 has no multipart upload to abort anymore. Set
  `disableTerminationForFinishedUploads` if clients should not be able to delete finished
  uploads. If S3 fails to delete something, another `DELETE` can now remove the rest.
  
  An upload that another request has finished is no longer deleted when a late request fails
  to complete it on S3 servers such as MinIO.
- Updated dependencies [9fbf6d3]
  - @tus/utils@0.7.6

## 2.4.9

### Patch Changes

- be24062: Accept `onUploadCreate` and `onUploadFinish` hooks that return nothing in `POST` requests,
  like `PATCH` already does. They used to cause a 500 response after the hook had run.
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
- fe104b6: `MemoryLocker` waits for the lock to be released instead of checking for it on every turn
  of the event loop, which kept a CPU core busy. A waiting request now calls the
  `requestRelease` callback of the lock holder once instead of repeatedly.
- a840c2b: Respect the `X-HTTP-Method-Override` header again. Since 2.0.0 the server ignored it, so
  clients that cannot send `PATCH` requests, such as tus-java-client outside Android, could not
  upload.
- Updated dependencies [ad4477e]
  - @tus/utils@0.7.5

## 2.4.8

### Patch Changes

- a1dbaa6: Document that `onIncomingRequest` is not invoked for custom routes added with `server.get()`.
- 8283bfb: Reject a PATCH whose offset plus Content-Length exceeds its newly declared upload length before persisting that declaration.
- 8b742fd: Simplify the regular expression that validates the `filetype` metadata of an upload. It accepts the same values as before.
- Updated dependencies [7f95d32]
  - @tus/utils@0.7.4

## 2.4.7

### Patch Changes

- b4da88a: Allow HEAD requests for completed uploads after their original expiration deadline. Unfinished uploads continue to return 410 Gone after expiration.
- a7bfaa4: Finalize zero-length uploads before calling `onUploadFinish` or emitting `POST_FINISH`. Ordinary POST requests with `Upload-Length: 0` now call the store's `write` method with an empty stream at offset 0, so stores can complete the empty object.
- 4f7b9ad: Remove the unused `set-cookie-parser` dependency.
- Updated dependencies [15e647e]
  - @tus/utils@0.7.3

## 2.4.6

### Patch Changes

- 13486ed: Use the existing `CancellationContext` return type for `Server.createContext` so declaration generation succeeds with newer Node.js typings. This preserves the existing context shape and runtime behavior.

## 2.4.5

### Patch Changes

- 4493247: Set CORS headers before the 412 Tus-Resumable check and header-validation 400s so browsers can read those responses.

## 2.4.4

### Patch Changes

- 92db7b8: Stop delayed `POST_RECEIVE` events from firing after an upload write settles, and skip
  progress tracking for writes that start without `POST_RECEIVE` listeners. Use `POST_FINISH`
  when a terminal upload notification is required.
- 0cf2903: Fix a crash when a response hook returns a null-body status (204, 205, or 304).
- 6757b9e: Stop hanging when a request body stream errors, and treat that failure as an aborted request instead of exposing runtime error details.

## 2.4.3

### Patch Changes

- 7d6f382: Use the precomputed `EXPOSED_HEADERS` constant for the default `Access-Control-Expose-Headers` value instead of rebuilding it on every request.
- d2489f2: Reject encoded path separators and NUL bytes in default upload IDs, and prevent file store paths from escaping their configured directory. Applications using nested IDs must provide a custom `getFileIdFromRequest`.
- 42bc9da: Ensure `PostHandler` `onUploadFinish` hook headers override response defaults correctly.
- Updated dependencies [d2489f2]
  - @tus/utils@0.7.1

## 2.4.2

### Patch Changes

- 5bce3d7: Allow `allowedOrigins` to be a function for dynamic origin validation.

## 2.4.1

### Patch Changes

- 35654c8: Bump srvx from 0.8.9 to 0.11.13

## 2.4.0

### Minor Changes

- 43152b5: Require @redis/client ^5.0.0 for the RedisKvStore

### Patch Changes

- Updated dependencies [43152b5]
  - @tus/utils@0.7.0

## 2.3.0

### Minor Changes

- 6e5e57e: Update srvx

## 2.2.1

### Patch Changes

- 7b719ea: Handle request cancellation gracefully on Node.js runtime

## 2.2.0

### Minor Changes

- 1768b06: Introduce `exposedHeaders` option for custom Access-Control-Expose-Headers

## 2.1.0

### Minor Changes

- a128e97: Use srvx for convert Node.js req/res to Request/Response. This also comes with a performance boost. When using `server.handle()` in a Node.js environment, you can now access the orignal req/res via `req.node.req`/`req.node.res`.

### Patch Changes

- aa1e221: Fix unhandled promise rejection when converting a web stream to a Node.js stream when a client disconnects
- b163a62: Correctly return upload-offset header as a string instead of number

## 2.0.0

### Major Changes

- 0f063d9: Change required Node.js version from 16 to 20.19.0
- 51419da: - Introduce `handleWeb(req: Request)` to integrate into meta frameworks
  (such as Next.js, Nuxt, React Router, SvelteKit, etc) and other Node.js compatible runtime environments.
  - All events and hooks now emit `Request`/`Response` instead of `http.IncomingMessage`/`http.ServerResponse`.
  - The function version of the options `maxSize`, `generateUrl`, `getFileIdFromRequest`, `namingFunction`, `locker`
    also now use `Request`/`Response`.
  - Your `onUploadCreate` and `onUploadFinish` hooks no longer need to return the response object.
    - If you want to change the metadata in `onUploadCreate` you can return `Promise<{ metadata: Record<string, string> }>`.
      This will will internally merge the existing metadata with the new metadata.
    - `onUploadFinish` can return `Promise<{ status_code?: number headers?: Record<string, string | number> body?: string }>`
- f190875: - `POST_RECEIVE_V2` has been renamed to `POST_RECEIVE`. The deprecated version of `POST_RECEIVE` has been removed.
- 7a5a60d: Make this package ESM-only instead of CommonJS. Since Node.js >= 20.19.0 you can `require(esm)` so you can consume this package even if you don't ESM yourself yet.

### Patch Changes

- Updated dependencies [0f063d9]
- Updated dependencies [f190875]
- Updated dependencies [7a5a60d]
  - @tus/utils@0.6.0

## 1.10.2

### Patch Changes

- 06954ac: Don't use AbortSignal.any to fix memory leak in older Node.js versions and to not break version support.

## 1.10.1

### Patch Changes

- 42c6267: Consistent cancellation across streams and locks, fixing lock on file never being unlocked when the request ends prematurely.
- Updated dependencies [42c6267]
  - @tus/utils@0.5.1

## 1.10.0

### Minor Changes

- 8f19a53: Add ioredis as optional dependency

### Patch Changes

- f465a0f: Send Tus-Version header in OPTIONS
- Updated dependencies [8f19a53]
  - @tus/utils@0.5.0

## 1.9.0

### Minor Changes

- a3c3a99: add Content-Type and Content-Disposition headers on GetHandler.send response

## 1.8.0

### Minor Changes

- de28c6e: Publish source maps and declaration maps
- ca03351: - Add `allowedCredentials` option for the Access-Control-Allow-Credentials header
  - Add `allowedOrigins` option for setting domains in Access-Control-Allow-Origin

### Patch Changes

- Updated dependencies [de28c6e]
  - @tus/utils@0.4.0

## 1.7.0

### Minor Changes

- ea2bf07: Add `lastPath` argument to `getFileIdFromRequest` to simplify a common use
  case.

### Patch Changes

- Updated dependencies [117e1b2]
  - @tus/utils@0.3.0

## 1.6.0

### Minor Changes

- 60698da: Introduce POST_RECEIVE_V2 event, which correctly fires during the stream write
  rather than after it is finished
- 0f90980: Allow onUploadFinish hook to override response data

### Patch Changes

- Updated dependencies [60698da]
  - @tus/utils@0.2.0

## 1.5.0

### Minor Changes

- 9967900: Add `lockDrainTimeout` option
- 9967900: Allow onUploadCreate hook to override metadata

## 1.4.2

### Patch Changes

- 54b7321: Document `locker` option and fix dead links in README

## 1.4.1

### Patch Changes

- 29a3644: Fix incorrectly published package

## 1.4.0

### Minor Changes

- 1a4339a: Support async `namingFunction`
- a896d25: Add new @tus/utils dependency to replace @tus/server peer dependency

### Patch Changes

- Updated dependencies [a896d25]
  - @tus/utils@0.1.0
