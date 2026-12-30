---
'@tus/azure-store': patch
---

Answer 404 instead of 500 if an upload does not exist, or if its blob has no data of tus.
Clients can then start a new upload instead of trying again.
