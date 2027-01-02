import {EventEmitter} from 'node:events'
import http from 'node:http'
import type {CancellationContext, DataStore, Upload} from '@tus/utils'
import {
  ERRORS,
  EVENTS,
  EXPOSED_HEADERS,
  HEADERS,
  REQUEST_METHODS,
  TUS_RESUMABLE,
  TUS_VERSION,
} from '@tus/utils'
import debug from 'debug'
import type {ServerRequest} from 'srvx'
import {NodeRequest, sendNodeResponse} from 'srvx/node'
import {DeleteHandler} from './handlers/DeleteHandler.js'
import {GetHandler} from './handlers/GetHandler.js'
import {HeadHandler} from './handlers/HeadHandler.js'
import {OptionsHandler} from './handlers/OptionsHandler.js'
import {PatchHandler} from './handlers/PatchHandler.js'
import {PostHandler} from './handlers/PostHandler.js'
import {MemoryLocker} from './lockers/index.js'
import type {RouteHandler, ServerOptions, WithOptional} from './types.js'
import {validateHeader} from './validators/HeaderValidator.js'

type Handlers = {
  GET: InstanceType<typeof GetHandler>
  HEAD: InstanceType<typeof HeadHandler>
  OPTIONS: InstanceType<typeof OptionsHandler>
  PATCH: InstanceType<typeof PatchHandler>
  POST: InstanceType<typeof PostHandler>
  DELETE: InstanceType<typeof DeleteHandler>
}

interface TusEvents {
  [EVENTS.POST_CREATE]: (req: ServerRequest, upload: Upload, url: string) => void
  [EVENTS.POST_RECEIVE]: (req: ServerRequest, upload: Upload) => void
  [EVENTS.POST_FINISH]: (req: ServerRequest, res: Response, upload: Upload) => void
  [EVENTS.POST_TERMINATE]: (req: ServerRequest, res: Response, id: string) => void
}

type on = EventEmitter['on']
type emit = EventEmitter['emit']

export declare interface Server {
  on<Event extends keyof TusEvents>(event: Event, listener: TusEvents[Event]): this
  on(eventName: Parameters<on>[0], listener: Parameters<on>[1]): this

  emit<Event extends keyof TusEvents>(
    event: Event,
    listener: TusEvents[Event]
  ): ReturnType<emit>
  emit(eventName: Parameters<emit>[0], listener: Parameters<emit>[1]): ReturnType<emit>
}

const log = debug('tus-node-server')

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: it's fine
export class Server extends EventEmitter {
  datastore: DataStore
  handlers: Handlers
  options: ServerOptions

  constructor(options: WithOptional<ServerOptions, 'locker'> & {datastore: DataStore}) {
    super()

    if (!options) {
      throw new Error("'options' must be defined")
    }

    if (!options.path) {
      throw new Error("'path' is not defined; must have a path")
    }

    if (!options.datastore) {
      throw new Error("'datastore' is not defined; must have a datastore")
    }

    if (!options.locker) {
      options.locker = new MemoryLocker()
    }

    if (!options.lockDrainTimeout) {
      options.lockDrainTimeout = 3000
    }

    if (!options.postReceiveInterval) {
      options.postReceiveInterval = 1000
    }

    const {datastore, ...rest} = options
    this.options = rest as ServerOptions
    this.datastore = datastore
    this.handlers = {
      // GET handlers should be written in the implementations
      GET: new GetHandler(this.datastore, this.options),
      // These methods are handled under the tus protocol
      HEAD: new HeadHandler(this.datastore, this.options),
      OPTIONS: new OptionsHandler(this.datastore, this.options),
      PATCH: new PatchHandler(this.datastore, this.options),
      POST: new PostHandler(this.datastore, this.options),
      DELETE: new DeleteHandler(this.datastore, this.options),
    }

    // Any handlers assigned to this object with the method as the key
    // will be used to respond to those requests. They get set/re-set
    // when a datastore is assigned to the server.
    // Remove any event listeners from each handler as they are removed
    // from the server. This must come before adding a 'newListener' listener,
    // to not add a 'removeListener' event listener to all request handlers.
    this.on('removeListener', (event: string, listener) => {
      this.datastore.removeListener(event, listener)
      for (const method of REQUEST_METHODS) {
        this.handlers[method].removeListener(event, listener)
      }
    })
    // As event listeners are added to the server, make sure they are
    // bubbled up from request handlers to fire on the server level.
    this.on('newListener', (event: string, listener) => {
      this.datastore.on(event, listener)
      for (const method of REQUEST_METHODS) {
        this.handlers[method].on(event, listener)
      }
    })
  }

