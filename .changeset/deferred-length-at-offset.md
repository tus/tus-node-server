---
'@tus/server': patch
---

Do not save a deferred length that equals the current offset when the same request sends more
data without a `Content-Length`. The request got 413, but the upload looked finished after
that, without the data that followed.
