import debug from 'debug'
import type {ServerRequest} from 'srvx'

import {BaseHandler} from './BaseHandler.js'

import {ERRORS, EVENTS, type CancellationContext, Upload} from '@tus/utils'

const log = debug('tus-node-server:handlers:patch')

export class PatchHandler extends BaseHandler {
  /**
   * Write data to the DataStore and return the new offset.
   */
  async send(req: Request, context: CancellationContext, headers = new Headers()) {
    try {
      const id = this.getFileIdFromRequest(req)
      if (!id) {
        throw ERRORS.FILE_NOT_FOUND
      }

      // The request MUST include a Upload-Offset header
      if (req.headers.get('upload-offset') === null) {
        throw ERRORS.MISSING_OFFSET
      }

      const offset = Number.parseInt(req.headers.get('upload-offset') as string, 10)

      // The request MUST include a Content-Type header
      const content_type = req.headers.get('content-type')
      if (content_type === null) {
        throw ERRORS.INVALID_CONTENT_TYPE
      }

      if (this.options.onIncomingRequest) {
        await this.options.onIncomingRequest(req, id)
      }

      const maxFileSize = await this.getConfiguredMaxSize(req, id)

      const lock = await this.acquireLock(req, id, context)

      let upload: Upload
      let newOffset: number
      try {
        upload = await this.store.getUpload(id)

        // If a Client does attempt to resume an upload which has since
        // been removed by the Server, the Server SHOULD respond with the
        // with the 404 Not Found or 410 Gone status. The latter one SHOULD
        // be used if the Server is keeping track of expired uploads.
        const now = Date.now()
        const creation = upload.creation_date
          ? new Date(upload.creation_date).getTime()
          : now
        const expiration = creation + this.store.getExpiration()
        if (
          this.store.hasExtension('expiration') &&
          this.store.getExpiration() > 0 &&
          now > expiration
        ) {
          throw ERRORS.FILE_NO_LONGER_EXISTS
        }

        if (upload.offset !== offset) {
          // If the offsets do not match, the Server MUST respond with the 409 Conflict status without modifying the upload resource.
          log(
            `[PatchHandler] send: Incorrect offset - ${offset} sent but file is ${upload.offset}`
          )
          throw ERRORS.INVALID_OFFSET
        }

        // The request MUST validate upload-length related headers
        const upload_length = req.headers.get('upload-length')
        let maxBodySize: number
        let isBodyRead = false
        // A client repeats the length if it did not get the response to the request that set it.
        // The length does not change then, so treat the request like one without this header.
        const isRepeatedLength =
          upload_length !== null &&
          upload_length === String(upload.size) &&
          this.store.hasExtension('creation-defer-length')
        if (upload_length !== null && !isRepeatedLength) {
          const size = Number.parseInt(upload_length, 10)
          // Throw error if extension is not supported
          if (!this.store.hasExtension('creation-defer-length')) {
            throw ERRORS.UNSUPPORTED_CREATION_DEFER_LENGTH_EXTENSION
          }

          // Throw error if another upload-length is already set.
          if (upload.size !== undefined) {
            throw ERRORS.INVALID_LENGTH
          }

          if (size < upload.offset) {
            throw ERRORS.INVALID_LENGTH
          }

          if (maxFileSize > 0 && size > maxFileSize) {
            throw ERRORS.ERR_MAX_SIZE_EXCEEDED
          }

          // Reject a known oversized body before persisting the declaration.
          maxBodySize = await this.calculateMaxBodySize(
            req,
            new Upload({id, offset, size}),
            maxFileSize
          )
          if (size === upload.offset && req.body) {
            // This length makes the upload look finished, so first make sure that no data
            // follows. Without a Content-Length, only the body itself can tell.
            await this.expectEmptyBody(req.body, context.signal)
            isBodyRead = true
          }
          await this.store.declareUploadLength(id, size)
          upload.size = size
        } else {
          maxBodySize = await this.calculateMaxBodySize(req, upload, maxFileSize)
        }

        newOffset = await this.writeToStore(
          isBodyRead ? null : req.body,
          upload,
          maxBodySize,
          // The upload has its length now. If the request was stopped after its end, still finish it.
          isBodyRead && context.signal.aborted
            ? {...context, signal: new AbortController().signal}
            : context,
          (req as ServerRequest).runtime?.node ? undefined : req.signal
        )

        // If the write was cut short after the upload expired (for example by
        // `cleanUpExpiredUploads`), do not answer 204 for an unfinished upload that is
        // about to be deleted.
        if (
          context.signal.aborted &&
          newOffset !== upload.size &&
          upload.creation_date &&
          this.store.hasExtension('expiration') &&
          this.store.getExpiration() > 0 &&
          Date.now() > expiration
        ) {
          throw ERRORS.FILE_NO_LONGER_EXISTS
        }
      } finally {
        await lock.unlock()
      }

      upload.offset = newOffset
      // An empty write at the end finished it. The hooks and events get this upload.
      upload.needsCompletion &&= false

      //Recommended response defaults
      const responseData = {
        status: 204,
        headers: {
          ...Object.fromEntries(headers.entries()),
          'Upload-Offset': newOffset.toString(),
        } as Record<string, string | number>,
        body: '',
      }

      if (newOffset === upload.size && this.options.onUploadFinish) {
        try {
          const hookResponse = await this.options.onUploadFinish(req, upload)
          if (hookResponse) {
            const {status_code, body, headers} = hookResponse
            if (status_code) responseData.status = status_code
            if (body) responseData.body = body
            if (headers)
              responseData.headers = Object.assign(responseData.headers, headers)
          }
        } catch (error) {
          log(`onUploadFinish: ${error.body}`)
          throw error
        }
      }

      if (
        this.store.hasExtension('expiration') &&
        this.store.getExpiration() > 0 &&
        upload.creation_date &&
        (upload.size === undefined || newOffset < upload.size)
      ) {
        const creation = new Date(upload.creation_date)
        // Value MUST be in RFC 7231 datetime format
        const dateString = new Date(
          creation.getTime() + this.store.getExpiration()
        ).toUTCString()
        responseData.headers['Upload-Expires'] = dateString
      }

      // The Server MUST acknowledge successful PATCH requests with the 204
      const writtenRes = this.write(
        responseData.status,
        responseData.headers,
        responseData.body
      )

      if (newOffset === upload.size) {
        this.emit(EVENTS.POST_FINISH, req, writtenRes, upload)
      }

      return writtenRes
    } catch (e) {
      // Only abort the context if it wasn't already aborted
      if (!context.signal.aborted) {
        context.abort()
      }
      throw e
    }
  }

  /**
   * Read the body to its end and reject if it has data, or if the request stops before that.
   */
  private async expectEmptyBody(body: ReadableStream, signal: AbortSignal) {
    const reader = body.getReader()
    // This rejects a pending read.
    const stop = () => reader.releaseLock()
    signal.addEventListener('abort', stop, {once: true})

    let hasData = false
    try {
      signal.throwIfAborted()
      while (!hasData) {
        const {done, value} = await reader.read()
        if (done) return
        // Some runtimes and frameworks also send text, which has no byteLength.
        hasData = value.length !== 0
      }
    } catch {
      throw ERRORS.ABORTED
    } finally {
      signal.removeEventListener('abort', stop)
      reader.releaseLock()
    }
    throw ERRORS.ERR_SIZE_EXCEEDED
  }
}
