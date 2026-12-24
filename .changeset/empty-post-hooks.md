---
'@tus/server': patch
---

Accept `onUploadCreate` and `onUploadFinish` hooks that return nothing in `POST` requests,
like `PATCH` already does. They used to cause a 500 response after the hook had run.
