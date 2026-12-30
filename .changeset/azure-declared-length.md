---
'@tus/azure-store': patch
---

Do not remove the declared length of an upload if an earlier write saves its metadata late.
The upload was then complete, but never counted as finished. A length that is declared while
another request adds data can also not end up below the stored data anymore.
