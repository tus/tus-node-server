import os from 'node:os'
import fs, {promises as fsProm} from 'node:fs'
import stream, {promises as streamProm} from 'node:stream'
import type {Readable} from 'node:stream'

import type AWS from '@aws-sdk/client-s3'
import {S3, type S3ClientConfig} from '@aws-sdk/client-s3'
import debug from 'debug'

import {
  DataStore,
  StreamSplitter,
  Upload,
  ERRORS,
  TUS_RESUMABLE,
  type KvStore,
  MemoryKvStore,
  type WithUploadLock,
} from '@tus/utils'

import {Semaphore, type Permit} from './semaphore.js'
import MultiStream from 'multistream'
import crypto from 'node:crypto'
import path from 'node:path'

const log = debug('tus-node-server:stores:s3store')

export type Options = {
  /**
   * The preferred part size for parts send to S3. Can not be lower than 5MiB or more than 5GiB.
   * The server calculates the optimal part size, which takes this size into account,
   * but may increase it to not exceed the S3 10K parts limit.
   */
  partSize?: number
  /**
   * The minimal part size for parts.
   * Can be used to ensure that all non-trailing parts are exactly the same size.
   * Can not be lower than 5MiB or more than 5GiB.
   */
  minPartSize?: number
  /**
   * The maximum number of parts allowed in a multipart upload. Defaults to 10,000.
   */
  maxMultipartParts?: number
  useTags?: boolean
  maxConcurrentPartUploads?: number
  cache?: KvStore<MetadataValue>
  expirationPeriodInMilliseconds?: number
  // Options to pass to the AWS S3 SDK.
  s3ClientConfig: S3ClientConfig & {bucket: string}
}

export type MetadataValue = {
  file: Upload
  'upload-id': string
  'tus-version': string
  'tus-completed'?: 'true' | 'false'
}

function calcOffsetFromParts(parts?: Array<AWS.Part>) {
  return parts && parts.length > 0 ? parts.reduce((a, b) => a + (b.Size ?? 0), 0) : 0
}

// Parts of one request upload at the same time, so one can fail while a later one is stored.
// The upload then has parts 1 and 3 and no part 2, and S3 would complete it that way. Only
// the parts before the first missing number hold consecutive bytes of the upload: the offset
// counts those and the next write continues after them. An empty part counts as missing,
// see `emptyPartsOutOfOrder`. `parts` is sorted by part number.
function partsInOrder(parts: Array<AWS.Part>): Array<AWS.Part> {
  const missing = parts.findIndex(
    (part, index) => part.PartNumber !== index + 1 || !part.Size
  )
  return missing === -1 ? parts : parts.slice(0, missing)
}

// S3 cannot refuse a write that arrives late, for example from a request that lost the
// upload lock while its PutObject was still in flight. The incomplete part therefore
// records the offset of its first byte, and only counts while that is where the parts end.
// A late one then either holds the right bytes for its position or is ignored, instead of
// being appended after parts that another request wrote in the meantime.
const INCOMPLETE_PART_OFFSET = 'tus-offset'

function incompletePartStartsAt(
  metadata: Record<string, string> | undefined,
  offset: number
): boolean {
  const stamp = metadata?.[INCOMPLETE_PART_OFFSET]
  // Incomplete parts written before the stamp existed have none and count as they did.
  return stamp === undefined || stamp === String(offset)
}

// Filled by `getIncompletePart`. `stale` is set when there is an incomplete part that
// does not count, and that was therefore not returned. `stamped` is set when the one it
// returns records its offset.
type IncompletePartState = {stale?: boolean; stamped?: boolean}

const S3_NOT_FOUND_ERROR_CODES = new Set(['NotFound', 'NoSuchKey', 'NoSuchUpload'])
// Excludes `NotFound`, which the AWS SDK also assigns to any 404 without an S3 error code.
const S3_MISSING_UPLOAD_ERROR_CODES = new Set(['NoSuchKey', 'NoSuchUpload'])
const S3_INVALID_PART_ERROR_CODES = new Set(['InvalidPart'])

function throwIfDestroyed(src: stream.Readable) {
  if (src.destroyed) {
    throw src.errored ?? ERRORS.ABORTED
  }
}

function isS3Error(error: unknown, codes: Set<string>): boolean {
  if (typeof error !== 'object' || error === null) {
    return false
  }

  return (
    ('name' in error && typeof error.name === 'string' && codes.has(error.name)) ||
    ('Code' in error && typeof error.Code === 'string' && codes.has(error.Code))
  )
}

/**
 * The ETag that S3 gives to an object with these parts. Some S3-compatible services do this
 * in another way, so a different ETag does not prove that the object has other parts.
 */
function multipartETag(parts: Array<AWS.Part>): string {
  const hash = crypto.createHash('md5')
  for (const {ETag = ''} of parts) hash.update(ETag.replaceAll('"', ''), 'hex')
  return `"${hash.digest('hex')}-${parts.length}"`
}

function isS3NotFoundError(error: unknown, codes = S3_NOT_FOUND_ERROR_CODES): boolean {
  return isS3Error(error, codes)
}

