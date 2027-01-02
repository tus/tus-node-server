import 'should'
import {strict as assert} from 'node:assert'
import path from 'node:path'
import {PassThrough, Readable} from 'node:stream'
import {ContainerClient} from '@azure/storage-blob'
import {AzureStore} from '@tus/azure-store'
import {ERRORS, Metadata, Upload} from '@tus/utils'
import * as shared from '../../../utils/dist/test/stores.js'

const fixturesPath = path.resolve('../', '../', 'test', 'fixtures')
const storePath = path.resolve('../', '../', 'test', 'output', 'azure-store')

describe('AzureStore', () => {
  before(function () {
    this.testFileSize = 960_244
    this.testFileName = 'test.mp4'
    this.storePath = storePath
    this.testFilePath = path.resolve(fixturesPath, this.testFileName)
  })

  beforeEach(function () {
    this.datastore = new AzureStore({
      account: process.env.AZURE_ACCOUNT_ID as string,
      accountKey: process.env.AZURE_ACCOUNT_KEY as string,
      containerName: process.env.AZURE_CONTAINER_NAME as string,
    })
  })

  shared.shouldHaveStoreMethods()
  shared.shouldCreateUploads()
  // shared.shouldRemoveUploads() // Not implemented yet
  // shared.shouldExpireUploads() // Not implemented yet
  shared.shouldWriteUploads()
  shared.shouldHandleOffset()
  shared.shouldDeclareUploadLength() // Creation-defer-length extension

  it('should accept a client', () => {
    const client = new ContainerClient(
      'https://testaccount.blob.core.windows.net/testcontainer'
    )
    const store = new AzureStore({client})

    assert.ok(store)
  })
})

describe('AzureStore persisted metadata', () => {
  it('decodes TUS metadata loaded from Azure', async () => {
    const metadata = {filename: '世界.pdf', is_confidential: null}
    const storedUpload = JSON.stringify({
      id: 'persisted-upload',
      offset: 7,
      size: 42,
      metadata: Metadata.stringify(metadata),
    })
    const client = {
      containerName: 'container',
      getAppendBlobClient: () => ({
        url: 'https://example.com/container/persisted-upload',
        getProperties: async () => ({metadata: {upload: storedUpload}}),
      }),
    } as unknown as ContainerClient
    const store = new AzureStore({client})
    const upload = await store.getUpload('persisted-upload')

    assert.deepStrictEqual(upload.metadata, metadata)
  })

  it('decodes persisted metadata containing Object.prototype key names', async () => {
    const storedUpload = JSON.stringify({
      id: 'hook-metadata-upload',
      offset: 0,
      size: 5,
      metadata: Metadata.stringify({constructor: 'builder'}),
    })
    const client = {
      containerName: 'container',
      getAppendBlobClient: () => ({
        url: 'https://example.com/container/hook-metadata-upload',
        getProperties: async () => ({contentLength: 0, metadata: {upload: storedUpload}}),
      }),
    } as unknown as ContainerClient
    const store = new AzureStore({client})
    const upload = await store.getUpload('hook-metadata-upload')

    assert.strictEqual(Object.hasOwn(upload.metadata ?? {}, 'constructor'), true)
    assert.strictEqual(upload.metadata?.constructor, 'builder')
  })

  for (const [name, result, error] of [
    ['a missing blob', {errorCode: 'BlobNotFound'}, ERRORS.FILE_NOT_FOUND],
    ['a missing container', {errorCode: 'ContainerNotFound'}, ERRORS.UNKNOWN_ERROR],
    ['another error', undefined, ERRORS.UNKNOWN_ERROR],
    ['a blob that tus did not create', {metadata: {}}, ERRORS.FILE_NOT_FOUND],
  ] as const) {
    it(`reports ${name}`, async () => {
      const client = {
        containerName: 'container',
        getAppendBlobClient: () => ({
          getProperties: async () => {
            if (result && 'metadata' in result) return result
            throw Object.assign(new Error(name), {details: result})
          },
        }),
      } as unknown as ContainerClient

      await assert.rejects(new AzureStore({client}).getUpload('id'), error)
    })
  }
})

