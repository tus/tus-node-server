---
'@tus/server': patch
---

Do not send the messages of unexpected errors to clients. They can contain internal details,
such as paths or the AWS account. If a hook throws an error whose message clients should see,
give it a `status_code` or a `body`. `onResponseError` still receives the original error.