// Implementation (based on https://github.com/tus/tusd/blob/master/s3store/s3store.go)
//
// Once a new tus upload is initiated, multiple objects in S3 are created:
//
// First of all, a new info object is stored which contains (as Metadata) a JSON-encoded
// blob of general information about the upload including its size and meta data.
// This kind of objects have the suffix ".info" in their key.
//
// In addition a new multipart upload
// (http://docs.aws.amazon.com/AmazonS3/latest/dev/uploadobjusingmpu.html) is
// created. Whenever a new chunk is uploaded to tus-node-server using a PATCH request, a
// new part is pushed to the multipart upload on S3.
//
// If meta data is associated with the upload during creation, it will be added
// to the multipart upload and after finishing it, the meta data will be passed
// to the final object. However, the metadata which will be attached to the
// final object can only contain ASCII characters and every non-ASCII character
// will be replaced by a question mark (for example, "Menü" will be "Men?").
// However, this does not apply for the metadata returned by the `_getMetadata`
// function since it relies on the info object for reading the metadata.
// Therefore, HEAD responses will always contain the unchanged metadata, Base64-
// encoded, even if it contains non-ASCII characters.
//
// Once the upload is finished, the multipart upload is completed, resulting in
// the entire file being stored in the bucket. The info object, containing
// meta data is not deleted.
//
// Considerations
//
// In order to support tus' principle of resumable upload, S3's Multipart-Uploads
// are internally used.
// For each incoming PATCH request (a call to `write`), a new part is uploaded
// to S3.
export class S3Store extends DataStore {
  protected bucket: string
  protected cache: KvStore<MetadataValue>
  protected client: S3
  protected preferredPartSize: number
  protected expirationPeriodInMilliseconds = 0
  protected useTags = true
  protected partUploadSemaphore: Semaphore
  public maxMultipartParts = 10_000
  public minPartSize = 5_242_880 // 5MiB
  public maxUploadSize = 5_497_558_138_880 as const // 5TiB

  constructor(options: Options) {
    super()
    const {maxMultipartParts, partSize, minPartSize, s3ClientConfig} = options
    const {bucket, ...restS3ClientConfig} = s3ClientConfig
    this.extensions = [
      'creation',
      'creation-with-upload',
      'creation-defer-length',
      'termination',
      'expiration',
    ]
    this.bucket = bucket
    this.preferredPartSize = partSize || 8 * 1024 * 1024
    if (minPartSize) {
      this.minPartSize = minPartSize
    }
    if (maxMultipartParts) {
      this.maxMultipartParts = maxMultipartParts
    }
    this.expirationPeriodInMilliseconds = options.expirationPeriodInMilliseconds ?? 0
    this.useTags = options.useTags ?? true
    this.cache = options.cache ?? new MemoryKvStore<MetadataValue>()
    this.client = new S3(restS3ClientConfig)
    this.partUploadSemaphore = new Semaphore(options.maxConcurrentPartUploads ?? 60)
  }

  protected shouldUseExpirationTags() {
    return this.expirationPeriodInMilliseconds !== 0 && this.useTags
  }

  protected useCompleteTag(value: 'true' | 'false') {
    if (!this.shouldUseExpirationTags()) {
      return undefined
    }

    return `Tus-Completed=${value}`
  }

  /**
   * Saves upload metadata to a `${file_id}.info` file on S3.
   * Please note that the file is empty and the metadata is saved
   * on the S3 object's `Metadata` field, so that only a `headObject`
   * is necessary to retrieve the data.
   */
  protected async saveMetadata(upload: Upload, uploadId: string) {
    log(`[${upload.id}] saving metadata`)
    const metadata: Record<string, string> = {
      'upload-id': uploadId,
      'tus-version': TUS_RESUMABLE,
    }
    if (this.shouldUseExpirationTags()) {
      metadata['tus-completed'] = 'false'
    }
    await this.client.putObject({
      Bucket: this.bucket,
      Key: this.infoKey(upload.id),
      Body: JSON.stringify(upload),
      Tagging: this.useCompleteTag('false'),
      Metadata: metadata,
    })
    log(`[${upload.id}] metadata file saved`)
  }

  protected async completeMetadata(upload: Upload) {
    if (!this.shouldUseExpirationTags()) {
      return
    }

    const {'upload-id': uploadId} = await this.getMetadata(upload.id)
    await this.client.putObject({
      Bucket: this.bucket,
      Key: this.infoKey(upload.id),
      Body: JSON.stringify(upload),
      Tagging: this.useCompleteTag('true'),
      Metadata: {
        'upload-id': uploadId,
        'tus-version': TUS_RESUMABLE,
        'tus-completed': 'true',
      },
    })
  }

  /**
   * Retrieves upload metadata previously saved in `${file_id}.info`.
   * There's a small and simple caching mechanism to avoid multiple
   * HTTP calls to S3.
   */
  protected async getMetadata(id: string): Promise<MetadataValue> {
    const cached = await this.cache.get(id)
    if (cached) {
      return cached
    }

    const {Metadata, Body} = await this.client.getObject({
      Bucket: this.bucket,
      Key: this.infoKey(id),
    })
    const file = JSON.parse((await Body?.transformToString()) as string)
    const metadata: MetadataValue = {
      'tus-version': Metadata?.['tus-version'] as string,
      'upload-id': Metadata?.['upload-id'] as string,
      'tus-completed': Metadata?.['tus-completed'] as MetadataValue['tus-completed'],
      file: new Upload({
        id,
        size: Number.isFinite(file.size) ? Number.parseInt(file.size, 10) : undefined,
        offset: Number.parseInt(file.offset, 10),
        metadata: file.metadata,
        creation_date: file.creation_date,
        storage: file.storage,
      }),
    }
    await this.cache.set(id, metadata)
    return metadata
  }

