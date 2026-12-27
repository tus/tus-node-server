---
'@tus/azure-store': patch
---

Do not store data twice if a response from Azure is lost. The Azure SDK then sends the request
again, which corrupted the upload without an error. Also respond with an error when a request
fails or Azure does not store its data. Before, the request could stay without a response, the
upload stayed locked, and the server could stop because of an unhandled rejection.
