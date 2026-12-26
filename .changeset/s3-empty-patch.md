---
'@tus/s3-store': patch
---

Accept a `PATCH` without data after the last byte of a finished upload. It answered 500,
which failed uploads of empty files from clients that always send a `PATCH`, such as
tus-java-client before 0.5.3. Like with the other stores, `onUploadFinish` and `POST_FINISH`
run again for such a request.
