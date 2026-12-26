---
'@tus/s3-store': patch
---

Do not cache a declared upload length before it is saved to `.info`. If saving failed, the
upload could be finished without a length in `.info`, and every `HEAD` request after that
got a 500 response.
