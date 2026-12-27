import type stream from 'node:stream'
import {
  type AppendBlobClient,
  type BlobGetPropertiesResponse,
  BlobServiceClient,
  type ContainerClient,
  StorageSharedKeyCredential,
} from '@azure/storage-blob'
import {
  DataStore,
  ERRORS,
  type KvStore,
  MemoryKvStore,
  Metadata,
  TUS_RESUMABLE,
  Upload,
} from '@tus/utils'
import debug from 'debug'

type Options =
  | {
      cache?: KvStore<Upload>
      client: ContainerClient
      account?: never
      accountKey?: never
      containerName?: never
    }
  | {
      cache?: KvStore<Upload>
      client?: never
      account: string
      accountKey: string
      containerName: string
    }

type StoredUpload = Omit<Upload, 'metadata' | 'sizeIsDeferred'> & {
  metadata: string
}

const log = debug('tus-node-server:stores:azurestore')

/**
 * Store using the Azure Storage SDK
 * @author Bharath Battaje <bharathraob@gmail.com>
 */
export class AzureStore extends DataStore {
  private cache: KvStore<Upload>
  private containerClient: ContainerClient
  private containerName: string

  constructor(options: Options) {
    super()
    this.cache = options.cache ?? new MemoryKvStore<Upload>()
    this.extensions = ['creation', 'creation-defer-length']

    if (options.client) {
      this.containerClient = options.client
    } else {
      if (!options.account) {
        throw new Error('Azure store must have a account')
      }
      if (!options.accountKey) {
        throw new Error('Azure store must have a account key')
      }
      if (!options.containerName) {
        throw new Error('Azure store must have a container name')
      }

      const storageAccountBaseUrl = `https://${options.account}.blob.core.windows.net`
      const sharedKeyCredential = new StorageSharedKeyCredential(
        options.account,
        options.accountKey
      )
      const blobServiceClient = new BlobServiceClient(
        storageAccountBaseUrl,
        sharedKeyCredential
      )
      this.containerClient = blobServiceClient.getContainerClient(options.containerName)
    }

    this.containerName = this.containerClient.containerName
  }

  /**
   * Saves upload metadata to blob metada. Also upload metadata
   * gets saved in local cache as well to avoid calling azure server everytime.
   */
  private async saveMetadata(appendBlobClient: AppendBlobClient, upload: Upload) {
    log(`[${upload.id}] saving metadata`)

    await this.cache.set(appendBlobClient.url, upload)

    await appendBlobClient.setMetadata(
      {
        tus_version: TUS_RESUMABLE,
        upload: JSON.stringify({
          ...upload,
          // Base64 encode the metadata to avoid errors for non-ASCII characters
          metadata: Metadata.stringify(upload.metadata ?? {}),
        }),
      },
      {}
    )

    log(`[${upload.id}] metadata saved`)
  }

  /**
   * Retrieves upload metadata previously saved.
   * It tries to get from local cache, else get from the blob metadata.
   */
  private async getMetadata(appendBlobClient: AppendBlobClient): Promise<Upload> {
    const cached = await this.cache.get(appendBlobClient.url)

    if (cached) {
      log(`[${cached.id}] metadata returned from cache`)
      return cached
    }

    let propertyData: BlobGetPropertiesResponse
    try {
      propertyData = await appendBlobClient.getProperties()
    } catch (error) {
      log('Error while fetching the metadata.', error)
      throw ERRORS.UNKNOWN_ERROR
    }

    if (!propertyData.metadata) {
      throw ERRORS.FILE_NOT_FOUND
    }
    const storedUpload = JSON.parse(propertyData.metadata.upload) as StoredUpload
    // Metadata is base64 encoded to avoid errors for non-ASCII characters
    // so we need to decode it separately
    const upload = new Upload({
      ...storedUpload,
      // The stored offset is outdated if the metadata could not be saved after an append.
      offset: propertyData.contentLength ?? storedUpload.offset,
      metadata: storedUpload.metadata ? Metadata.parse(storedUpload.metadata) : {},
    })

    await this.cache.set(appendBlobClient.url, upload)

    log('metadata returned from blob get properties')

    return upload
  }

  /**
   * provides the readable stream for the previously uploaded file
   */
  public async read(file_id: string) {
    const appendBlobClient = this.containerClient.getAppendBlobClient(file_id)
    const downloadResponse = await appendBlobClient.download()

    return downloadResponse.readableStreamBody
  }