  protected infoKey(id: string) {
    return `${id}.info`
  }

  protected partKey(id: string, isIncomplete = false) {
    if (isIncomplete) {
      id += '.part'
    }

    // TODO: introduce ObjectPrefixing for parts and incomplete parts.
    // ObjectPrefix is prepended to the name of each S3 object that is created
    // to store uploaded files. It can be used to create a pseudo-directory
    // structure in the bucket, e.g. "path/to/my/uploads".
    return id
  }

  protected async uploadPart(
    metadata: MetadataValue,
    readStream: fs.ReadStream | Readable | Buffer,
    partNumber: number
  ): Promise<string> {
    const data = await this.client.uploadPart({
      Bucket: this.bucket,
      Key: metadata.file.id,
      UploadId: metadata['upload-id'],
      PartNumber: partNumber,
      Body: readStream,
    })
    log(`[${metadata.file.id}] finished uploading part #${partNumber}`)
    return data.ETag as string
  }

  /**
   * Stores a chunk that is too small for a part. `offset` is the offset of its first
   * byte in the upload.
   */
  protected async uploadIncompletePart(
    id: string,
    readStream: fs.ReadStream | Readable,
    offset?: number
  ): Promise<string> {
    const data = await this.client.putObject({
      Bucket: this.bucket,
      Key: this.partKey(id, true),
      Body: readStream,
      Tagging: this.useCompleteTag('false'),
      Metadata:
        offset === undefined ? undefined : {[INCOMPLETE_PART_OFFSET]: String(offset)},
    })
    log(`[${id}] finished uploading incomplete part`)
    return data.ETag as string
  }

  protected async downloadIncompletePart(
    id: string,
    offset?: number,
    state: IncompletePartState = {}
  ) {
    const incompletePart = await this.getIncompletePart(id, offset, state)

    if (!incompletePart) {
      return
    }
    const filePath = await this.uniqueTmpFileName('tus-s3-incomplete-part-')

    try {
      let incompletePartSize = 0

      const byteCounterTransform = new stream.Transform({
        transform(chunk, _, callback) {
          incompletePartSize += chunk.length
          callback(null, chunk)
        },
      })

      // write to temporary file
      await streamProm.pipeline(
        incompletePart,
        byteCounterTransform,
        fs.createWriteStream(filePath)
      )

      const createReadStream = (options: {cleanUpOnEnd: boolean}) => {
        const fileReader = fs.createReadStream(filePath)

        if (options.cleanUpOnEnd) {
          fileReader.on('end', () => {
            fs.unlink(filePath, () => {
              // ignore
            })
          })

          fileReader.on('error', (err) => {
            fileReader.destroy(err)
            fs.unlink(filePath, () => {
              // ignore
            })
          })
        }

        return fileReader
      }

      return {
        size: incompletePartSize,
        // Whether it records its offset. One that does cannot be counted next to a part
        // that holds its bytes.
        stamped: state.stamped === true,
        path: filePath,
        createReader: createReadStream,
      }
    } catch (err) {
      fsProm.rm(filePath).catch(() => {
        /* ignore */
      })
      throw err
    }
  }

  /**
   * Gets the incomplete part. When `offset` is given, the end of the uploaded parts,
   * an incomplete part that does not start there was left by a late write: it is not
   * returned, and `state.stale` is set. Nothing is deleted here, `write` removes it once
   * it has accepted the offset.
   */
  protected async getIncompletePart(
    id: string,
    offset?: number,
    state: IncompletePartState = {}
  ): Promise<Readable | undefined> {
    try {
      const data = await this.client.getObject({
        Bucket: this.bucket,
        Key: this.partKey(id, true),
      })
      const body = data.Body as Readable

      // The stamp comes with the body, so the two cannot belong to different writes.
      if (offset !== undefined && !incompletePartStartsAt(data.Metadata, offset)) {
        log(`[${id}] ignoring an incomplete part that does not start at ${offset}`)
        body.destroy()
        state.stale = true
        return undefined
      }
      state.stamped = data.Metadata?.[INCOMPLETE_PART_OFFSET] !== undefined

      return body
    } catch (error) {
      if (isS3NotFoundError(error)) {
        return undefined
      }

      throw error
    }
  }

  /**
   * Gets the size of the incomplete part. When `offset` is given, the end of the uploaded
   * parts, an incomplete part that does not start there is not counted.
   */
  protected async getIncompletePartSize(
    id: string,
    offset?: number
  ): Promise<number | undefined> {
    try {
      const data = await this.client.headObject({
        Bucket: this.bucket,
        Key: this.partKey(id, true),
      })
      if (offset !== undefined && !incompletePartStartsAt(data.Metadata, offset)) {
        return undefined
      }
      return data.ContentLength
    } catch (error) {
      if (isS3NotFoundError(error)) {
        return undefined
      }
      throw error
    }
  }

