---
"@tus/file-store": patch
---

Return 404 when removing an ID that refers to the metadata file of an upload instead of an upload. Uploads with a custom ID ending in `.json` can still be removed.
