---
'@tus/s3-store': patch
---

Fix an expired upload being reported as complete if `server.cleanUpExpiredUploads()` deleted it but could not remove it
from the cache. The cache is now also cleared before the multipart upload is aborted, so the next cleanup tries again.
