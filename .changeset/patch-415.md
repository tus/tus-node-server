---
'@tus/server': patch
---

Respond with 415 instead of 400 to `PATCH` requests with another `Content-Type` than
`application/offset+octet-stream`, as the protocol recommends.
