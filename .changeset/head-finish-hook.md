---
'@tus/server': patch
---

Run `onUploadFinish` and `POST_FINISH` if a `HEAD` request finishes an upload. With `@tus/s3-store`,
this happens if S3 stored all bytes but completing the upload failed before. Clients report success
after that request, but the app was never told about the upload.

Your hook and listeners can now get a `HEAD` request. The `status_code` and `headers` that the hook
returns are used for the response, but not the `body`, and not headers that the server has set
itself. If the hook fails, the `HEAD` request fails, and clients may send the file again as a new
upload.
