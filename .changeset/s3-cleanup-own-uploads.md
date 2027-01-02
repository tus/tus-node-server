---
'@tus/s3-store': patch
---

Only clean up expired multipart uploads that have a readable tus `.info` object naming that
multipart upload. Previously, `server.cleanUpExpiredUploads()` listed every multipart upload
in the bucket and aborted it unconditionally, which could lose data from unfinished uploads
started by other applications sharing the same bucket. Orphaned multipart uploads without a
`.info` object are now skipped and should be cleaned up with an S3
`AbortIncompleteMultipartUpload` lifecycle rule.

The cleanup now reads the `.info` objects, so a role that only does the cleanup also needs the
`s3:GetObject` permission. Without it, nothing is cleaned up.
