import type {Bucket, CreateWriteStreamOptions, File} from '@google-cloud/storage'
import {randomUUID} from 'node:crypto'
import stream from 'node:stream'
import type http from 'node:http'
import debug from 'debug'

import {ERRORS, TUS_RESUMABLE, Upload, DataStore} from '@tus/utils'

const log = debug('tus-node-server:stores:gcsstore')

type Options = {bucket: Bucket}

/** Whether the last write to the object is the one with this id. */
async function isStored(file: File, write_id: string) {
  try {
    const [{metadata}] = await file.getMetadata()
    return metadata?.write_id === write_id
  } catch (error) {
    log(error)
    return false
  }
}

/**
 * Like `file.createReadStream()`, but retries failed requests itself. When the SDK retries a
 * response such as a 503, it destroys a stream that is still needed for that response. This
 * causes an unhandled rejection, which stops the process.
 */
function createReadStream(file: File) {
  const {requestStream} = file
  file.requestStream = (options) => {
    // The SDK sets the defaults of all these options, but their types don't say so.
    const {
      autoRetry,
      maxRetries = 3,
      retryDelayMultiplier = 2,
      maxRetryDelay = 64,
      totalTimeout = 600,
      retryableErrorFn,
    } = file.storage.retryOptions
    const result = new stream.PassThrough()
    const deadline = Date.now() + totalTimeout * 1000
    let retries = 0

    const retry = () => {
      const remaining = deadline - Date.now()
      if (autoRetry === false || retries >= maxRetries || remaining <= 0) return false
      const delay = retryDelayMultiplier ** ++retries + Math.random()
      setTimeout(send, Math.min(Math.min(delay, maxRetryDelay) * 1000, remaining))
      return true
    }
    const send = () => {
      if (readable.destroyed) return
      let hasResponse = false
      let isRetried = false
      requestStream
        .call(file, {...options, maxRetries: 0})
        .on('error', (error) => {
          // Other errors, such as a failed authentication, are not retried by the SDK either.
          if (!hasResponse && error.name === 'FetchError') isRetried ||= retry()
          if (!isRetried) result.destroy(error)
        })
        .on('response', (response) => {
          hasResponse = true
          const {statusCode: code, statusMessage} = response
          if (code < 200 || code > 299) {
            const error = Object.assign(new Error(statusMessage), {code})
            isRetried = Boolean(retryableErrorFn?.(error)) && retry()
          }
          // The SDK can not handle a response either if nobody reads the stream anymore.
          if (!isRetried && !readable.destroyed) result.emit('response', response)
        })
        .resume()
    }
    send()
    // `createReadStream` only uses the events of this stream.
    return result as unknown as ReturnType<File['requestStream']>
  }

  const readable = file.createReadStream()
  return readable
}

export class GCSStore extends DataStore {
  bucket: Bucket

  constructor(options: Options) {
    super()

    if (!options.bucket) {
      throw new Error('GCSDataStore must have a bucket')
    }

    this.bucket = options.bucket

    this.extensions = ['creation', 'creation-with-upload', 'creation-defer-length']
  }

  create(file: Upload): Promise<Upload> {
    return new Promise((resolve, reject) => {
      if (!file.id) {
        reject(ERRORS.FILE_NOT_FOUND)
        return
      }

      const gcs_file = this.bucket.file(file.id)

      file.storage = {type: 'gcs', path: file.id, bucket: this.bucket.name}

      const options: CreateWriteStreamOptions = {
        metadata: {
          metadata: {
            tus_version: TUS_RESUMABLE,
            ...this.#stringifyUploadKeys(file),
          },
        },
      }
      if (file.metadata?.contentType) {
        options.contentType = file.metadata.contentType
      }
      const fake_stream = new stream.PassThrough()
      fake_stream.end()
      fake_stream
        .pipe(gcs_file.createWriteStream(options))
        .on('error', reject)
        .on('finish', () => {
          resolve(file)
        })
    })
  }

  read(file_id: string) {
    return createReadStream(this.bucket.file(file_id))
  }