  protected async deleteIncompletePart(id: string): Promise<void> {
    await this.client.deleteObject({
      Bucket: this.bucket,
      Key: this.partKey(id, true),
    })
  }

  /**
   * Parts stored after a missing one hold the bytes for positions that depended on the
   * size of the missing part. Once that number is written again they would follow it and
   * count, whatever the size of the new part. S3 cannot delete a part, so they are
   * replaced by empty ones before anything else is written. These are part uploads, so
   * each one takes a permit.
   */
  protected async emptyPartsOutOfOrder(
    metadata: MetadataValue,
    parts: Array<AWS.Part>
  ): Promise<void> {
    const stored = parts.filter((part) => part.Size)
    if (stored.length === 0) {
      return
    }
    log(`[${metadata.file.id}] emptying ${stored.length} parts after a missing part`)
    let failed = false
    const promises = stored.map(async (part) => {
      const permit = await this.partUploadSemaphore.acquire()
      try {
        // The write rejects after a failure, so the parts not yet started are left alone.
        if (!failed) {
          await this.uploadPart(metadata, Buffer.alloc(0), part.PartNumber as number)
        }
      } catch (error) {
        failed = true
        throw error
      } finally {
        permit.release().catch(() => {
          /* ignore */
        })
      }
    })

    // Wait for all promises, as `uploadParts` does. An upload that is still running when
    // the write rejects would land after the upload is unlocked, and could empty a part
    // that the next request stored.
    await Promise.allSettled(promises)
    // But we do want to reject the promise if any of the promises reject.
    await Promise.all(promises)
  }

  /**
   * Uploads a stream to s3 using multiple parts. `uploaded` is filled with the parts
   * this call uploads, in part number order.
   */
  protected async uploadParts(
    metadata: MetadataValue,
    readStream: stream.Readable,
    currentPartNumber: number,
    offset: number,
    uploaded: Array<AWS.Part> = []
  ): Promise<number> {
    const size = metadata.file.size
    const promises: Promise<void>[] = []
    let pendingChunkFilepath: string | null = null
    let bytesUploaded = 0
    let permit: Permit | undefined

    const splitterStream = new StreamSplitter({
      chunkSize: this.calcOptimalPartSize(size),
      directory: os.tmpdir(),
    })
      .on('beforeChunkStarted', async () => {
        const acquired = await this.partUploadSemaphore.acquire()
        // The stream can fail while this waits. `chunkError` was emitted before the
        // permit existed, so it is given back here.
        if (splitterStream.destroyed) {
          await acquired.release()
          return
        }
        permit = acquired
      })
      .on('chunkStarted', (filepath) => {
        pendingChunkFilepath = filepath
      })
      .on('chunkFinished', ({path, size: partSize}) => {
        pendingChunkFilepath = null

        // The upload of this chunk holds the permit from here on. `chunkError` must not
        // release it while the part is still uploading.
        const acquiredPermit = permit
        permit = undefined
        const partNumber = currentPartNumber++
        const chunkOffset = offset

        offset += partSize

        const isFinalPart = size === offset
        const isPart = partSize >= this.minPartSize || isFinalPart
        const part: AWS.Part = {PartNumber: partNumber, Size: partSize}
        // The part uploads of this request, which all started before this chunk.
        const earlier = isPart ? [] : promises.slice()

        if (isPart) {
          uploaded.push(part)
        }

        // biome-ignore lint/suspicious/noAsyncPromiseExecutor: it's fine
        const deferred = new Promise<void>(async (resolve, reject) => {
          let readable: fs.ReadStream | undefined
          try {
            // Only the first chunk of each PATCH request can prepend
            // an incomplete part (last chunk) from the previous request.
            readable = fs.createReadStream(path)
            readable.on('error', reject)

            if (isPart) {
              part.ETag = await this.uploadPart(metadata, readable, partNumber)
            } else {
              // The incomplete part is the last chunk, and it replaces the one this
              // request resumed from. It is stored only once every part before it is, so
              // that the upload still has the bytes it had if one of them fails.
              await Promise.all(earlier)
              await this.uploadIncompletePart(metadata.file.id, readable, chunkOffset)
            }

            bytesUploaded += partSize
            resolve()
          } catch (error) {
            // If there's an error, destroy the splitter to stop processing more chunks
            splitterStream.destroy(error)
            reject(error)
          } finally {
            // The SDK doesn't consume the body if the request fails early.
            readable?.destroy()
            fsProm.rm(path).catch(() => {
              /* ignore */
            })
            acquiredPermit?.release().catch(() => {
              /* ignore */
            })
          }
        })

        // Prevent unhandled promise rejection before Promise.all is awaited
        // we can ignore the error here as it will still be thrown by Promise.all below
        deferred.catch(() => {
          /* ignore */
        })

        promises.push(deferred)
      })
      .on('chunkError', () => {
        permit?.release().catch(() => {
          /* ignore */
        })
      })

    try {
      await streamProm.pipeline(readStream, splitterStream)
    } catch (error) {
      if (pendingChunkFilepath !== null) {
        try {
          await fsProm.rm(pendingChunkFilepath)
        } catch {
          log(`[${metadata.file.id}] failed to remove chunk ${pendingChunkFilepath}`)
        }
      }
      promises.push(Promise.reject(error))
    } finally {
      // Wait for all promises. We don't want to return
      // early have have promises running in the background.
      await Promise.allSettled(promises)
      // But we do want to reject the promise if any of the promises reject.
      await Promise.all(promises)
    }

    return bytesUploaded
  }

