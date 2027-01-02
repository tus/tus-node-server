---
'@tus/s3-store': patch
---

Clean up the remaining expired uploads if one of them can not be deleted. Since 2.1.2,
`server.cleanUpExpiredUploads()` stopped at the page of the first upload whose lock or
deletion failed, so later uploads were never cleaned up while it kept failing. The first
error is still thrown, but only after every expired upload was tried.
