import {Readable} from 'node:stream'

import {BaseHandler} from './BaseHandler.js'

import {ERRORS, EVENTS, Metadata, type Upload, type CancellationContext} from '@tus/utils'

export class HeadHandler extends BaseHandler {
  async send(req: Request, context: CancellationContext, headers = new Headers()) {
    // The Server MUST prevent the client and/or proxies from
    // caching the response by adding the Cache-Control: no-store
    // header to the response. Errors are sent with these headers too.
    headers.set('Cache-Control', 'no-store')

    const id = this.getFileIdFromRequest(req)
    if (!id) {
      throw ERRORS.FILE_NOT_FOUND
    }

    if (this.options.onIncomingRequest) {
      await this.options.onIncomingRequest(req, id)
    }

    const lock = await this.acquireLock(req, id, context)

    let file: Upload
    let isFinal = false
    try {
      file = await this.store.getUpload(id)

      // If a Client does attempt to resume an upload which has since
      // been removed by the Server, the Server SHOULD respond with the
      // with the 404 Not Found or 410 Gone status. The latter one SHOULD
      // be used if the Server is keeping track of expired uploads.
      const now = new Date()
      if (
        (file.offset !== file.size || file.needsCompletion) &&
        this.store.hasExtension('expiration') &&
        this.store.getExpiration() > 0 &&
        file.creation_date &&
        now >
          new Date(new Date(file.creation_date).getTime() + this.store.getExpiration())
      ) {
        throw ERRORS.FILE_NO_LONGER_EXISTS
      }

      // Clients take an offset that equals the length for success and send nothing more.
      // So finish the upload first, and fail if that fails.
      if (file.needsCompletion) {
        file.offset = await this.store.write(Readable.from([]), id, file.offset)
        file.needsCompletion = false
        isFinal = file.offset === file.size
      }
    } finally {
      await lock.unlock()
    }

    let res = this.write(200, headers, '')

    // The Server MUST always include the Upload-Offset header in
    // the response for a HEAD request, even if the offset is 0
    res.headers.set('Upload-Offset', file.offset.toString())

    if (file.sizeIsDeferred) {
      // As long as the length of the upload is not known, the Server
      // MUST set Upload-Defer-Length: 1 in all responses to HEAD requests.
      res.headers.set('Upload-Defer-Length', '1')
    } else {
      // If the size of the upload is known, the Server MUST include
      // the Upload-Length header in the response.
      res.headers.set('Upload-Length', (file.size as number).toString())
    }

    if (file.metadata !== undefined) {
      // If an upload contains additional metadata, responses to HEAD
      // requests MUST include the Upload-Metadata header and its value
      // as specified by the Client during the creation.
      res.headers.set('Upload-Metadata', Metadata.stringify(file.metadata) as string)
    }

    if (isFinal) {
      // Clients send no PATCH after this, so tell the app about the upload here. The headers
      // above are set already, so that the hook can not change what they say.
      const hookResponse = (await this.options.onUploadFinish?.(req, file)) || {}
      for (const [name, value] of Object.entries(hookResponse.headers ?? {})) {
        if (!res.headers.has(name)) res.headers.set(name, String(value))
      }
      // Responses to HEAD requests have no body, so the one of the hook is not used.
      res = this.write(hookResponse.status_code || 200, res.headers, '')
      this.emit(EVENTS.POST_FINISH, req, res, file)
    }

    return res
  }
}