  /**
   * Completes a multipart upload on S3.
   * This is where S3 concatenates all the uploaded parts.
   */
  protected async finishMultipartUpload(metadata: MetadataValue, parts: Array<AWS.Part>) {
    // Handle zero-byte uploads - S3 requires at least one part to complete a multipart upload
    // S3 allows the last part to be 0 bytes, so we upload a single empty part
    if (parts.length === 0) {
      const eTag = await this.uploadPart(metadata, Buffer.alloc(0), 1)
      parts.push({
        ETag: eTag,
        PartNumber: 1,
      })
    }

    const response = await this.client
      .completeMultipartUpload({
        Bucket: this.bucket,
        Key: metadata.file.id,
        UploadId: metadata['upload-id'],
        MultipartUpload: {
          Parts: parts.map((part) => {
            return {
              ETag: part.ETag,
              PartNumber: part.PartNumber,
            }
          }),
        },
      })
      .catch(async (error) => {
        // Maybe S3 completed the upload, but the answer was lost and the SDK tried again.
        if (!isS3NotFoundError(error, S3_MISSING_UPLOAD_ERROR_CODES)) throw error
        // The object can also be from another request, so it must have these parts.
        const object = await this.headObject(metadata.file.id)
        if (!object || object.ETag !== multipartETag(parts)) throw error
        log(`[${metadata.file.id}] was already completed`)
      })
    return response?.Location
  }

  /**
   * Gets the number of complete parts/chunks already uploaded to S3.
   * Retrieves only consecutive parts.
   */
  protected async retrieveParts(
    id: string,
    partNumberMarker?: string
  ): Promise<Array<AWS.Part>> {
    const metadata = await this.getMetadata(id)

    const params: AWS.ListPartsCommandInput = {
      Bucket: this.bucket,
      Key: id,
      UploadId: metadata['upload-id'],
      PartNumberMarker: partNumberMarker,
    }

    const data = await this.client.listParts(params)

    let parts = data.Parts ?? []

    if (data.IsTruncated) {
      const rest = await this.retrieveParts(id, data.NextPartNumberMarker)
      parts = [...parts, ...rest]
    }

    if (!partNumberMarker) {
      // biome-ignore lint/style/noNonNullAssertion: it's fine
      parts.sort((a, b) => a.PartNumber! - b.PartNumber!)
    }

    return parts
  }

  /**
   * Removes cached data for a given file.
   */
  protected async clearCache(id: string) {
    log(`[${id}] removing cached data`)
    await this.cache.delete(id)
  }

  protected calcOptimalPartSize(size?: number): number {
    // When upload size is not know we assume largest possible value (`maxUploadSize`)
    if (size === undefined) {
      size = this.maxUploadSize
    }

    let optimalPartSize: number

    // When upload is smaller or equal to PreferredPartSize, we upload in just one part.
    if (size <= this.preferredPartSize) {
      optimalPartSize = size
    }
    // Does the upload fit in MaxMultipartParts parts or less with PreferredPartSize.
    else if (size <= this.preferredPartSize * this.maxMultipartParts) {
      optimalPartSize = this.preferredPartSize
      // The upload is too big for the preferred size.
      // We devide the size with the max amount of parts and round it up.
    } else {
      optimalPartSize = Math.ceil(size / this.maxMultipartParts)
    }

    // Always ensure the part size is at least minPartSize
    return Math.max(optimalPartSize, this.minPartSize)
  }

  /**
   * Creates a multipart upload on S3 attaching any metadata to it.
   * Also, a `${file_id}.info` file is created which holds some information
   * about the upload itself like: `upload-id`, `upload-length`, etc.
   */
  public async create(upload: Upload) {
    log(`[${upload.id}] initializing multipart upload`)
    upload.creation_date = new Date().toISOString()

    const request: AWS.CreateMultipartUploadCommandInput = {
      Bucket: this.bucket,
      Key: upload.id,
      Metadata: {
        'tus-version': TUS_RESUMABLE,
        ...(this.shouldUseExpirationTags() && {'tus-created': upload.creation_date}),
      },
    }

    if (upload.metadata?.contentType) {
      request.ContentType = upload.metadata.contentType
    }

    if (upload.metadata?.cacheControl) {
      request.CacheControl = upload.metadata.cacheControl
    }

    if (upload.metadata?.contentEncoding) {
      request.ContentEncoding = upload.metadata.contentEncoding
    }

    const res = await this.client.createMultipartUpload(request)
    upload.storage = {
      type: 's3',
      path: res.Key as string,
      bucket: this.bucket,
    }
    await this.saveMetadata(upload, res.UploadId as string)
    log(`[${upload.id}] multipart upload created (${res.UploadId})`)

    return upload
  }

