import EventEmitter from 'node:events'
import type stream from 'node:stream'

import type {WithUploadLock} from './Locker.js'
import {Upload} from './Upload.js'

export class DataStore extends EventEmitter {
  extensions: string[] = []

  hasExtension(extension: string) {
    return this.extensions?.includes(extension)
  }

  /**
   * Called in POST requests. This method just creates a
   * file, implementing the creation extension.
   *
   * http://tus.io/protocols/resumable-upload.html#creation
   */
  async create(file: Upload) {
    return file
  }

  /**
   * Called in DELETE requests. This method just deletes the file from the store.
   * http://tus.io/protocols/resumable-upload.html#termination
   *
   * With `keepFinished`, the server has already checked that the upload is not finished. Stores
   * where another request could finish it in the meantime should throw `INVALID_TERMINATION`.
   */
  async remove(_id: string, _options?: {keepFinished?: boolean}) {}

  /**
   * Called in POST and PATCH requests to write data and return the new offset.
   * A POST with Upload-Length: 0 passes an empty stream at offset 0.
   * When the returned offset reaches the declared size, the stored upload
   * must be complete.
   */
  async write(_stream: stream.Readable, _id: string, _offset: number) {
    return 0
  }

  /**
   * Called in HEAD requests. This method should return the bytes
   * writen to the DataStore, for the client to know where to resume
   * the upload.
   *
   * GET, PATCH and DELETE requests call it too, and GET does so without a lock, so it should
   * only read. If all bytes are stored but the upload still has to be finished, set
   * `needsCompletion`: HEAD requests then call `write` with an empty stream at that offset.
   */
  async getUpload(id: string): Promise<Upload> {
    return new Upload({
      id,
      size: 0,
      offset: 0,
      storage: {type: 'datastore', path: ''},
    })
  }

  /**
   * Called in PATCH requests when upload length is known after being defered.
   */
  async declareUploadLength(_id: string, _upload_length: number) {}

  /**
   * Returns number of expired uploads that were deleted.
   *
   * A request can still be writing to an expired upload. Use `withLock` around each
   * deletion, and check inside its callback that the upload is still unfinished.
   * It is not passed when the server has no lock to offer.
   */
  async deleteExpired(_withLock?: WithUploadLock): Promise<number> {
    return 0
  }

  getExpiration(): number {
    return 0
  }
}
