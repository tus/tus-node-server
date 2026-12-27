import {Transform, type TransformCallback} from 'node:stream'
import {ERRORS} from '../constants.js'

// TODO: create HttpError and use it everywhere instead of throwing objects
export class MaxFileExceededError extends Error {
  status_code: number
  body: string

  constructor() {
    super(ERRORS.ERR_MAX_SIZE_EXCEEDED.body)
    this.status_code = ERRORS.ERR_MAX_SIZE_EXCEEDED.status_code
    this.body = ERRORS.ERR_MAX_SIZE_EXCEEDED.body
    Object.setPrototypeOf(this, MaxFileExceededError.prototype)
  }
}

/**
 * Fails when more than `maxSize` bytes are written.
 *
 * The chunk that reaches the limit is only passed on once the source has ended. A store
 * would otherwise have a complete upload when more data follows, although the request fails.
 */
export class StreamLimiter extends Transform {
  private maxSize: number
  private currentSize = 0
  /** The chunk that reached `maxSize`. Not copied, like any chunk that a stream buffers. */
  private lastChunk?: Buffer

  constructor(maxSize: number) {
    super()
    this.maxSize = maxSize
  }

  _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback
  ): void {
    this.currentSize += chunk.length
    if (this.currentSize > this.maxSize) {
      callback(new MaxFileExceededError())
    } else if (this.currentSize === this.maxSize && chunk.length > 0) {
      this.lastChunk = chunk
      callback()
    } else {
      callback(null, chunk)
    }
  }

  _flush(callback: TransformCallback): void {
    callback(null, this.lastChunk)
  }
}
