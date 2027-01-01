---
"@tus/server": patch
---

Accept a `PATCH` request that repeats the `Upload-Length` an upload already has, instead of
answering 400. Some clients, such as tus-js-client 4, do this when they resume an upload with
a deferred length after a lost connection. Another length is still refused
