import type stream from 'node:stream'

import {BaseHandler} from './BaseHandler.js'
import {type CancellationContext, ERRORS, type Upload} from '@tus/utils'

import type {RouteHandler} from '../types.js'

export class GetHandler extends BaseHandler {
  paths: Map<string, RouteHandler> = new Map()

  /**
   * reMimeType is a RegExp for check mime-type form compliance with RFC1341
   * for support mime-type and extra parameters, for example:
   *
   * ```
   * text/plain; charset=utf-8
   * ```
   *
   * See: https://datatracker.ietf.org/doc/html/rfc1341 (Page 6)
   */
  reMimeType =
    // biome-ignore lint/suspicious/noControlCharactersInRegex: it's fine
    /^(?:application|audio|example|font|haptics|image|message|model|multipart|text|video|x-(?:[0-9A-Za-z!#$%&'*+.^_`|~-]+))\/([0-9A-Za-z!#$%&'*+.^_`|~-]+)((?:[ 	]*;[ 	]*[0-9A-Za-z!#$%&'*+.^_`|~-]+=(?:[0-9A-Za-z!#$%&'*+.^_`|~-]+|"[^"\\]*"))*)$/

  /**
   * mimeInlineBrowserWhitelist is a set containing MIME types which should be
   * allowed to be rendered by browser inline, instead of being forced to be
   * downloaded. For example, HTML or SVG files are not allowed, since they may
   * contain malicious JavaScript. In a similar fashion PDF is not on this list
   * as their parsers commonly contain vulnerabilities which can be exploited.
   */
  mimeInlineBrowserWhitelist = new Set([
    'text/plain',

    'image/png',
    'image/jpeg',
    'image/gif',
    'image/bmp',
    'image/webp',

    'audio/wave',
    'audio/wav',
    'audio/x-wav',
    'audio/x-pn-wav',
    'audio/webm',
    'audio/ogg',

    'video/mp4',
    'video/webm',
    'video/ogg',

    'application/ogg',
  ])

  registerPath(path: string, handler: RouteHandler): void {
    this.paths.set(path, handler)
  }

  /**
   * Read data from the DataStore and send the stream.
   */
  async send(
    req: Request,
    context: CancellationContext,
    headers = new Headers()
  ): Promise<Response> {
    const path = new URL(req.url).pathname
    const handler = this.paths.get(path)

    if (handler) {
      return handler(req)
    }

    if (!('read' in this.store)) {
      throw ERRORS.FILE_NOT_FOUND
    }

    const id = this.getFileIdFromRequest(req)
    if (!id) {
      throw ERRORS.FILE_NOT_FOUND
    }

    if (this.options.onIncomingRequest) {
      await this.options.onIncomingRequest(req, id)
    }

    const stats = await this.store.getUpload(id)

    if (!stats || stats.offset !== stats.size) {
      throw ERRORS.FILE_NOT_FOUND
    }

    // Setting a header throws if its value has characters which are not allowed. So do this
    // before the store opens the file, because nothing would close it then. An error response
    // uses `headers` too, and must not get these.
    const {contentType, contentDisposition} = this.filterContentType(stats)
    const fileHeaders = new Headers(headers)
    fileHeaders.set('Content-Length', stats.offset.toString())
    fileHeaders.set('Content-Type', contentType)
    fileHeaders.set('Content-Disposition', contentDisposition)

    const lock = await this.acquireLock(req, id, context)
    let file: stream.Readable | undefined
    try {
      // @ts-expect-error exists if supported
      const opened: stream.Readable | Promise<stream.Readable> = this.store.read(id)
      file = 'on' in opened ? opened : await opened
      // Nothing else listens for errors until the response is sent, which is after the
      // unlock. Without a listener, an error before that would stop the process.
      file.on('error', (error) => file?.destroy(error))
    } finally {
      try {
        await lock.unlock()
      } catch (error) {
        file?.destroy()
        // biome-ignore lint/correctness/noUnsafeFinally: as if nothing was caught
        throw error
      }
    }

    return new Response(this.closeOnCancel(file), {headers: fileHeaders, status: 200})
  }

  /**
   * Let the body of a response close the file if it is cancelled before anything was read.
   * The iterator of a stream itself only does that once reading has started.
   */
  private closeOnCancel(file: stream.Readable): AsyncIterable<Uint8Array> {
    return {
      [Symbol.asyncIterator]() {
        const chunks = file[Symbol.asyncIterator]()
        return {
          next: () => chunks.next(),
          async return() {
            file.destroy()
            return {done: true, value: undefined}
          },
        }
      },
    }
  }

  /**
   * filterContentType returns the values for the Content-Type and
   * Content-Disposition headers for a given upload. These values should be used
   * in responses for GET requests to ensure that only non-malicious file types
   * are shown directly in the browser. It will extract the file name and type
   * from the "filename" and "filetype".
   * See https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Disposition
   */
  filterContentType(stats: Upload): {
    contentType: string
    contentDisposition: string
  } {
    let contentType: string
    let contentDisposition: string

    const {filetype, filename} = stats.metadata ?? {}

    if (filetype && this.reMimeType.test(filetype)) {
      // If the filetype from metadata is well formed, we forward use this
      // for the Content-Type header. However, only whitelisted mime types
      // will be allowed to be shown inline in the browser
      contentType = filetype

      if (this.mimeInlineBrowserWhitelist.has(filetype)) {
        contentDisposition = 'inline'
      } else {
        contentDisposition = 'attachment'
      }
    } else {
      // If the filetype from the metadata is not well formed, we use a
      // default type and force the browser to download the content
      contentType = 'application/octet-stream'
      contentDisposition = 'attachment'
    }

    // Add a filename to Content-Disposition if one is available in the metadata
    if (filename) {
      const asciiFilename = filename.replace(/[^\x20-\x7e]/gu, '_')
      contentDisposition += `; filename=${this.quote(asciiFilename)}`

      // A header can't hold every character, so the real name goes in `filename*`
      // See https://datatracker.ietf.org/doc/html/rfc6266#section-5
      if (asciiFilename !== filename) {
        contentDisposition += `; filename*=UTF-8''${encodeURIComponent(filename).replace(
          /['()*]/g,
          (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
        )}`
      }
    }

    return {
      contentType,
      contentDisposition,
    }
  }

  /**
   * Convert string to quoted string literals
   */
  quote(value: string) {
    return `"${value.replace(/"/g, '\\"')}"`
  }
}