  async read(id: string): Promise<stream.Readable> {
    const data = await this.client.getObject({
      Bucket: this.bucket,
      Key: id,
    })
    return data.Body as Readable
  }

  /**
   * Write to the file, starting at the provided offset
   */
  public async write(src: stream.Readable, id: string, offset: number): Promise<number> {
    // Metadata request needs to happen first
    const metadata = await this.getMetadata(id)
    let listed: Array<AWS.Part>
    try {
      listed = await this.retrieveParts(id)
    } catch (error) {
      if (
        offset === metadata.file.size &&
        isS3NotFoundError(error, S3_MISSING_UPLOAD_ERROR_CODES) &&
        // The multipart upload is also missing if it was aborted.
        (await this.headObject(id))?.ContentLength === offset
      ) {
        log(`[${id}] is already finished`)
        for await (const chunk of src) {
          if (chunk.length > 0) throw ERRORS.ERR_SIZE_EXCEEDED
        }
        // This could have failed after the upload was finished.
        await this.completeMetadata(metadata.file)
        await this.clearCache(id)
        return offset
      }
      throw error
    }
    const parts = partsInOrder(listed)
    const nextPartNumber = parts.length + 1

    const partsEnd = calcOffsetFromParts(parts)
    const state: IncompletePartState = {}
    const incompletePart = await this.downloadIncompletePart(id, partsEnd, state)
    const requestedOffset = offset

    // The offset was checked against an earlier read. If a late write changed the upload
    // since, the body would land at the wrong position: let the client read the offset again.
    // Nothing is written or deleted before this check, so a rejected write leaves the
    // upload as it found it.
    if (partsEnd + (incompletePart?.size ?? 0) !== requestedOffset) {
      if (incompletePart) {
        fsProm.rm(incompletePart.path, {force: true}).catch(() => {
          /* ignore */
        })
      }
      throw ERRORS.INVALID_OFFSET
    }

    try {
      await this.emptyPartsOutOfOrder(metadata, listed.slice(parts.length))

      if (incompletePart) {
        // `src` can fail while we wait on S3. `MultiStream` misses errors emitted before it
        // is constructed and would wait forever. Checking before the delete as well keeps
        // the stored bytes, so the client can resume.
        throwIfDestroyed(src)
        // A stamped incomplete part stays in S3 while its bytes are sent again. Until they
        // are stored it is the only copy of bytes the client was told are safe, so a write
        // that fails must leave it there. It cannot be counted twice: once a part holds
        // its bytes, the parts end past its stamp and it no longer counts.
        //
        // One without a stamp would be counted next to that part, so it is deleted once
        // the file is on disk.
        if (!incompletePart.stamped) {
          await this.deleteIncompletePart(id)
          throwIfDestroyed(src)
        }
      } else if (state.stale) {
        // This write may not store an incomplete part of its own to replace it.
        log(`[${id}] removing an incomplete part that does not start at ${partsEnd}`)
        await this.deleteIncompletePart(id).catch((error) => {
          log(`[${id}] failed to remove a stale incomplete part`, error)
        })
      }
    } catch (error) {
      if (incompletePart) {
        fsProm.rm(incompletePart.path).catch(() => {
          /* ignore */
        })
      }
      throw error
    }

    if (incompletePart) {
      offset = requestedOffset - incompletePart.size
      src = new MultiStream([incompletePart.createReader({cleanUpOnEnd: true}), src])
    }

    const uploaded: Array<AWS.Part> = []
    const bytesUploaded = await this.uploadParts(
      metadata,
      src,
      nextPartNumber,
      offset,
      uploaded
    )

    // The write ended on a part, so no new incomplete part replaced the one it resumed
    // from. The stamp already keeps that one from counting.
    if (incompletePart?.stamped && bytesUploaded === calcOffsetFromParts(uploaded)) {
      await this.deleteIncompletePart(id).catch((error) => {
        log(`[${id}] failed to remove a stale incomplete part`, error)
      })
    }

    // The size of the incomplete part should not be counted, because the
    // process of the incomplete part should be fully transparent to the user.
    const newOffset = requestedOffset + bytesUploaded - (incompletePart?.size ?? 0)

    if (metadata.file.size === newOffset) {
      try {
        // Complete with the parts this write listed and uploaded, not with a new listing:
        // S3 then refuses a part that a late write replaced, and leaves out one it added
        // or one that was emptied and never written again.
        // A subclass whose `uploadParts` does not report its parts gets a new listing.
        const reported = uploaded.length > 0 || bytesUploaded === 0
        await this.finishMultipartUpload(
          metadata,
          reported ? [...parts, ...uploaded] : partsInOrder(await this.retrieveParts(id))
        )
        await this.completeMetadata(metadata.file)
        await this.clearCache(id)
      } catch (error) {
        log(`[${id}] failed to finish upload`, error)
        if (isS3Error(error, S3_INVALID_PART_ERROR_CODES)) {
          // The parts no longer are the ones this upload wrote, so no later request can
          // complete it with the right content. Removing it makes the client start again.
          await this.remove(id, {keepFinished: true}).catch((removeError) => {
            log(`[${id}] failed to remove an upload with a changed part`, removeError)
          })
        }
        throw error
      }
    }

    return newOffset
  }

