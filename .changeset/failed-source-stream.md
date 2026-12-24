---
"@tus/s3-store": patch
---

Reject a write when the request stream fails while the incomplete part is loading, instead of never responding. A chunked `PATCH` larger than the remaining upload length now gets a 413 response.
