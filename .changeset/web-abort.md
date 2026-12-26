---
'@tus/server': patch
---

Stop a request that is passed to `handleWeb()` when its `signal` aborts, for example because
the client disconnected. It kept the lock of the upload until another request asked for it.