  /** Reads the metadata, with errors that can be sent to clients. */
  private async getMetadataForClient(id: string): Promise<MetadataValue> {
    try {
      return await this.getMetadata(id)
    } catch (error) {
      if (isS3NotFoundError(error)) {
        log('getUpload: No file found.', error)
        throw ERRORS.FILE_NOT_FOUND
      }
      // The upload may still exist. After a 404, clients give up on it and forget its URL.
      log(`[${id}] failed to read the metadata`, error)
      // The error can contain details about the AWS account, so do not send it to clients.
      throw Object.assign(
        new Error('Failed to read the metadata of the upload', {cause: error}),
        ERRORS.UNKNOWN_ERROR
      )
    }
  }

  public async getUpload(id: string): Promise<Upload> {
    let metadata = await this.getMetadataForClient(id)
    let offset = 0

    try {
      const parts = partsInOrder(await this.retrieveParts(id))
      offset = calcOffsetFromParts(parts)
    } catch (error) {
      if (!isS3NotFoundError(error, S3_MISSING_UPLOAD_ERROR_CODES)) {
        log(error)
        throw error
      }

      // Another server can have finished, changed or replaced the upload since this one cached it.
      if (this.shouldUseExpirationTags() && metadata['tus-completed'] === 'false') {
        await this.clearCache(id)
        const current = await this.getMetadataForClient(id)
        if (current['upload-id'] !== metadata['upload-id']) return this.getUpload(id)
        metadata = current
      }

      // Assume a missing multipart upload is complete for compatibility.
      return new Upload({
        ...metadata.file,
        offset: metadata.file.size as number,
        size: metadata.file.size,
        needsCompletion: await this.hasPendingCompletion(id, metadata),
        metadata: metadata.file.metadata,
        storage: metadata.file.storage,
      })
    }

    offset += (await this.getIncompletePartSize(id, offset)) ?? 0

    return new Upload({
      ...metadata.file,
      offset,
      size: metadata.file.size,
      // The multipart upload still exists, so there is no object yet.
      needsCompletion: offset === metadata.file.size,
      storage: metadata.file.storage,
    })
  }

  /**
   * Whether S3 assembled the file of this upload, but `completeMetadata` failed after that.
   * Only known with expiration tags, and only for uploads that recorded it in `.info`.
   */
  private async hasPendingCompletion(id: string, metadata: MetadataValue) {
    const {creation_date} = metadata.file
    if (
      !this.shouldUseExpirationTags() ||
      metadata['tus-completed'] !== 'false' ||
      !creation_date ||
      // HEAD would refuse the upload after its deadline, although it is finished.
      Date.now() > this.getExpirationDate(creation_date).getTime()
    ) {
      return false
    }

    // `create` marked the file of this upload, so an aborted upload does not match, even if an
    // older file has its ID.
    const object = await this.headObject(id)
    return object?.Metadata?.['tus-created'] === creation_date
  }

  public async declareUploadLength(file_id: string, upload_length: number) {
    const metadata = await this.getMetadata(file_id)
    if (!metadata.file) {
      throw ERRORS.FILE_NOT_FOUND
    }

    // The cache can return the object it holds, so that one must not change before `.info`
    // is saved: a failure would leave the length in the cache only.
    const file = new Upload({...metadata.file, size: upload_length})

    await this.saveMetadata(file, metadata['upload-id'])
    await this.cache.set(file_id, {...metadata, file})
  }

  public async remove(id: string, {keepFinished = false} = {}): Promise<void> {
    try {
      const {'upload-id': uploadId} = await this.getMetadata(id)

      if (keepFinished) await this.throwIfFinished(id)

      // From the abort until `.info` is deleted, the upload looks finished. So the incomplete
      // part goes first: if a later step fails, its bytes have to be sent again at worst.
      // IDs must be unique and not end in `.info` or `.part`, so all these keys are ours.
      await this.removeIncompletePart(id)
      if (uploadId) {
        await this.abortMultipartUpload(id, uploadId)
      }

      // Another request could finish the upload until it was aborted.
      if (keepFinished) await this.throwIfFinished(id)
      // S3 accepts this if the object is missing.
      else await this.client.deleteObject({Bucket: this.bucket, Key: id})

      // This goes last, because without it a repeated call can not find the rest.
      await this.client.deleteObject({Bucket: this.bucket, Key: this.infoKey(id)})
    } catch (error) {
      if (error === ERRORS.INVALID_TERMINATION) throw error
      log(`[${id}] failed to remove the upload`, error)
      if (isS3NotFoundError(error)) throw ERRORS.FILE_NOT_FOUND
      // The error can contain details about the AWS account, so do not send it to clients.
      throw Object.assign(
        new Error('Failed to remove the upload', {cause: error}),
        ERRORS.UNKNOWN_ERROR
      )
    }

    await this.clearCache(id)
  }