  get(path: string, handler: RouteHandler) {
    this.handlers.GET.registerPath(path, handler)
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const request = new NodeRequest({req, res})
    const response = await this.handler(request)
    if (!response || res.headersSent) {
      return sendNodeResponse(res, response)
    }

    // srvx passes headers to `writeHead` as a flat array, which middleware using
    // on-headers < 1.1.0 (such as the compression bundled in Next.js) corrupts.
    // Setting them on `res` instead works with any middleware.
    const {body, headers, status, statusText} = response
    try {
      for (const name of headers.keys()) {
        const value = name === 'set-cookie' ? headers.getSetCookie() : headers.get(name)
        res.setHeader(name, value ?? '')
      }
    } catch (error) {
      // Node.js refuses some characters which `Headers` accepts.
      await body?.cancel().catch(() => {})
      for (const name of headers.keys()) res.removeHeader(name)
      const fallbackHeaders = new Headers()
      if (request.method !== 'GET') {
        this.setProtocolHeaders(request, fallbackHeaders)
      }
      // Like every other response to HEAD, this one must not be cached.
      if (request.method === 'HEAD') {
        fallbackHeaders.set('Cache-Control', 'no-store')
      }
      for (const [name, value] of fallbackHeaders.entries()) {
        try {
          res.setHeader(name, value)
        } catch {
          // Ignore any configured baseline header that Node.js also refuses.
        }
      }
      let status_code: number = ERRORS.UNKNOWN_ERROR.status_code
      let errorBody: string = ERRORS.UNKNOWN_ERROR.body
      try {
        ;({status_code, body: errorBody} = await this.mapResponseError(
          request,
          error as {status_code?: number; body?: string; message: string}
        ))
      } catch (hookError) {
        log('Unexpected error in onResponseError', hookError)
      }
      const responseBody =
        request.method === 'HEAD' ||
        status_code === 204 ||
        status_code === 205 ||
        status_code === 304
          ? null
          : errorBody
      return sendNodeResponse(
        res,
        new Response(responseBody, {
          status: status_code,
        })
      )
    }
    return sendNodeResponse(res, new Response(body, {status, statusText}))
  }

  async handleWeb(req: Request): Promise<Response> {
    const res = await this.handler(req)
    // If the request was aborted before the write began, nothing has cancelled the body yet.
    // This rejects when the write did begin, which then cancels the body itself.
    if (!(req as ServerRequest).runtime?.node && req.signal?.aborted) {
      req.body?.cancel().catch(() => {})
    }
    return res
  }

