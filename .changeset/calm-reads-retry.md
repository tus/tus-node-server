---
"@tus/gcs-store": patch
---

Fix a crash of the process when Google Cloud Storage answers a download with a temporary error, such as a 503. Also keep all other downloads running when a client stops a download
