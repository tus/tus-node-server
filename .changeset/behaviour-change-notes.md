---
'@tus/server': patch
'@tus/s3-store': patch
---

Document behaviour changes in recent patch releases that can affect existing setups:

- Since `@tus/s3-store` 2.1.4, a `DELETE` request for a finished upload deletes the stored file
  on AWS. It answered 404 and kept the file before. Set `disableTerminationForFinishedUploads`
  if clients should not be able to delete finished uploads.
- Since `@tus/server` 2.4.9, the `X-HTTP-Method-Override` header replaces the method of a
  request. A proxy that blocks `DELETE` requests by their method does not stop a `POST` request
  with this header. Clients that send it with every request can no longer create uploads.
- Since `@tus/server` 2.4.11, clients do not get the message of an error that a hook throws
  without a `status_code` or a `body`.

Also set `relativeLocation` in the Next.js and Elysia examples, so that uploads work on HTTPS
pages.