describe('AzureStore failed writes', () => {
  // An append blob in memory. `fail` is called before or after the data is stored.
  type Fail = {
    before?: () => unknown
    after?: () => void
    metadata?: () => unknown
    saved?: () => void
    properties?: () => void
  }
  const createStore = async (fail: Fail = {}, deferred = false) => {
    const blob = {data: '', metadata: {}}
    // Every change of the data or the metadata changes the ETag.
    let version = 1
    const check = (matches: boolean) => {
      if (!matches) throw Object.assign(new Error('condition'), {statusCode: 412})
    }
    const client = {
      containerName: 'container',
      getAppendBlobClient: () => ({
        url: 'https://example.com/container/failed-write',
        createIfNotExists: async () => {},
        setMetadata: async (
          metadata: Record<string, string>,
          {conditions}: {conditions?: {ifMatch?: string}} = {}
        ) => {
          if (blob.data) await fail.metadata?.()
          check(!conditions?.ifMatch || conditions.ifMatch === `${version}`)
          blob.metadata = metadata
          version++
          fail.saved?.()
        },
        getProperties: async () => {
          fail.properties?.()
          return {
            metadata: blob.metadata,
            contentLength: blob.data.length,
            etag: `${version}`,
          }
        },
        downloadToBuffer: async (offset: number, count: number) =>
          Buffer.from(blob.data.slice(offset, offset + count)),
        appendBlock: async (
          body: Buffer,
          _length: number,
          {conditions}: {conditions: {appendPosition: number; ifMatch?: string}}
        ) => {
          await fail.before?.()
          check(conditions.appendPosition === blob.data.length)
          check(!conditions.ifMatch || conditions.ifMatch === `${version}`)
          blob.data += body
          version++
          fail.after?.()
          return {etag: `${version}`}
        },
      }),
    } as unknown as ContainerClient
    const store = new AzureStore({client})
    const size = deferred ? undefined : 10
    await store.create(new Upload({id: 'failed-write', offset: 0, size}))
    return {store, blob}
  }
  const fail = () => {
    throw new Error('not available')
  }

  it('rejects when the stream failed before it is read', async () => {
    const {store, blob} = await createStore()
    const stream = new PassThrough()
    stream.on('error', () => {})
    stream.write('01234')
    stream.destroy(new Error('too much data'))
    await new Promise((resolve) => stream.once('close', resolve))

    await assert.rejects(store.write(stream, 'failed-write', 0), {status_code: 500})
    assert.equal(blob.data, '')
  })

  it('rejects when Azure does not store the data', async () => {
    const {store} = await createStore({before: fail})
    const stream = Readable.from([Buffer.from('01234')])

    await assert.rejects(store.write(stream, 'failed-write', 0), /not available/)
    assert.equal((await store.getUpload('failed-write')).offset, 0)
  })

  it('continues when Azure stored the data but the response is lost', async () => {
    const {store, blob} = await createStore({after: fail})

    const first = Readable.from([Buffer.from('01234')])
    assert.equal(await store.write(first, 'failed-write', 0), 5)
    const second = Readable.from([Buffer.from('56789')])
    assert.equal(await store.write(second, 'failed-write', 5), 10)
    assert.equal(blob.data, '0123456789')
  })

  it('rejects when the blob has other data at this position', async () => {
    const {store, blob} = await createStore()
    blob.data = 'other'
    const stream = Readable.from([Buffer.from('01234')])

    await assert.rejects(store.write(stream, 'failed-write', 0), {status_code: 409})
    assert.equal(blob.data, 'other')
    assert.equal((await store.getUpload('failed-write')).offset, 5)
  })

  it('rejects when the blob has more data than expected', async () => {
    const {store, blob} = await createStore()
    blob.data = '0123456'
    const stream = Readable.from([Buffer.from('01234')])

    await assert.rejects(store.write(stream, 'failed-write', 0), {status_code: 409})
    assert.equal((await store.getUpload('failed-write')).offset, 7)
  })

  it('does not report a declared length that is not saved', async () => {
    const {store, blob} = await createStore({metadata: fail}, true)
    blob.data = '0123456789'

    await assert.rejects(store.declareUploadLength('failed-write', 10), /not available/)
    assert.equal((await store.getUpload('failed-write')).size, undefined)
  })

  for (const step of ['before', 'metadata'] as const) {
    it(`keeps a length that is declared during a write (${step})`, async () => {
      let isDeclared = false
      const declare = async () => {
        if (isDeclared) return
        isDeclared = true
        await store.declareUploadLength('failed-write', 10)
      }
      const {store} = await createStore({[step]: declare}, true)
      const write = store.write(Readable.from([Buffer.from('01234')]), 'failed-write', 0)

      if (step === 'before') await assert.rejects(write, {status_code: 409})
      else assert.equal(await write, 5)
      assert.equal((await store.getUpload('failed-write')).size, 10)
    })
  }

  it('does not declare a length if another write is faster', async () => {
    const steps: Fail = {}
    const {store, blob} = await createStore(steps, true)
    await store.write(Readable.from([Buffer.from('01234')]), 'failed-write', 0)
    let isWritten = false
    steps.metadata = async () => {
      if (isWritten) return
      isWritten = true
      await store.write(Readable.from([Buffer.from('56')]), 'failed-write', 5)
    }

    await assert.rejects(store.declareUploadLength('failed-write', 5), {status_code: 409})
    assert.equal(blob.data, '0123456')
    assert.equal((await store.getUpload('failed-write')).size, undefined)
  })

  it('accepts a declared length if only the response is lost', async () => {
    const steps: Fail = {}
    const {store, blob} = await createStore(steps, true)
    blob.data = '01234'
    steps.saved = fail

    await store.declareUploadLength('failed-write', 10)
    assert.equal((await store.getUpload('failed-write')).size, 10)
  })

  it('does not store more than a length that was just declared', async () => {
    const {store, blob} = await createStore({}, true)
    await store.write(Readable.from([Buffer.from('01234')]), 'failed-write', 0)
    await store.declareUploadLength('failed-write', 5)

    const write = store.write(Readable.from([Buffer.from('56')]), 'failed-write', 5)
    await assert.rejects(write, {status_code: 413})
    assert.equal(blob.data, '01234')
  })

  it('finishes with an empty write although Azure is not available', async () => {
    const steps: Fail = {}
    const {store, blob} = await createStore(steps, true)
    blob.data = '01234'
    await store.declareUploadLength('failed-write', 5)
    steps.properties = fail

    assert.equal(await store.write(Readable.from([]), 'failed-write', 5), 5)
  })

  it('has no metadata if the client sent none', async () => {
    const {store} = await createStore()
    assert.equal((await store.getUpload('failed-write')).metadata, undefined)
  })

  it('reports the offset after another server continued the upload', async () => {
    const {store} = await createStore()
    const other = new AzureStore({
      client: (store as unknown as {containerClient: ContainerClient}).containerClient,
    })
    await store.write(Readable.from([Buffer.from('01234')]), 'failed-write', 0)
    await other.write(Readable.from([Buffer.from('56')]), 'failed-write', 5)

    assert.equal((await store.getUpload('failed-write')).offset, 7)
  })

  it('finishes when only the metadata can not be saved', async () => {
    const {store, blob} = await createStore({metadata: fail})
    const stream = Readable.from([Buffer.from('0123456789')])

    assert.equal(await store.write(stream, 'failed-write', 0), 10)
    assert.equal(blob.data, '0123456789')
    assert.equal((await store.getUpload('failed-write')).offset, 10)
  })

  it('uses the length of the blob when the stored offset is outdated', async () => {
    const {store, blob} = await createStore()
    blob.data = '01234'
    // A new instance has nothing in its cache.
    const other = new AzureStore({
      client: (store as unknown as {containerClient: ContainerClient}).containerClient,
    })

    assert.equal((await other.getUpload('failed-write')).offset, 5)
  })
})
