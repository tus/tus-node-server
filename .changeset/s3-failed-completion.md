---
'@tus/s3-store': patch
---

Do not report an upload as finished while its object is missing. If S3 stored all bytes but
completing the multipart upload failed, `HEAD` returned the full offset, so clients reported
success without an object. `HEAD` now completes such an upload first, and fails if that fails.
This needs the version of `@tus/server` that is released together with this one. As before,
`onUploadFinish` does not run for a `HEAD` request.

A `PATCH` or `POST` also no longer fails if S3 completed the upload, but its answer was lost and
the retry of the AWS SDK found no multipart upload. It succeeds if the object has the parts of this
request, and `onUploadFinish` runs.
