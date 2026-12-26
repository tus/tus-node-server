---
'@tus/server': patch
---

Fix three examples in the README: Next.js App router (`server.handleWeb` was called without
its server), Koa (uploads could not be created) and access control (the token was never
found).
