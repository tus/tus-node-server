---
'@tus/file-store': patch
'@tus/s3-store': patch
'@tus/server': patch
'@tus/utils': patch
---

Do not delete an upload that a request is still writing to in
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
