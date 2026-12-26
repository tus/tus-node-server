---
'@tus/server': patch
---

Do not let a request take a lock of `MemoryLocker` if it was aborted before it asked for the
lock, for example while `onIncomingRequest` was running.
