---
'@tus/s3-store': patch
---

Retry updating the `Tus-Completed` tag on `HEAD` when a previous completion finished the S3 object but failed to update `.info` metadata
