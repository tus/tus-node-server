---
'@tus/azure-store': patch
---

Always ask Azure for the current state of an upload instead of using a cache. If a declared
length could not be saved, the upload could look finished until the server restarted. With
several servers, an outdated offset could also stop an upload from being continued. The `cache`
option is not used anymore. Compared to a cached upload, `HEAD` needs one more call to Azure,
and `PATCH` normally up to three. If you use a SAS token, it needs the read permission.
