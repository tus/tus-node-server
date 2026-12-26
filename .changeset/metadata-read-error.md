---
'@tus/s3-store': patch
---

Do not report an upload as missing when S3 fails to return its `.info` object. A temporary
error, such as `SlowDown`, got a 404 response, after which clients give up on the upload and
forget its URL. Only a missing object gets a 404 response now, other errors get a 500
response.

S3 answers `AccessDenied` instead of `NoSuchKey` for a missing object if the credentials do
not have the `s3:ListBucket` permission. Add it if requests for unknown uploads now get a
500 response.
