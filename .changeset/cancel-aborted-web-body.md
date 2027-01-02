---
'@tus/server': patch
---

Cancel the request body stream when a `handleWeb` upload is aborted by its signal so producers can release resources