  private async abortMultipartUpload(id: string, uploadId: string): Promise<void> {
    try {
      await this.client.abortMultipartUpload({
        Bucket: this.bucket,
        Key: id,
        UploadId: uploadId,
      })
    } catch (error) {
      // It is gone if the upload is finished, or if an earlier call aborted it.
      if (!isS3NotFoundError(error, S3_MISSING_UPLOAD_ERROR_CODES)) throw error
    }
  }

  private async throwIfFinished(id: string): Promise<void> {
    // Only the object itself tells whether the upload is finished: a missing multipart upload
    // can also be aborted already, and some servers, such as MinIO, accept aborting a finished
    // one.
    if (await this.headObject(id)) throw ERRORS.INVALID_TERMINATION
  }

  private async removeIncompletePart(id: string) {
    // Do not delete a finished upload that has this name nevertheless.
    const part = await this.headObject(this.partKey(id, true))
    if (part && !part.Metadata?.['tus-version']) {
      await this.deleteIncompletePart(id)
    }
  }

  /** Returns nothing if the object is missing. */
  private async headObject(key: string) {
    try {
      return await this.client.headObject({Bucket: this.bucket, Key: key})
    } catch (error) {
      // Without the `s3:ListBucket` permission, S3 answers 403 for a missing object. Reading
      // an existing one is always allowed, because the store can not work without that.
      const {$metadata} = error as {$metadata?: {httpStatusCode?: number}}
      if (isS3NotFoundError(error) || $metadata?.httpStatusCode === 403) return undefined
      throw error
    }
  }

  protected getExpirationDate(created_at: string) {
    const date = new Date(created_at)

    return new Date(date.getTime() + this.getExpiration())
  }

  getExpiration(): number {
    return this.expirationPeriodInMilliseconds
  }

  private async multipartUploadExists(id: string, uploadId: string): Promise<boolean> {
    try {
      await this.client.listParts({
        Bucket: this.bucket,
        Key: id,
        UploadId: uploadId,
        MaxParts: 1,
      })
      return true
    } catch (error) {
      if (isS3NotFoundError(error, S3_MISSING_UPLOAD_ERROR_CODES)) {
        return false
      }
      throw error
    }
  }

  async deleteExpired(
    withLock: WithUploadLock = (_id, callback) => callback()
  ): Promise<number> {
    if (this.getExpiration() === 0) {
      return 0
    }

    let keyMarker: string | undefined
    let uploadIdMarker: string | undefined
    let isTruncated = true
    let deleted = 0
    let failure: PromiseRejectedResult | undefined

    while (isTruncated) {
      const listResponse: AWS.ListMultipartUploadsCommandOutput =
        await this.client.listMultipartUploads({
          Bucket: this.bucket,
          KeyMarker: keyMarker,
          UploadIdMarker: uploadIdMarker,
        })

      const expiredUploads =
        listResponse.Uploads?.filter((multiPartUpload) => {
          const initiatedDate = multiPartUpload.Initiated
          return (
            initiatedDate &&
            Date.now() > this.getExpirationDate(initiatedDate.toISOString()).getTime()
          )
        }) || []

      const results = await Promise.allSettled(
        expiredUploads.map(({Key, UploadId}) => {
          const id = Key as string
          return withLock(id, async () => {
            // A request may have finished or removed the upload before we got the lock.
            if (!(await this.multipartUploadExists(id, UploadId as string))) return

            // Abort last, so that the next cleanup finds the upload again if this fails.
            const {Deleted, Errors} = await this.client.deleteObjects({
              Bucket: this.bucket,
              Delete: {
                Objects: [{Key: this.infoKey(id)}, {Key: this.partKey(id, true)}],
              },
            })
            // If `.info` remained without its multipart upload, the upload would look finished.
            if (Errors?.length) {
              throw new Error(
                `Failed to delete ${Errors.map((error) => `${error.Key} (${error.Code})`).join(', ')}`
              )
            }
            // The same goes for cached metadata.
            await this.clearCache(id)
            await this.client.abortMultipartUpload({
              Bucket: this.bucket,
              Key: id,
              UploadId,
            })
            // A request without the lock, such as `GET`, may have cached the metadata again.
            await this.clearCache(id)
            deleted += Deleted?.length ?? 0
          })
        })
      )
      failure ??= results.find((result) => result.status === 'rejected')

      isTruncated = Boolean(listResponse.IsTruncated)

      if (isTruncated) {
        keyMarker = listResponse.NextKeyMarker
        uploadIdMarker = listResponse.NextUploadIdMarker
      }
    }

    // Thrown last, so that one failing upload does not keep later pages from being cleaned up.
    if (failure) throw failure.reason
    return deleted
  }

  protected async uniqueTmpFileName(template: string): Promise<string> {
    let tries = 0
    const maxTries = 10

    while (tries < maxTries) {
      const fileName =
        template + crypto.randomBytes(10).toString('base64url').slice(0, 10)
      const filePath = path.join(os.tmpdir(), fileName)

      try {
        await fsProm.lstat(filePath)
        // If no error, file exists, so try again
        tries++
      } catch (e) {
        if (e.code === 'ENOENT') {
          // File does not exist, return the path
          return filePath
        }
        throw e // For other errors, rethrow
      }
    }

    throw new Error(`Could not find a unique file name after ${maxTries} tries`)
  }
}
