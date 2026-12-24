---
"@tus/server": patch
---

Respect the `X-HTTP-Method-Override` header again. Since 2.0.0 the server ignored it, so
clients that cannot send `PATCH` requests, such as tus-java-client outside Android, could not
upload.
