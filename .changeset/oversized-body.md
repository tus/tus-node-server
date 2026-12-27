---
'@tus/server': patch
'@tus/utils': patch
---

Do not store all bytes of an upload when the client sends more than `Upload-Length` without a
`Content-Length`. The request got 413, but the upload could look finished after that, so
clients did not send another request and `onUploadFinish` and `POST_FINISH` never ran.
