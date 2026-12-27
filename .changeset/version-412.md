---
'@tus/server': patch
---

Respond with 412 and `Tus-Version` when the version in `Tus-Resumable` is not supported, as
the protocol requires. It answered 400 without `Tus-Version`.
