---
'@tus/server': patch
---

Send `Cache-Control: no-store` with error responses to `HEAD` requests too. Caches may store
a 404 or 410 without it.