  /**
   * Creates a empty append blob on Azure storage and attaches the metadata to it.
   */
  public async create(upload: Upload) {
    log(`[${upload.id}] initializing azure storage file upload`)

    try {
      const appendBlobClient = this.containerClient.getAppendBlobClient(upload.id)
      await appendBlobClient.createIfNotExists()

      upload.storage = {
        type: 'AzureBlobStore',
        path: upload.id,
        bucket: this.containerName,
      }

      await this.saveMetadata(appendBlobClient, upload)

      return upload
    } catch {
      throw ERRORS.UNKNOWN_ERROR
    }
  }

  /**
   * Gets the current file upload status
   */
  public async getUpload(id: string): Promise<Upload> {
    const appendBlobClient = this.containerClient.getAppendBlobClient(id)
    const upload = await this.getMetadata(appendBlobClient)

    if (!upload) {
      throw ERRORS.FILE_NOT_FOUND
    }

    return new Upload({
      id: id,
      size: upload.size,
      metadata: upload.metadata,
      offset: upload.offset,
      storage: upload.storage,
      creation_date: upload.creation_date,
    })
  }

  /**
   * Uploads each blob to the azure blob storage. Please note that current official Azure stoarge node sdk has some limitation
   * when it comes to stream upload. So here we are concatenating all the chunks from a request into a block and then uploading
   * to azure storage using the appendBlock. This can be upgraded to streamUpload when node sdk start supporting it.
   */
  public async write(
    stream: stream.Readable,
    id: string,
    offset: number
  ): Promise<number> {
    log(`started writing the file offset [${offset}]`)

    const appendBlobClient = this.containerClient.getAppendBlobClient(id)
    const upload = await this.getMetadata(appendBlobClient)

    // The server compares the offsets, too, but the upload can have changed since then.
    if (offset !== upload.offset) {
      throw ERRORS.INVALID_OFFSET
    }

    const bufs: Buffer[] = []
    try {
      // This also throws if the stream failed before, while the metadata was loaded.
      for await (const chunk of stream) {
        bufs.push(chunk)
      }
    } catch (error) {
      log('Error while reading the request.', error)
      throw ERRORS.UNKNOWN_ERROR
    }

    const buf = Buffer.concat(bufs)
    const newOffset = offset + buf.length
    if (buf.length > 0) {
      try {
        // Without the condition, a retry could append the same data twice.
        await appendBlobClient.appendBlock(buf, buf.length, {
          conditions: {appendPosition: offset},
        })
      } catch (error) {
        log('Error while appending the data.', error)
        await this.clearCache(appendBlobClient)
        // The response can be lost although the data was stored. The blob is up to date then.
        if (await this.endsWith(appendBlobClient, buf, offset)) {
          return newOffset
        }
        // 412: the blob does not end at the offset.
        throw (error as {statusCode?: number}).statusCode === 412
          ? ERRORS.INVALID_OFFSET
          : error
      }
    }

    upload.offset = newOffset
    log(`saved offset is [${newOffset}]`)

    try {
      await this.saveMetadata(appendBlobClient, upload)
    } catch (error) {
      // The data is stored, and getMetadata uses the length of the blob as the offset.
      log('Error while saving the metadata.', error)
      await this.clearCache(appendBlobClient)
    }

    if (newOffset === upload.size) {
      await this.clearCache(appendBlobClient)
      log(`file upload completed successfully [${id}]`)
    }

    return newOffset
  }

  /** Whether the blob has exactly this data from the offset to its end. */
  private async endsWith(
    appendBlobClient: AppendBlobClient,
    data: Buffer,
    offset: number
  ) {
    try {
      const {contentLength} = await appendBlobClient.getProperties()
      if (contentLength !== offset + data.length) return false
      const stored = await appendBlobClient.downloadToBuffer(offset, data.length)
      return stored.equals(data)
    } catch (error) {
      log('Error while reading the stored data.', error)
      return false
    }
  }

  private async clearCache(appendBlobClient: AppendBlobClient) {
    try {
      await this.cache.delete(appendBlobClient.url)
    } catch (error) {
      log('Error while clearing the cache.', error)
    }
  }

  public async declareUploadLength(id: string, upload_length: number) {
    const appendBlobClient = this.containerClient.getAppendBlobClient(id)
    const upload = await this.getMetadata(appendBlobClient)

    if (!upload) {
      throw ERRORS.FILE_NOT_FOUND
    }

    upload.size = upload_length

    await this.saveMetadata(appendBlobClient, upload)
  }
}
