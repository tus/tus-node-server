---
"@tus/server": patch
---

Preserve the `Location` header when creating an upload through a Next.js Pages API route with compression enabled, so clients can resume the upload.

Buffered responses now finish through Pages compression middleware. Built-in Node.js downloads return HTTP 500 if the file stream fails before any bytes are sent.