  /**
   * Get the file metatata from the object in GCS, then upload a new version
   * passing through the metadata to the new version. This only succeeds if the
   * object did not change in the meantime.
   */
  async write(
    readable: http.IncomingMessage | stream.Readable,
    id: string,
    offset: number
  ): Promise<number> {
    if (!id) {
      throw ERRORS.FILE_NOT_FOUND
    }

    // GCS Doesn't persist metadata within versions,
    // get that metadata first
    const file = this.bucket.file(id)
    return this.#readUpload(file).then((upload) => {
      return new Promise((resolve, reject) => {
        // The server compares the offsets, too, but the upload can have changed since then.
        if (offset !== upload.offset) {
          reject(ERRORS.INVALID_OFFSET)
          return
        }

        const {generation, metageneration, contentType} = file.metadata
        // Makes `createWriteStream` send `ifGenerationMatch`. Its `preconditionOpts` would also
        // enable the stream retries of the SDK, which can stop the process with an unhandled error.
        file.generation = Number(generation)
        const write_id = randomUUID()
        // Data for a later offset first goes to an object that only this request uses.
        const destination =
          upload.offset === 0 ? file : this.bucket.file(`${id}_patch_${write_id}`)

        const options = {
          contentType: upload.metadata?.contentType || contentType,
          metadata: {
            metadata: {
              tus_version: TUS_RESUMABLE,
              ...this.#stringifyUploadKeys(upload),
              write_id,
            },
          },
        } satisfies CreateWriteStreamOptions
        const write_stream = destination.createWriteStream(
          file === destination ? options : {}
        )
        if (!write_stream || readable.destroyed) {
          reject(ERRORS.FILE_WRITE_ERROR)
          return
        }

        let bytes_received = upload.offset
        readable.on('data', (buffer) => {
          bytes_received += buffer.length
        })
        stream.pipeline(readable, write_stream, async (e) => {
          // biome-ignore lint/suspicious/noExplicitAny: errors of the SDK have a code
          let error: any = e
          if (file !== destination) {
            // `bucket.combine` can't set the metadata, and GCS does not copy it from the sources.
            // Without the precondition, a retry could append the same data twice.
            error ??= await file
              .request({
                method: 'POST',
                uri: '/compose',
                qs: {
                  ifGenerationMatch: generation,
                  ifMetagenerationMatch: metageneration,
                },
                json: {
                  destination: {contentType: options.contentType, ...options.metadata},
                  sourceObjects: [
                    {name: file.name, generation},
                    {name: destination.name, generation: destination.metadata.generation},
                  ],
                },
              })
              .then(
                () => null,
                (reason) => reason
              )
          }
          if (error) {
            log(error)
            // The response can be lost although the data was stored. But with this code, the SDK
            // found wrong data in the object and could not delete it.
            if (
              error.code !== 'FILE_NO_UPLOAD_DELETE' &&
              (await isStored(file, write_id))
            ) {
              error = null
            }
          }
          if (file !== destination) {
            await destination.delete({ignoreNotFound: true}).catch(log)
          }
          if (error) {
            // 412: the object changed since its metadata was loaded.
            const isConflict = Number(error.code ?? error.status) === 412
            reject(isConflict ? ERRORS.INVALID_OFFSET : ERRORS.FILE_WRITE_ERROR)
          } else {
            log(`${bytes_received} bytes written`)
            resolve(bytes_received)
          }
        })
      })
    })
  }

  getUpload(id: string): Promise<Upload> {
    if (!id) {
      return Promise.reject(ERRORS.FILE_NOT_FOUND)
    }
    return this.#readUpload(this.bucket.file(id))
  }

  #readUpload(file: File): Promise<Upload> {
    const id = file.name
    return new Promise((resolve, reject) => {
      // biome-ignore lint/suspicious/noExplicitAny: todo
      file.getMetadata((error: any, metadata: any) => {
        if (error && error.code === 404) {
          return reject(ERRORS.FILE_NOT_FOUND)
        }

        if (error) {
          log('[GCSDataStore] getFileMetadata', error)
          return reject(error)
        }

        // Not an upload, or one that lost its metadata in an older version of this store.
        if (!metadata.metadata?.tus_version) {
          return reject(ERRORS.FILE_NOT_FOUND)
        }

        const {size, metadata: meta} = metadata.metadata
        return resolve(
          new Upload({
            id,
            size: size ? Number.parseInt(size, 10) : undefined,
            offset: Number.parseInt(metadata.size, 10), // `size` is set by GCS
            metadata: meta ? JSON.parse(meta) : undefined,
            storage: {type: 'gcs', path: id, bucket: this.bucket.name},
          })
        )
      })
    })
  }

  async declareUploadLength(id: string, upload_length: number) {
    const upload = await this.getUpload(id)

    upload.size = upload_length

    await this.bucket.file(id).setMetadata({metadata: this.#stringifyUploadKeys(upload)})
  }
  /**
   * Convert the Upload object to a format that can be stored in GCS metadata.
   */
  #stringifyUploadKeys(upload: Upload) {
    return {
      ...(upload.size === undefined ? {} : {size: upload.size}),
      sizeIsDeferred: `${upload.sizeIsDeferred}`,
      offset: upload.offset,
      metadata: JSON.stringify(upload.metadata),
      storage: JSON.stringify(upload.storage),
    }
  }
}
