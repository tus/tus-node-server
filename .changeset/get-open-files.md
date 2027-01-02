---
'@tus/server': patch
---

Always close the stored file when a `GET` request fails or is cancelled, and respond with a 500 to responses with invalid headers
