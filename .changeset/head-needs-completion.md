---
'@tus/server': patch
'@tus/utils': patch
---

Stores can set `needsCompletion` on the upload that `getUpload` returns, if all bytes are stored
but the upload still has to be finished. `HEAD` requests then finish it with an empty `write`
before they report the offset, or respond with 410 if it expired. Nothing changes for stores that
do not set it.
