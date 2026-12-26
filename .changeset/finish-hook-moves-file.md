---
'@tus/server': patch
---

Fix `POST` requests that finish an upload failing with 410 or 404 if `onUploadFinish` moves
or deletes the file and the store has an expiration period.
