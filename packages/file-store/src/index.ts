// TODO: use /promises versions
import fs from 'node:fs'
import fsProm from 'node:fs/promises'
import path from 'node:path'
import stream from 'node:stream'
import streamP from 'node:stream/promises'
import type http from 'node:http'

import debug from 'debug'

import {type Configstore, FileConfigstore} from './configstores/index.js'
import {
  DataStore,
  Upload,
  ERRORS,
  isPathInsideDirectory,
  type WithUploadLock,
} from '@tus/utils'

export * from './configstores/index.js'

type Options = {
  directory: string
  configstore?: Configstore
  expirationPeriodInMilliseconds?: number
}

const MASK = '0777'
const IGNORED_MKDIR_ERROR = 'EEXIST'
const FILE_DOESNT_EXIST = 'ENOENT'
const log = debug('tus-node-server:stores:filestore')

export class FileStore extends DataStore {
  directory: string
  configstore: Configstore
  expirationPeriodInMilliseconds: number

  constructor({directory, configstore, expirationPeriodInMilliseconds}: Options) {
    super()
    this.directory = directory
    this.configstore = configstore ?? new FileConfigstore(directory)
    this.expirationPeriodInMilliseconds = expirationPeriodInMilliseconds ?? 0
    this.extensions = [
      'creation',
      'creation-with-upload',
      'creation-defer-length',
      'termination',
      'expiration',
    ]
    // TODO: this async call can not happen in the constructor
    this.checkOrCreateDirectory()
  }

  /**
   *  Ensure the directory exists.
   */
  private checkOrCreateDirectory() {
    fs.mkdir(this.directory, {mode: MASK, recursive: true}, (error) => {
      if (error && error.code !== IGNORED_MKDIR_ERROR) {
        throw error
      }
    })
  }

  private resolve(fileId: string): string {
    const filePath = path.join(this.directory, fileId)
    if (!isPathInsideDirectory(this.directory, filePath)) {
      throw ERRORS.FILE_NOT_FOUND
    }
    return filePath
  }

  /**
   * Create an empty file.
   */
  async create(file: Upload): Promise<Upload> {
    const filePath = this.resolve(file.id)

    await fsProm.mkdir(path.dirname(filePath), {recursive: true})
    await fsProm.writeFile(filePath, '')
    await this.configstore.set(file.id, file)

    file.storage = {type: 'file', path: filePath}

    return file
  }

  read(file_id: string) {
    return fs.createReadStream(this.resolve(file_id))
  }

  async remove(file_id: string): Promise<void> {
    // `FileConfigstore` keeps the metadata of `<id>` in `<id>.json` next to the upload, so
    // only remove such a path when it is an upload itself. This matches anywhere and
    // ignores case because some file systems resolve `<id>.JSON` or `<id>.json.` to it too.
    if (/\.json/i.test(file_id) && !(await this.configstore.get(file_id))) {
      throw ERRORS.FILE_NOT_FOUND
    }

    try {
      await fsProm.unlink(this.resolve(file_id))
    } catch (error) {
      log('[FileStore] delete: Error', error)
      throw ERRORS.FILE_NOT_FOUND
    }

    await this.configstore.delete(file_id)
  }

  async write(
    readable: http.IncomingMessage | stream.Readable,
    file_id: string,
    offset: number
  ): Promise<number> {
    const file_path = this.resolve(file_id)
    const writeable = fs.createWriteStream(file_path, {
      flags: 'r+',
      start: offset,
    })

    let bytes_received = 0
    const transform = new stream.Transform({
      transform(chunk, _, callback) {
        bytes_received += chunk.length
        callback(null, chunk)
      },
    })

    try {
      await streamP.pipeline(readable, transform, writeable)
    } catch (error) {
      log('[FileStore] write: Error', error)
      throw ERRORS.FILE_WRITE_ERROR
    }

    log(`[FileStore] write: ${bytes_received} bytes written to ${file_path}`)
    offset += bytes_received
    log(`[FileStore] write: File is now ${offset} bytes`)

    return offset
  }

  async getUpload(id: string): Promise<Upload> {
    const file = await this.configstore.get(id)

    if (!file) {
      throw ERRORS.FILE_NOT_FOUND
    }

    const filePath = this.resolve(id)
    let stats: fs.Stats
    try {
      stats = await fsProm.stat(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === FILE_DOESNT_EXIST) {
        log(
          `[FileStore] getUpload: No file found at ${filePath} but db record exists`,
          file
        )
        throw ERRORS.FILE_NO_LONGER_EXISTS
      }
      throw error
    }

    if (stats.isDirectory()) {
      log(`[FileStore] getUpload: ${filePath} is a directory`)
      throw ERRORS.FILE_NOT_FOUND
    }

    return new Upload({
      id,
      size: file.size,
      offset: stats.size,
      metadata: file.metadata,
      creation_date: file.creation_date,
      storage: {type: 'file', path: filePath},
    })
  }

  async declareUploadLength(id: string, upload_length: number) {
    const file = await this.configstore.get(id)

    if (!file) {
      throw ERRORS.FILE_NOT_FOUND
    }

    file.size = upload_length

    await this.configstore.set(id, file)
  }

  async deleteExpired(
    withLock: WithUploadLock = (_id, callback) => callback()
  ): Promise<number> {
    if (!this.configstore.list) {
      throw ERRORS.UNSUPPORTED_EXPIRATION_EXTENSION
    }
    const expiration = this.getExpiration()
    if (expiration <= 0) {
      return 0
    }

    const now = Date.now()
    const isExpired = async (file_id: string) => {
      const info = await this.getUpload(file_id)
      return (
        info.size !== info.offset &&
        info.creation_date !== undefined &&
        now > Date.parse(info.creation_date) + expiration
      )
    }
    const isMissing = (error: unknown) =>
      error === ERRORS.FILE_NOT_FOUND || error === ERRORS.FILE_NO_LONGER_EXISTS
    const toDelete: Promise<void>[] = []
    let deleted = 0
    const uploadKeys = await this.configstore.list()
    for (const file_id of uploadKeys) {
      try {
        if (await isExpired(file_id)) {
          const deletion = withLock(file_id, async () => {
            // A request may have finished or removed the upload before we got the lock.
            const expired = await isExpired(file_id).catch((error) => {
              if (isMissing(error)) return false
              throw error
            })
            if (!expired) return

            await this.remove(file_id).then(
              () => {
                deleted++
              },
              async (error) => {
                if (error !== ERRORS.FILE_NOT_FOUND) throw error

                try {
                  await fsProm.lstat(this.resolve(file_id))
                } catch (statError) {
                  if ((statError as NodeJS.ErrnoException).code === FILE_DOESNT_EXIST) {
                    return
                  }
                  throw statError
                }
                throw error
              }
            )
          })
          // Promise.all below reports the error. Until then it must not count as unhandled.
          deletion.catch(() => {})
          toDelete.push(deletion)
        }
      } catch (error) {
        if (!isMissing(error)) {
          throw error
        }
      }
    }

    await Promise.all(toDelete)
    return deleted
  }

  getExpiration(): number {
    return this.expirationPeriodInMilliseconds
  }
}