  private async handler(req: Request | ServerRequest) {
    this.applyMethodOverride(req)
    const context = this.createContext()
    const headers = new Headers()

    // Special case on the Node.js runtime,
    // We handle gracefully request errors such as disconnects or timeouts.
    // This is important to avoid memory leaks and ensure that the server can
    // handle subsequent requests without issues.
    const node = (req as ServerRequest).runtime?.node
    if (node) {
      // @ts-expect-error backwards compatibility. srvx moved req.node to req.runtime.node.
      req.node = node
      node.req.once('error', () => {
        context.abort()
      })
    } else if (req.signal?.aborted) {
      context.abort()
    } else {
      // Other runtimes and web frameworks report a disconnect with the signal of the request.
      req.signal?.addEventListener('abort', () => context.abort(), {once: true})
    }

    const onError = async (error: {
      status_code?: number
      body?: string
      message: string
    }) => {
      const {status_code, body} = await this.mapResponseError(req, error)
      return this.write(
        context,
        headers,
        status_code,
        req.method === 'HEAD' ? null : body
      )
    }

    if (req.method === 'GET') {
      const handler = this.handlers.GET
      const res = await handler.send(req, context, headers).catch(onError)
      context.abort()
      return res
    }

    this.setProtocolHeaders(req, headers)

    if (req.method !== 'OPTIONS' && !req.headers.get('tus-resumable')) {
      return this.write(
        context,
        headers,
        412,
        req.method === 'HEAD' ? null : 'Tus-Resumable Required\n'
      )
    }

    // Validate all required headers to adhere to the tus protocol
    const invalid_headers: string[] = []
    for (const [name, value] of req.headers.entries()) {
      if (req.method === 'OPTIONS') {
        continue
      }

      // Content type is only checked for PATCH requests. For all other
      // request methods it will be ignored and treated as no content type
      // was set because some HTTP clients may enforce a default value for
      // this header.
      // See https://github.com/tus/tus-node-server/pull/116
      if (name.toLowerCase() === 'content-type' && req.method !== 'PATCH') {
        continue
      }

      if (!validateHeader(name, value)) {
        log(`Invalid ${name} header: ${value}`)
        invalid_headers.push(name)
      }
    }

    if (invalid_headers.length > 0) {
      let status = 400
      if (invalid_headers.includes('tus-resumable')) {
        // If the version specified by the Client is not supported by the Server,
        // it MUST respond with the 412 Precondition Failed status and MUST include
        // the Tus-Version header into the response.
        status = 412
        headers.set('Tus-Version', TUS_VERSION.join(','))
      } else if (invalid_headers.includes('content-type')) {
        // All PATCH requests MUST use Content-Type: application/offset+octet-stream,
        // otherwise the server SHOULD return a 415 Unsupported Media Type status.
        status = 415
      }
      return this.write(
        context,
        headers,
        status,
        req.method === 'HEAD' ? null : `Invalid ${invalid_headers.join(' ')}\n`
      )
    }

    // Invoke the handler for the method requested
    const handler = this.handlers[req.method as keyof Handlers]
    if (handler) {
      const resp = await handler.send(req, context, headers).catch(onError)

      if (context.signal.aborted) {
        // If the request was aborted, we should not send any response body.
        // The server should just close the connection.
        resp.headers.set('Connection', 'close')
        return resp
      }

      return resp
    }

    return this.write(context, headers, 404, 'Not found\n')
  }

  /**
   * Clients whose environment does not support PATCH or DELETE requests, such as Java's
   * HttpURLConnection, send the method in the X-HTTP-Method-Override header instead. The
   * protocol requires servers to use it. This happens before anything reads the method or
   * the body, so that hooks also see the method that is executed.
   */
  private applyMethodOverride(req: Request | ServerRequest) {
    const method = req.headers.get('x-http-method-override')?.toUpperCase()
    if (!method || method === req.method) return

    // The request itself is changed instead of replaced by a new one. This leaves the body
    // untouched and keeps everything that platforms and subclasses add to the request.
    const setMethod = <T extends Request>(request: T): T => {
      // Taken from the prototype, because Next.js wraps requests in a proxy whose `clone`
      // calls the one of this object, which is replaced here.
      const {clone} = Object.getPrototypeOf(request) as Request
      return Object.defineProperties(request, {
        // `method` is a getter without a setter, so it has to be redefined.
        method: {value: method, configurable: true},
        // Clones would otherwise have the original method again.
        clone: {
          value(this: Request) {
            return setMethod(clone.call(this))
          },
          configurable: true,
        },
      })
    }
    setMethod(req as Request)
  }

  private async mapResponseError(
    req: Request | ServerRequest,
    error: {status_code?: number; body?: string; message?: string}
  ) {
    let status_code = error.status_code || ERRORS.UNKNOWN_ERROR.status_code
    let body = error.body
    if (!body) {
      body = ERRORS.UNKNOWN_ERROR.body
      if (error.status_code) {
        body += `${error.message || ''}\n`
      } else {
        // Nobody chose this text for clients. It can contain paths or details about the
        // storage account.
        log('Unexpected error', error)
      }
    }

    if (this.options.onResponseError) {
      const errorMapping = await this.options.onResponseError(req, error as Error)
      if (errorMapping) {
        status_code = errorMapping.status_code
        body = errorMapping.body
      }
    }

    return {status_code, body}
  }

