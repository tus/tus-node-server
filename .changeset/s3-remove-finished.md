---
'@tus/s3-store': patch
'@tus/server': patch
'@tus/utils': patch
---

Delete finished uploads from S3. `DELETE` answered 404 and left the object and its `.info`
behind, because S3 has no multipart upload to abort anymore. Set
`disableTerminationForFinishedUploads` if clients should not be able to delete finished
uploads. If S3 fails to delete something, another `DELETE` can now remove the rest.

An upload that another request has finished is no longer deleted when a late request fails
to complete it on S3 servers such as MinIO.
