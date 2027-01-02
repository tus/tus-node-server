---
'@tus/server': patch
---

Return 410 Gone instead of 204 when an unfinished `PATCH` is stopped after the upload has expired
