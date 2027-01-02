# `@tus/server`

> 👉 **Note**: since 1.0.0 packages are split and published under the `@tus` scope. The
> old package, `tus-node-server`, is considered unstable and will only receive security
> fixes. Make sure to use the new package.

## Contents

- [Install](#install)
- [Use](#use)
- [API](#api)
  - [`new Server(options)`](#new-serveroptions)
  - [`EVENTS`](#events)
- [Examples](#examples)
  - [Example: integrate tus into Express](#example-integrate-tus-into-express)
  - [Example: integrate tus into Koa](#example-integrate-tus-into-koa)
  - [Example: integrate tus into Fastify](#example-integrate-tus-into-fastify)
  - [Example: integrate tus into Next.js](#example-integrate-tus-into-nextjs)
  - [Example: validate metadata when an upload is created](#example-validate-metadata-when-an-upload-is-created)
  - [Process a finished upload in a worker](#process-a-finished-upload-in-a-worker)
  - [Example: store files in custom nested directories](#example-store-files-in-custom-nested-directories)
  - [Example: use with Nginx](#example-use-with-nginx)
- [Types](#types)
- [Compatibility](#compatibility)
- [Contribute](#contribute)
- [License](#license)

## Install

In Node.js >=20.19.0, install with npm:

```bash
npm install @tus/server
```

## Use

A standalone server which stores files on disk.

```js
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";

const host = "127.0.0.1";
const port = 1080;

const server = new Server({
  path: "/files",
  datastore: new FileStore({ directory: "./files" }),
});
server.listen({ host, port });
```

## API

This package exports `Server` and all [`constants`][], [`types`][], [`models`][], and
[`kvstores`][]. There is no default export. You should only need the `Server`, `EVENTS`,
and KV store exports.

### `new Server(options)`

Creates a new tus server with options.

#### `options.path`

The route to accept requests (`string`).

#### `options.maxSize`

Max file size (in bytes) allowed when uploading (`number` |
(`(req: Request, id: string | null) => Promise<number> | number`)). When providing a function
during the OPTIONS request the id will be `null`.

#### `options.allowedCredentials`

Sets `Access-Control-Allow-Credentials` (`boolean`, default: `false`).

#### `options.allowedOrigins`

Trusted origins (`string[]` | `(origin: string) => boolean`).

Sends the client's origin back in `Access-Control-Allow-Origin` if it matches. A function
can be used to evaluate origins dynamically; when it returns `false`, the
`Access-Control-Allow-Origin` header is omitted. When this option is undefined, the header
defaults to `*`; an empty array omits the header.

#### `options.postReceiveInterval`

Interval in milliseconds for sending progress of an upload over
[`POST_RECEIVE`](#eventspost_receive) (`number`).

#### `options.relativeLocation`

Return a relative URL as the `Location` header to the client (`boolean`).

#### `options.respectForwardedHeaders`

Allow `Forwarded`, `X-Forwarded-Proto`, and `X-Forwarded-Host` headers to override the
`Location` header returned by the server (`boolean`).

#### `options.allowedHeaders`

Additional headers sent in `Access-Control-Allow-Headers` (`string[]`).

#### `options.exposedHeaders`

Additional headers sent in `Access-Control-Expose-Headers` (`string[]`).

#### `options.generateUrl`

Control how the upload URL is generated (`(req, { proto, host, path, id }) => string)`)

This only changes the upload URL (`Location` header). If you also want to change the file
name in storage use `namingFunction`. Returning `prefix-1234` in `namingFunction` means
the `id` argument in `generateUrl` is `prefix-1234`.

`@tus/server` expects everything in the path after the last `/` to be the upload id. If
you change that you have to use `getFileIdFromRequest` as well.

A common use case of this function and `getFileIdFromRequest` is to base65 encode a
complex id into the URL.

Checkout the example how to
[store files in custom nested directories](#example-store-files-in-custom-nested-directories).

#### `options.getFileIdFromRequest`

Control how the Upload-ID is extracted from the request
(`(req: Request, lastPath?: string) => string | void`)

By default, it expects everything in the path after the last `/` to be the upload id and
rejects decoded path separators and NUL bytes. `lastPath` is everything after the last
`/`. A custom function is responsible for validating the ID it returns.

Checkout the example how to
[store files in custom nested directories](#example-store-files-in-custom-nested-directories).

#### `options.namingFunction`

Control how you want to name files (`(req: Request, metadata: Record<string, string>) => string | Promise<string>`)

In `@tus/server`, the upload ID in the URL is the same as the file name. This means using
a custom `namingFunction` will return a different `Location` header for uploading and
result in a different file name in storage.

It is important to make these unique to prevent data loss. Only use it if you need to.
Default uses `crypto.randomBytes(16).toString('hex')`.

Checkout the example how to
[store files in custom nested directories](#example-store-files-in-custom-nested-directories).

#### `options.locker`

The locker interface to manage locks for exclusive access control over resources
([`Locker`][] or `(req: Request) => Promise<Locker>`).

By default it uses an in-memory locker ([`MemoryLocker`][]) for safe concurrent access to
uploads using a single server. When running multiple instances of the server, you need to
provide a locker implementation that is shared between all instances (such as a
`RedisLocker`).

In a custom locker, `lock()` must reject with `ERRORS.ERR_LOCK_TIMEOUT` from `@tus/server`
if it cannot get the lock in time.

#### `options.disableTerminationForFinishedUploads`

Disallow the
[termination extension](https://tus.io/protocols/resumable-upload#termination) for
finished uploads. By default, a `DELETE` request for a finished upload deletes the stored
file. (`boolean`)

#### `options.onUploadCreate`

`onUploadCreate` will be invoked before a new upload is created.
(`(req, upload) => Promise<{ metadata?: Record<string, string>}>`).

- If the function returns the (modified) response the upload will be created.
- You can optionally return `metadata` which will merge `upload.metadata`.
- You can `throw` an Object and the HTTP request will be aborted with the provided `body`
  and `status_code` (or their fallbacks).

This can be used to implement validation of upload metadata or add headers.

#### `options.onUploadFinish`

`onUploadFinish` will be invoked after an upload is completed but before a response is
returned to the client
(`(req, upload) => Promise<{ status_code?: number, headers?: Record<string, string | number>, body?: string } | void>`).

- You can optionally return `status_code`, `headers` and `body` to modify the response.
  Note that the tus specification does not allow sending response body nor status code
  other than 204, but most clients support it. Use at your own risk.
- You can `throw` an Object and the HTTP request will be aborted with the provided `body`
  and `status_code` (or their fallbacks).

This can be used to implement post-processing validation.

This function can run more than once for the same upload, also at the same time, so make it
idempotent. A `PATCH` request without data at the end of a finished upload runs it again,
for example when a client did not get the last response. This is also the only way to run it
again after it failed, until the upload expires. Do not rely on clients for that: many send
a `HEAD` request first, see that all data was received, and consider the upload done.
If your app must not miss an upload, also check for finished uploads in another way.
See how to [recover a missed job with `FileStore`](#process-a-finished-upload-in-a-worker).

With `@tus/s3-store`, that `HEAD` request also finishes the upload if S3 failed to do so before.
It then runs this function, so `req` can be a `HEAD` request. The `status_code` and `headers` you
return are used, but not the `body`, because responses to `HEAD` requests have none, and not
headers that the server has set itself. If this function fails then, the `HEAD` request fails
too, but the next one does not run it again. `tus-js-client` may then send the whole file again
as a new upload with another ID.

#### `options.onIncomingRequest`

`onIncomingRequest` is a middleware function invoked before the built-in handlers
(`(req: Request, uploadId: string) => Promise<void>`)

It's not invoked for routes you add with [`server.get()`](#servergetpath-handler), as those
have no upload ID. Do access control for those in the route handler itself.

This can be used for things like access control. You can `throw` an Object and the HTTP
request will be aborted with the provided `body` and `status_code` (or their fallbacks).

#### `options.onResponseError`

`onResponseError` will be invoked when an error response is about to be sent by the
server. you use this function to map custom errors to tus errors or for custom
observability.
(`(req: Request, err: Error) => Promise<{status_code: number; body: string} | void>`)

The message of an error without `status_code` and `body` is not sent to the client, because it
can contain internal details, such as paths or the name of a storage account. Use this function
to log such errors, or run the server with `DEBUG=tus-node-server`.

#### `server.handle(req: http.IncomingMessage, res: http.ServerResponse)`

The main server request handler invoked on every request.
Use this to integrate into your existing Node.js server.

This handler converts `http.IncomingMessage`/`http.ServerResponse` to `Request`/`Response`.
You can still access the Node.js versions via `req.runtime.node.req`/`req.runtime.node.res` in the hooks.

The `X-HTTP-Method-Override` header replaces the method of a request. If a proxy in front of
the server blocks requests by their method, block this header there too.

#### `server.handleWeb(req: Request)`

The main server request handler invoked on every request.
Use this to integrate into a meta framework (such as Next.js app router, Nuxt, React Router, SvelteKit, etc)
or a Node.js compatible runtime based on the web `Request` and `Response` API.

#### `server.get(path, handler)`

You can implement your own `GET` handlers. For instance, to return all files.

[`onIncomingRequest`](#optionsonincomingrequest) is not invoked for these routes. If a route
should not be public, check access inside the handler.

```js
import fs from "node:fs/promises";
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";

const server = new Server({
  path: "/files",
  datastore: new FileStore({ directory: "./files" }),
});

server.get("/uploads", async (req) => {
  if (!(await isAllowed(req))) { // your custom logic
    return new Response("Unauthorized", { status: 401 });
  }
  const files = await fs.readdir(server.datastore.directory);
  // Format and return
});
```

#### `server.listen()`

Start the tus server. Supported arguments are the same as
[`server.listen()`](https://nodejs.org/api/net.html#serverlisten) from `node:net`.

#### `server.cleanUpExpiredUploads()`

Clean up expired uploads. Your chosen datastore must support the [expiration][] extension
for this to work.

Every expired upload is locked with [`options.locker`](#optionslocker) before it is deleted.
A request that is still writing to it gets `options.lockDrainTimeout` milliseconds (3000 by
default) to finish. If it does, the upload is kept. An upload that can not be locked in time
is skipped until the next cleanup.

If `options.locker` is a function, uploads are deleted without a lock because there is no
request to call it with. Only clean up while no uploads are running in that case.

### `EVENTS`

Events to subscribe to (`Object<string>`).

You can listen for events by using the `.on()` method on the `Server` instance.

#### `POST_CREATE`

Called after an upload has been created but before it's written to a store.

```js
import {EVENTS} from '@tus/server'
// ...
server.on(EVENTS.POST_CREATE, (req, res, upload => {})
```

#### `POST_RECEIVE`

Called every [`postReceiveInterval`](#optionspostreceiveinterval) milliseconds for every
upload while it‘s being written to the store.

This means you are not guaranteed to get (all) events for an upload. For instance if
`postReceiveInterval` is set to 1000ms and an PATCH request takes 500ms, no event is
emitted. If the PATCH request takes 2500ms, you would get the offset at 2000ms, but not at
2500ms.

Use `POST_FINISH` if you need to know when an upload is done.

```js
import {EVENTS} from '@tus/server'
// ...
server.on(EVENTS.POST_RECEIVE, (req, upload => {})
```

#### `POST_FINISH`

Called an upload has completed and after a response has been sent to the client.

```js
import {EVENTS} from '@tus/server'
// ...
server.on(EVENTS.POST_FINISH, (req, res, upload => {})
```

Like [`onUploadFinish`](#optionsonuploadfinish), it can be called more than once for the same
upload. It is not called when `onUploadFinish` throws.

#### `POST_TERMINATE`

Called after an upload has been terminated and a response has been sent to the client.

```js
import {EVENTS} from '@tus/server'
// ...
server.on(EVENTS.POST_TERMINATE, (req, res, id => {})
```

### Key-Value Stores

All stores (as in the `datastore` option) save two files, the uploaded file and an info
file with metadata, usually adjacent to each other.

In `@tus/file-store` the `FileKvStore` is used to persist upload info but the KV stores
can also be used as a cache in other stores, such as `@tus/s3-store`.

#### `MemoryKvStore`

```ts
import { MemoryKvStore } from "@tus/server";
import S3Store, { type MetadataValue } from "@tus/s3-store";

new S3Store({
  // ...
  cache: new MemoryKvStore<MetadataValue>(),
});
```

#### `FileKvStore`

```ts
import { FileKvStore } from "@tus/server";
import S3Store, { type MetadataValue } from "@tus/s3-store";

const path = "./uploads";

new S3Store({
  // ...
  cache: new FileKvStore<MetadataValue>(path),
});
```

#### `RedisKvStore`

```ts
import { RedisKvStore } from "@tus/server";
import S3Store, { type MetadataValue } from "@tus/s3-store";
import { createClient } from "@redis/client";

const client = await createClient().connect();
const prefix = "foo"; // prefix for the key (foo${id})

new S3Store({
  // ...
  cache: new RedisKvStore<MetadataValue>(client, prefix),
});
```

#### `IoRedisKvStore`

```ts
import { IoRedisKvStore } from "@tus/server";
import S3Store, { type MetadataValue } from "@tus/s3-store";
import Redis from "ioredis";

const client = new Redis();
const prefix = "foo"; // prefix for the key (foo${id})

new S3Store({
  // ...
  cache: new IoRedisKvStore<MetadataValue>(client, prefix),
});
```

## Examples

### Example: integrate tus into Express

```js
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";
import express from "express";

const host = "127.0.0.1";
const port = 1080;
const app = express();
const uploadApp = express();
const server = new Server({
  path: "/uploads",
  datastore: new FileStore({ directory: "/files" }),
});

uploadApp.all("*", server.handle.bind(server));
app.use("/uploads", uploadApp);
app.listen(port, host);
```

### Example: integrate tus into Koa

```js
import http from "node:http";
import url from "node:url";
import Koa from "koa";
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";

const app = new Koa();
const appCallback = app.callback();
const port = 1080;
const tusServer = new Server({
  path: "/files",
  datastore: new FileStore({ directory: "/files" }),
});

const server = http.createServer((req, res) => {
  const urlPath = url.parse(req.url).pathname;

  // handle requests to `/files` (creates an upload) and `/files/*`
  if (/^\/files(\/|$)/.test(urlPath)) {
    return tusServer.handle(req, res);
  }

  appCallback(req, res);
});

server.listen(port);
```

### Example: integrate tus into Fastify

```js
import fastify from "fastify";
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";

const app = fastify({ logger: true });
const tusServer = new Server({
  path: "/files",
  datastore: new FileStore({ directory: "./files" }),
});

/**
 * add new content-type to fastify forewards request
 * without any parser to leave body untouched
 * @see https://www.fastify.io/docs/latest/Reference/ContentTypeParser/
 */
app.addContentTypeParser(
  "application/offset+octet-stream",
  (request, payload, done) => done(null)
);

/**
 * let tus handle preparation and filehandling requests
 * fastify exposes raw nodejs http req/res via .raw property
 * @see https://www.fastify.io/docs/latest/Reference/Request/
 * @see https://www.fastify.io/docs/latest/Reference/Reply/#raw
 */
app.all("/files", (req, res) => {
  tusServer.handle(req.raw, res.raw);
});
app.all("/files/*", (req, res) => {
  tusServer.handle(req.raw, res.raw);
});
app.listen(3000, (err) => {
  if (err) {
    app.log.error(err);
    process.exit(1);
  }
});
```

### Example: integrate tus into Next.js

Attach the tus server handler to a Next.js route handler in an
[optional catch-all route file](https://nextjs.org/docs/routing/dynamic-routes#optional-catch-all-routes)

#### Pages router

`/pages/api/upload/[[...file]].ts`

```ts
import type { NextApiRequest, NextApiResponse } from "next";
import { Server, Upload } from "@tus/server";
import { FileStore } from "@tus/file-store";

/**
 * !Important. This will tell Next.js NOT Parse the body as tus requires
 * @see https://nextjs.org/docs/api-routes/request-helpers
 */
export const config = {
  api: {
    bodyParser: false,
  },
};

const tusServer = new Server({
  // `path` needs to match the route declared by the next file router
  // ie /api/upload
  path: "/api/upload",
  // Optional: return `/path/id` as the upload URL, which works on both HTTP and HTTPS
  relativeLocation: true,
  datastore: new FileStore({ directory: "./files" }),
});

export default function handler(req: NextApiRequest, res: NextApiResponse) {
  return tusServer.handle(req, res);
}
```

#### App router

`/app/api/upload/[[...slug]]/route.ts`

```ts
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";

const server = new Server({
  // `path` needs to match the route declared by the next file router
  // ie /api/upload
  path: "/api/upload",
  // Optional: return `/path/id` as the upload URL, which works on both HTTP and HTTPS
  relativeLocation: true,
  datastore: new FileStore({ directory: "./files" }),
});

const handler = server.handleWeb.bind(server);

export const GET = handler;
export const POST = handler;
export const PATCH = handler;
export const DELETE = handler;
export const OPTIONS = handler;
export const HEAD = handler;
```

### Example: integrate tus into Elysia

Elysia passes a web `Request` to its handlers, so use `handleWeb`.

```ts
import { Elysia } from "elysia";
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";

const tusServer = new Server({
  path: "/files",
  // Optional: return `/path/id` as the upload URL, which works on both HTTP and HTTPS
  relativeLocation: true,
  datastore: new FileStore({ directory: "./files" }),
});

const handler = ({ request }: { request: Request }) =>
  tusServer.handleWeb(request);

new Elysia().all("/files", handler).all("/files/*", handler).listen(3000);
```

### Example: validate metadata when an upload is created

```js
import { Server } from "@tus/server";
// ...

const server = new Server({
  // ..
  async onUploadCreate(req, upload) {
    const { ok, expected, received } = validateMetadata(upload); // your logic
    if (!ok) {
      const body = `Expected "${expected}" in "Upload-Metadata" but received "${received}"`;
      throw { status_code: 500, body }; // if undefined, falls back to 500 with "Internal server error".
    }
    // You can optionally return metadata to override the upload metadata,
    // such as `{ storagePath: "/upload/123abc..." }`
    const extraMeta = getExtraMetadata(req); // your logic
    return { metadata: { ...upload.metadata, ...extraMeta } };
  },
});
```

### Process a finished upload in a worker

To calculate a checksum, save the upload ID in `onUploadFinish` and read the file in
a separate process. A second call for the same ID leaves both pending and finished
work alone. If the worker stops before saving the checksum, it can read the file again.

Use Node.js 24.24 or later with `@tus/server` and `@tus/file-store`. Save `checksums.mjs` in
a private directory on one machine. Use the default `FileStore`, keep the files
unchanged and never reuse an upload ID.

```js
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";

const store = new FileStore({ directory: "./files" });
const db = new DatabaseSync("checksums.sqlite", { timeout: 1000 });
db.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, size INTEGER, sha256 TEXT)");
const add = db.prepare("INSERT INTO jobs (id, size) VALUES (?, ?) ON CONFLICT(id) DO NOTHING");

function enqueue({ id, size, offset }) {
  if (size !== undefined && offset === size) add.run(id, size);
}

const mode = process.argv[2];
if (mode === "serve") {
  const server = new Server({
    path: "/files",
    datastore: store,
    disableTerminationForFinishedUploads: true,
    async onUploadFinish(req, upload) {
      enqueue(upload);
    },
  });
  server.listen({ host: "127.0.0.1", port: 1080 });
} else if (mode === "work") {
  const pending = db.prepare("SELECT id, size FROM jobs WHERE sha256 IS NULL");
  const save = db.prepare("UPDATE jobs SET sha256 = ? WHERE id = ? AND sha256 IS NULL");
  for (const { id, size } of pending.all()) {
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of store.read(id)) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    if (bytes !== size) throw new Error(`Size changed for ${id}`);
    save.run(hash.digest("hex"), id);
  }
} else if (mode === "repair") {
  for (const id of await store.configstore.list()) {
    enqueue(await store.getUpload(id));
  }
}
```

Run `node checksums.mjs serve` and upload a file. In the same directory, run
`node checksums.mjs work` to process the current batch. Run one worker at a time.
In SQLite, `SELECT id, sha256 FROM jobs` shows `NULL` until the checksum is saved.

If the server stopped between storing the bytes and saving the job, stop uploads
and run `node checksums.mjs repair` with the server off, then run the worker.
This scans the uploads in the default file store. Use it for a small store where
all complete uploads are eligible. If your app checks or approves files, apply
the same checks during repair. A new upload ID creates a separate job.

### Example: access control

Access control is opinionated and can be done in different ways. This example is
psuedo-code for what it could look like with JSON Web Tokens.

```js
import { Server } from "@tus/server";
// ...

const server = new Server({
  // ..
  async onIncomingRequest(req) {
    const token = req.headers.get("authorization")?.replace(/^Bearer +/i, "");

    if (!token) {
      throw { status_code: 401, body: "Unauthorized" };
    }

    try {
      const decodedToken = await jwt.verify(token, "your_secret_key");
      req.user = decodedToken;
    } catch (error) {
      throw { status_code: 401, body: "Invalid token" };
    }

    if (req.user.role !== "admin") {
      throw { status_code: 403, body: "Access denied" };
    }
  },
});
```

### Example: store files in custom nested directories

You can use `namingFunction` to change the name of the stored file. If you're only adding
a prefix or suffix without a slash (`/`), you don't need to implement `generateUrl` and
`getFileIdFromRequest`.

Adding a slash means you create a new directory, for which you need to implement all three
functions as we need encode the id with base64 into the URL.

```js
import crypto from "node:crypto";
import { Server } from "@tus/server";
import { FileStore } from "@tus/file-store";

const path = "/files";
const server = new Server({
  path,
  datastore: new FileStore({ directory: "./test/output" }),
  namingFunction(req) {
    const id = crypto.randomBytes(16).toString("hex");
    const folder = getFolderForUser(req); // your custom logic
    return `users/${folder}/${id}`;
  },
  generateUrl(req, { proto, host, path, id }) {
    id = Buffer.from(id, "utf-8").toString("base64url");
    return `${proto}://${host}${path}/${id}`;
  },
  getFileIdFromRequest(req, lastPath) {
    // lastPath is everything after the last `/`
    // If your custom URL is different, this might be undefined
    // and you need to extract the ID yourself
    return Buffer.from(lastPath, "base64url").toString("utf-8");
  },
});
```

### Example: use with Nginx

In some cases, it is necessary to run behind a reverse proxy (Nginx, HAProxy etc), for
example for TLS termination or serving multiple services on the same hostname. To properly
do this, `@tus/server` and the proxy must be configured appropriately.

Firstly, you must set `respectForwardedHeaders` indicating that a reverse proxy is in use
and that it should respect the `X-Forwarded-*`/`Forwarded` headers:

```js
import { Server } from "@tus/server";
// ...

const server = new Server({
  // ..
  respectForwardedHeaders: true,
});
```

Secondly, some of the reverse proxy's settings should be adjusted. The exact steps depend
on the used proxy, but the following points should be checked:

- _Disable request buffering._ Nginx, for example, reads the entire incoming HTTP request,
  including its body, before sending it to the backend, by default. This behavior defeats
  the purpose of resumability where an upload is processed and saved while it's being
  transferred, allowing it be resumed. Therefore, such a feature must be disabled.

- _Adjust maximum request size._ Some proxies have default values for how big a request
  may be in order to protect your services. Be sure to check these settings to match the
  requirements of your application.

- _Forward hostname and scheme._ If the proxy rewrites the request URL, the tusd server
  does not know the original URL which was used to reach the proxy. This behavior can lead
  to situations, where tusd returns a redirect to a URL which can not be reached by the
  client. To avoid this issue, you can explicitly tell tusd which hostname and scheme to
  use by supplying the `X-Forwarded-Host` and `X-Forwarded-Proto` headers. Configure the
  proxy to set these headers to the original hostname and protocol when forwarding
  requests to tusd.

You can also take a look at the
[Nginx configuration from tusd](https://github.com/tus/tusd/blob/main/examples/nginx.conf)
which is used to power the [tusd.tusdemo.net](https://tusd.tusdemo.net) instance.

## Types

This package is fully typed with TypeScript.

## Compatibility

This package requires Node.js >=20.19.0.

## Contribute

See
[`contributing.md`](https://github.com/tus/tus-node-server/blob/main/.github/contributing.md).

## License

[MIT](https://github.com/tus/tus-node-server/blob/master/license) ©
[tus](https://github.com/tus)

[`@tus/file-store`]: https://github.com/tus/tus-node-server/tree/main/packages/file-store
[`@tus/s3-store`]: https://github.com/tus/tus-node-server/tree/main/packages/s3-store
[`@tus/gcs-store`]: https://github.com/tus/tus-node-server/tree/main/packages/gcs-store
[`constants`]: https://github.com/tus/tus-node-server/blob/main/packages/utils/src/constants.ts
[`types`]: https://github.com/tus/tus-node-server/blob/main/packages/server/src/types.ts
[`models`]: https://github.com/tus/tus-node-server/blob/main/packages/utils/src/models/index.ts
[`kvstores`]: https://github.com/tus/tus-node-server/blob/main/packages/utils/src/kvstores/index.ts
[expiration]: https://tus.io/protocols/resumable-upload.html#expiration
[`Locker`]: https://github.com/tus/tus-node-server/blob/main/packages/utils/src/models/Locker.ts
[`MemoryLocker`]: https://github.com/tus/tus-node-server/blob/main/packages/server/src/lockers/MemoryLocker.ts
