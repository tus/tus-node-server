---
'@tus/server': patch
---

Include `Tus-Resumable` and CORS headers on the 500 fallback response when Node.js refuses a response header in `handle`
