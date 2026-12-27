---
'@tus/gcs-store': patch
---

Do not store data twice or mix it if two requests write to the same upload, or if a response from
Google Cloud Storage is lost. Save the data and the metadata in one step, so that an upload can't
lose its metadata anymore, which made it impossible to resume and stopped the server. Keep the
upload if its first write fails, and respond with 404 for objects that are not uploads.