  private setProtocolHeaders(req: Request | ServerRequest, headers: Headers) {
    // The Tus-Resumable header MUST be included in every request and
    // response except for OPTIONS requests. The value MUST be the version
    // of the protocol used by the Client or the Server.
    headers.set('Tus-Resumable', TUS_RESUMABLE)

    // CORS must be set before the 412 and validation 400 returns below.
    // Browsers otherwise treat those as a network failure and cannot read
    // the status. GET still dispatches earlier and stays CORS-less.
    const corsOrigin = this.getCorsOrigin(req.headers.get('origin'))
    if (corsOrigin) {
      headers.set('Access-Control-Allow-Origin', corsOrigin)
    }
    headers.set(
      'Access-Control-Expose-Headers',
      this.options.exposedHeaders?.length
        ? [...HEADERS, this.options.exposedHeaders].join(', ')
        : EXPOSED_HEADERS
    )

    if (this.options.allowedCredentials === true) {
      headers.set('Access-Control-Allow-Credentials', 'true')
    }
  }

  private getCorsOrigin(origin?: string | null): string | null {
    const {allowedOrigins} = this.options

    if (typeof allowedOrigins === 'function') {
      return origin && allowedOrigins(origin) ? origin : null
    }

    if (!allowedOrigins) {
      return '*'
    }

    if (!origin) {
      return allowedOrigins[0] ?? null
    }

    const isOriginAllowed = allowedOrigins.some(
      (allowedOrigin) => allowedOrigin === origin
    )
    return isOriginAllowed ? origin : (allowedOrigins[0] ?? null)
  }

  async write(
    context: CancellationContext,
    headers: Headers,
    status: number,
    body: string | null = ''
  ) {
    const isAborted = context.signal.aborted
    const responseBody = status === 204 || status === 205 || status === 304 ? null : body

    if (responseBody !== null) {
      headers.set('Content-Length', String(Buffer.byteLength(responseBody, 'utf8')))
    }

    if (isAborted) {
      // This condition handles situations where the request has been flagged as aborted.
      // In such cases, the server informs the client that the connection will be closed.
      // This is communicated by setting the 'Connection' header to 'close' in the response.
      // This step is essential to prevent the server from continuing to process a request
      // that is no longer needed, thereby saving resources.
      headers.set('Connection', 'close')
    }

    return new Response(responseBody, {status, headers})
  }

  // biome-ignore lint/suspicious/noExplicitAny: it's fine
  listen(...args: any[]): http.Server {
    return http.createServer(this.handle.bind(this)).listen(...args)
  }

  /**
   * Deletes expired uploads and returns how many. Takes the lock of every expired upload,
   * so a request that is still writing to it is asked to stop, like when another request
   * needs the lock. An upload that finishes first, or that stays locked, is kept.
   */
  cleanUpExpiredUploads(): Promise<number> {
    if (!this.datastore.hasExtension('expiration')) {
      throw ERRORS.UNSUPPORTED_EXPIRATION_EXTENSION
    }

    const {locker} = this.options
    if (typeof locker === 'function') {
      // The locker depends on a request, which cleanup does not have.
      return this.datastore.deleteExpired()
    }

    return this.datastore.deleteExpired(async (id, callback) => {
      const lock = (await locker).newLock(id)
      try {
        await lock.lock(new AbortController().signal, () => {})
      } catch (error) {
        if (error === ERRORS.ERR_LOCK_TIMEOUT) {
          log(`cleanUpExpiredUploads: skipped ${id} because it is locked`)
          return
        }
        throw error
      }

      try {
        await callback()
      } finally {
        await lock.unlock()
      }
    })
  }

  protected createContext(): CancellationContext {
    // Initialize two AbortControllers:
    // 1. `requestAbortController` for instant request termination, particularly useful for stopping clients to upload when errors occur.
    // 2. `abortWithDelayController` to introduce a delay before aborting, allowing the server time to complete ongoing operations.
    // This is particularly useful when a future request may need to acquire a lock currently held by this request.
    const requestAbortController = new AbortController()
    const abortWithDelayController = new AbortController()

    const onDelayedAbort = (err: unknown) => {
      setTimeout(() => {
        requestAbortController.abort(err)
      }, this.options.lockDrainTimeout)
    }
    abortWithDelayController.signal.addEventListener('abort', onDelayedAbort, {
      once: true,
    })

    return {
      signal: requestAbortController.signal,
      abort: () => {
        // abort the request immediately
        if (!requestAbortController.signal.aborted) {
          requestAbortController.abort(ERRORS.ABORTED)
        }
      },
      cancel: () => {
        // Initiates the delayed abort sequence unless it's already in progress.
        if (!abortWithDelayController.signal.aborted) {
          abortWithDelayController.abort(ERRORS.ABORTED)
        }
      },
    }
  }
}
