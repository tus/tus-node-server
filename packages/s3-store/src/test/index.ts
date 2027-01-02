import path from 'node:path'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import fs from 'node:fs'
import {createServer, type Server} from 'node:http'
import type {AddressInfo} from 'node:net'
import os, {tmpdir} from 'node:os'
import {PassThrough, Readable} from 'node:stream'
import {buffer} from 'node:stream/consumers'
import stream from 'node:stream/promises'
import {setTimeout as sleep} from 'node:timers/promises'
import {gzipSync} from 'node:zlib'

import {
  type AbortMultipartUploadCommandInput,
  type DeleteObjectCommandInput,
  type HeadObjectCommandInput,
  NoSuchKey,
  NoSuchUpload,
  NotFound,
  type S3,
} from '@aws-sdk/client-s3'
import sinon from 'sinon'

import {S3Store, type MetadataValue} from '@tus/s3-store'
import {Server as TusServer} from '@tus/server'
import * as shared from '../../../utils/dist/test/stores.js'
import {ERRORS, FileKvStore, StreamLimiter, Upload} from '@tus/utils'

const fixturesPath = path.resolve('../', '../', 'test', 'fixtures')
const storePath = path.resolve('../', '../', 'test', 'output', 's3-store')

const s3ClientConfig = {
  bucket: process.env.AWS_BUCKET as string,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID as string,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY as string,
  },
  region: process.env.AWS_REGION,
  endpoint: process.env.AWS_ENDPOINT,
}

describe('S3DataStore', () => {
  before(function () {
    this.testFileSize = 960_244
    this.testFileName = 'test.mp4'
    this.storePath = storePath
    this.testFilePath = path.resolve(fixturesPath, this.testFileName)
  })
  beforeEach(function () {
    this.datastore = new S3Store({
      partSize: 8 * 1024 * 1024, // Each uploaded part will have ~8MiB,
      s3ClientConfig,
    })
  })

  it('calculated part size for deferred lenght should be finite', async function () {
    const store = this.datastore

    assert.strictEqual(Number.isFinite(store.calcOptimalPartSize(undefined)), true)
  })

  it('should store in between chunks under the minimum part size and prepend it to the next call', async function () {
    const store = this.datastore
    const size = 1024
    const incompleteSize = 1024
    const getIncompletePart = sinon.spy(store, 'getIncompletePart')
    const deleteIncompletePart = sinon.spy(store, 'deleteIncompletePart')
    const uploadIncompletePart = sinon.spy(store, 'uploadIncompletePart')
    const uploadPart = sinon.spy(store, 'uploadPart')
    const upload = new Upload({
      id: shared.testId('incomplete-part-test'),
      size: size + incompleteSize,
      offset: 0,
    })

    await store.create(upload)
    const n1 = await store.write(
      Readable.from(Buffer.alloc(incompleteSize)),
      upload.id,
      upload.offset
    )
    assert.equal(n1, incompleteSize)
    const n2 = await store.write(Readable.from(Buffer.alloc(size)), upload.id, n1)
    assert.equal(n2, incompleteSize + size)
    const {offset} = await store.getUpload(upload.id)
    assert.equal(getIncompletePart.calledTwice, true)
    assert.equal(deleteIncompletePart.calledOnce, true)
    assert.equal(uploadIncompletePart.calledOnce, true)
    assert.equal(uploadPart.calledOnce, true)
    assert.equal(offset, size + incompleteSize)
  })

  it('store shuld return proper offset when incomplete part exists', async function () {
    const store = this.datastore
    const size = 4096
    const incompleteSize = 1024
    const upload = new Upload({
      id: shared.testId('incomplete-part-test'),
      size: size + incompleteSize,
      offset: 0,
    })

    await store.create(upload)

    {
      const {offset} = await store.getUpload(upload.id)
      assert.equal(offset, 0)
    }

    {
      const offset = await store.write(
        Readable.from(Buffer.alloc(incompleteSize)),
        upload.id,
        upload.offset
      )
      assert.equal(offset, incompleteSize)
    }

    {
      const {offset} = await store.getUpload(upload.id)
      assert.equal(offset, incompleteSize)
    }
  })

  it('upload as multipart upload when incomplete part grows beyond minimal part size', async function () {
    const store = this.datastore
    const size = 10 * 1024 * 1024 // 10MiB
    const incompleteSize = 2 * 1024 * 1024 // 2MiB
    const getIncompletePart = sinon.spy(store, 'getIncompletePart')
    const uploadIncompletePart = sinon.spy(store, 'uploadIncompletePart')
    const uploadPart = sinon.spy(store, 'uploadPart')
    const upload = new Upload({
      id: shared.testId('incomplete-part-test'),
      size: size + incompleteSize,
      offset: 0,
    })

    let offset = upload.offset

    await store.create(upload)
    offset = await store.write(
      Readable.from(Buffer.alloc(incompleteSize)),
      upload.id,
      offset
    )
    offset = await store.write(
      Readable.from(Buffer.alloc(incompleteSize)),
      upload.id,
      offset
    )

    assert.equal(getIncompletePart.called, true)
    assert.equal(uploadIncompletePart.called, true)
    assert.equal(uploadPart.called, false)

    await store.write(Readable.from(Buffer.alloc(incompleteSize)), upload.id, offset)

    assert.equal(uploadPart.called, true)
  })

  it('should process chunk size of exactly the min size', async function () {
    this.datastore.minPartSize = 1024 * 1024 * 5
    const store = this.datastore
    const size = 1024 * 1024 * 5
    const getIncompletePart = sinon.spy(store, 'getIncompletePart')
    const deleteIncompletePart = sinon.spy(store, 'deleteIncompletePart')
    const uploadIncompletePart = sinon.spy(store, 'uploadIncompletePart')
    const uploadPart = sinon.spy(store, 'uploadPart')
    const upload = new Upload({
      id: shared.testId('min-part-size-test'),
      size: size + size,
      offset: 0,
    })

    await store.create(upload)
    const n1 = await store.write(
      Readable.from(Buffer.alloc(size)),
      upload.id,
      upload.offset
    )
    assert.equal(n1, size)
    const n2 = await store.write(Readable.from(Buffer.alloc(size)), upload.id, n1)
    assert.equal(n2, n1 + size)
    const {offset} = await store.getUpload(upload.id)
    assert.equal(getIncompletePart.called, true)
    assert.equal(deleteIncompletePart.called, false)
    assert.equal(uploadIncompletePart.called, false)
    assert.equal(uploadPart.calledTwice, true)
    assert.equal(offset, size + size)
  })

  it('should not read incomplete part on HEAD request', async function () {
    const store = this.datastore
    const size = 4096
    const incompleteSize = 1024

    const upload = new Upload({
      id: shared.testId('get-incomplete-part-size-test'),
      size: size + incompleteSize,
      offset: 0,
    })

    await store.create(upload)
    upload.offset = await store.write(
      Readable.from(Buffer.alloc(incompleteSize)),
      upload.id,
      upload.offset
    )

    const getIncompletePart = sinon.spy(store, 'getIncompletePart')
    const getIncompletePartSize = sinon.spy(store, 'getIncompletePartSize')

    const {offset} = await store.getUpload(upload.id)

    assert.equal(getIncompletePart.called, false)
    assert.equal(getIncompletePartSize.called, true)
    assert.equal(offset, incompleteSize)
  })

  it('should use strictly sequential part numbers when uploading multiple chunks', async () => {
    const store = new S3Store({
      partSize: 5 * 1024 * 1024,
      maxConcurrentPartUploads: 1,
      s3ClientConfig,
    })

    // @ts-expect-error private method
    const uploadPartSpy = sinon.spy(store, 'uploadPart')

    const size = 15 * 1024 * 1024
    const upload = new Upload({
      id: shared.testId('increment-bug'),
      size: size,
      offset: 0,
    })

    await store.create(upload)

    // Write all 15 MB in a single call (S3Store will internally chunk to ~3 parts):
    const offset = await store.write(Readable.from(Buffer.alloc(size)), upload.id, 0)

    assert.equal(offset, size)

    const finalUpload = await store.getUpload(upload.id)
    assert.equal(finalUpload.offset, size, 'getUpload offset should match total size')

    const partNumbers = uploadPartSpy.getCalls().map((call) => call.args[2])

    for (let i = 0; i < partNumbers.length; i++) {
      if (i === 0) {
        assert.equal(partNumbers[i], 1, 'First part number must be 1')
      } else {
        const prev = partNumbers[i - 1]
        const curr = partNumbers[i]
        assert.equal(
          curr,
          prev + 1,
          `Part numbers should increment by 1. Found jump from ${prev} to ${curr}`
        )
      }
    }
  })

  it('should successfully upload a zero byte file', async function () {
    const store = this.datastore as S3Store
    const size = 0
    const upload = new Upload({
      id: shared.testId('zero-byte-file'),
      size,
      offset: 0,
    })

    await store.create(upload)

    const offset = await stream.pipeline(
      Readable.from(Buffer.alloc(size)),
      new StreamLimiter(999),
      async (stream) => {
        return store.write(stream as StreamLimiter, upload.id, upload.offset)
      }
    )
    assert.equal(offset, size, 'Write should return 0 offset')

    // Check .info file via getUpload
    const finalUpload = await store.getUpload(upload.id)
    assert.equal(finalUpload.offset, size, '.info file should show 0 offset')

    // @ts-expect-error private
    const s3Client = store.client
    try {
      const headResult = await s3Client.getObject({
        Bucket: s3ClientConfig.bucket,
        Key: upload.id,
      })

      assert.equal(headResult.ContentLength, size, 'File should exist in S3 with 0 bytes')
    } catch (error) {
      assert.fail(`Zero byte file was not uploaded to S3: ${error.message}`)
    }
  })

  for (const size of [0, 10]) {
    it(`should finalize a ${size}-byte deferred upload with FileKvStore`, async () => {
      const directory = await fs.promises.mkdtemp(
        path.join(tmpdir(), 'tus-declared-length-')
      )
      const store = new S3Store({
        cache: new FileKvStore<MetadataValue>(directory),
        s3ClientConfig,
      })
      const upload = new Upload({
        id: shared.testId('declared-length-file-cache'),
        offset: 0,
      })

      try {
        await store.create(upload)
        assert.equal((await store.getUpload(upload.id)).size, undefined)

        await store.declareUploadLength(upload.id, size)
        const data = Buffer.alloc(size, 0x61)
        assert.equal(await store.write(Readable.from([data]), upload.id, 0), size)
        assert.deepEqual(await buffer(await store.read(upload.id)), data)
      } finally {
        await fs.promises.rm(directory, {recursive: true, force: true})
      }
    })
  }

  it('should keep the length deferred when declaring it could not be saved', async function () {
    const store = this.datastore as S3Store
    const id = shared.testId('declare-length-failure')
    const data = randomBytes(10)
    const error = new Error('SlowDown')
    await store.create(new Upload({id, offset: 0}))
    assert.equal((await store.getUpload(id)).size, undefined) // caches the metadata

    // @ts-expect-error protected property
    const putObject = sinon.stub(store.client, 'putObject').rejects(error)
    await assert.rejects(store.declareUploadLength(id, 10), (thrown) => thrown === error)
    putObject.restore()

    // The server only declares the length again if the upload has none.
    assert.equal((await store.getUpload(id)).size, undefined)
    await store.declareUploadLength(id, 10)
    assert.equal(await store.write(Readable.from([data]), id, 0), 10)

    const upload = await store.getUpload(id)
    assert.equal(upload.size, 10)
    assert.equal(upload.offset, 10)
    assert.deepEqual(await buffer(await store.read(id)), data)
  })

  for (const creationWithUpload of [false, true]) {
    const scenario = creationWithUpload ? 'creation-with-upload' : 'ordinary POST'

    it(`should persist an empty S3 object before onUploadFinish for ${scenario}`, async function () {
      const store: S3Store = this.datastore
      const id = shared.testId('zero-byte-post')
      const onUploadFinish = sinon.spy(async (_req: Request, upload: Upload) => {
        const contents = await buffer(await store.read(upload.id))
        assert.deepEqual(contents, Buffer.alloc(0))
        assert.equal(upload.offset, 0)
        assert.equal(upload.size, 0)
        return {}
      })
      const server = new TusServer({
        path: '/files',
        datastore: store,
        namingFunction: () => id,
        onUploadFinish,
      })
      const headers = new Headers({
        'tus-resumable': '1.0.0',
        'upload-length': '0',
        host: 'localhost',
      })
      if (creationWithUpload) {
        headers.set('content-type', 'application/offset+octet-stream')
      }

      const response = await server.handleWeb(
        new Request('http://localhost/files', {
          method: 'POST',
          headers,
          body: creationWithUpload ? new Uint8Array(0) : undefined,
        })
      )

      assert.equal(response.status, 201, await response.text())
      assert.equal(onUploadFinish.calledOnce, true)
    })
  }

  for (const size of [0, 10]) {
    describe(`a PATCH without data after a finished upload of ${size} bytes`, () => {
      async function finishUpload() {
        const store = new S3Store({s3ClientConfig})
        const id = shared.testId('empty-patch')
        const data = Buffer.alloc(size, 'a')
        await store.create(new Upload({id, size, offset: 0}))
        await store.write(Readable.from([data]), id, 0)

        const onUploadFinish = sinon.spy(async () => {})
        const server = new TusServer({path: '/files', datastore: store, onUploadFinish})
        const patch = () =>
          server.handleWeb(
            new Request(`http://localhost/files/${id}`, {
              method: 'PATCH',
              headers: {
                'Tus-Resumable': '1.0.0',
                'Upload-Offset': String(size),
                'Content-Type': 'application/offset+octet-stream',
              },
            })
          )
        return {store, id, data, onUploadFinish, patch}
      }

      it('should succeed and keep the object', async () => {
        const {store, id, data, patch} = await finishUpload()

        const response = await patch()

        assert.equal(response.status, 204, await response.text())
        assert.equal(response.headers.get('Upload-Offset'), String(size))
        assert.deepEqual(await buffer(await store.read(id)), data)
      })

      it('should not succeed if the object is missing', async () => {
        const {store, id, onUploadFinish, patch} = await finishUpload()
        // @ts-expect-error protected property
        await store.client.deleteObject({Bucket: s3ClientConfig.bucket, Key: id})

        assert.equal((await patch()).status, 500)
        assert.equal(onUploadFinish.called, false)
      })

      it('should not accept more data', async () => {
        const {store, id, data} = await finishUpload()

        await assert.rejects(
          store.write(Readable.from([Buffer.from('more')]), id, size),
          ERRORS.ERR_SIZE_EXCEEDED
        )
        assert.deepEqual(await buffer(await store.read(id)), data)
      })
    })
  }

  describe('an upload that has all its bytes when completing it fails', () => {
    async function start(
      size: number | undefined,
      store = new S3Store({s3ClientConfig})
    ) {
      const id = shared.testId('failed-completion')
      const onUploadFinish = sinon.spy(async () => {})
      const server = new TusServer({path: '/files', datastore: store, onUploadFinish})
      const send = (method: string, headers = {}, body?: string) =>
        server.handleWeb(
          new Request(`http://localhost/files/${id}`, {
            method,
            headers: {'Tus-Resumable': '1.0.0', ...headers},
            body,
          })
        )
      const patch = (body: string, offset = 0, headers = {}) =>
        send(
          'PATCH',
          {
            'Upload-Offset': String(offset),
            'Content-Type': 'application/offset+octet-stream',
            ...headers,
          },
          body
        )
      await store.create(new Upload({id, size, offset: 0}))
      // @ts-expect-error protected property
      const client: S3 = store.client
      return {store, client, id, onUploadFinish, send, patch}
    }

    // Stores all bytes, but not the object.
    async function failCompletion(data: string, store?: S3Store) {
      const upload = await start(data.length, store)
      const complete = sinon.stub(upload.client, 'completeMultipartUpload')
      complete.rejects(new Error('InternalError'))
      assert.equal((await upload.patch(data)).status, 500)
      return {...upload, complete}
    }

    async function assertFinishedByHead(
      {send, store, id}: Awaited<ReturnType<typeof start>>,
      data: string
    ) {
      const response = await send('HEAD')
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('Upload-Offset'), String(data.length))
      assert.equal((await buffer(await store.read(id))).toString(), data)
    }

    afterEach(() => {
      sinon.restore()
    })

    for (const data of ['', '0123456789']) {
      it(`should complete ${data.length} bytes before HEAD reports them all`, async () => {
        const upload = await failCompletion(data)

        // Clients take an offset that equals the length for success.
        assert.equal((await upload.send('HEAD')).status, 500)

        upload.complete.restore()
        assert.equal(upload.onUploadFinish.callCount, 0)
        // Only the request that completes it runs the hook.
        await Promise.all([1, 2, 3].map(() => assertFinishedByHead(upload, data)))
        assert.equal(upload.onUploadFinish.callCount, 1)

        // Nothing is left to do, so this only costs what reading the upload does. The first
        // read fills the cache.
        await upload.store.getUpload(upload.id)
        const sent = sinon.spy(upload.client, 'send')
        await upload.store.getUpload(upload.id)
        const reading = sent.callCount
        sent.resetHistory()
        assert.equal((await upload.send('HEAD')).status, 200)
        assert.equal(sent.callCount, reading)
      })
    }

    it('should not complete it for GET or a PATCH with a wrong offset', async () => {
      const upload = await failCompletion('0123456789')
      upload.complete.resetHistory()
      const uploadPart = sinon.spy(upload.client, 'uploadPart')
      const putObject = sinon.spy(upload.client, 'putObject')

      assert.notEqual((await upload.send('GET')).status, 200)
      assert.equal((await upload.patch('0123456789')).status, 409)

      for (const call of [upload.complete, uploadPart, putObject]) {
        assert.equal(call.callCount, 0)
      }
      upload.complete.restore()
      await assertFinishedByHead(upload, '0123456789')
    })

    it('should not complete it after it expired', async () => {
      const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 60_000})
      const {send, patch, complete} = await failCompletion('0123456789', store)
      complete.resetHistory()
      sinon.stub(store, 'getExpiration').returns(1)

      assert.equal((await send('HEAD')).status, 410)
      assert.equal((await patch('', 10)).status, 410)
      assert.equal(complete.callCount, 0)
    })

    it('should complete it if the subclass reads the upload in write', async () => {
      class ReadingStore extends S3Store {
        async write(...args: Parameters<S3Store['write']>) {
          await this.getUpload(args[1])
          return super.write(...args)
        }
      }
      const upload = await failCompletion('', new ReadingStore({s3ClientConfig}))
      upload.complete.restore()
      await assertFinishedByHead(upload, '')
    })

    it('should complete it from an incomplete part while GET requests read it', async () => {
      const upload = await start(undefined)
      const {client, patch, send} = upload
      assert.equal((await patch('0123456789')).status, 204)
      const uploadPart = client.uploadPart.bind(client)
      const stub = sinon.stub(client, 'uploadPart').rejects(new Error('InternalError'))
      assert.equal((await patch('', 10, {'Upload-Length': '10'})).status, 500)
      assert.equal((await send('HEAD')).status, 500)

      // GET reads the upload before and after the last bytes become a part. It has no lock
      // for that, but then waits for the one that HEAD holds.
      const getUpload = sinon.spy(upload.store, 'getUpload')
      const responses: Promise<Response>[] = []
      const get = async () => {
        const calls = getUpload.callCount
        responses.push(send('GET'))
        while (getUpload.callCount === calls) await sleep(1)
        await getUpload.lastCall.returnValue
      }
      stub.callsFake((async (input: never) => {
        await get()
        const part = await uploadPart(input)
        await get()
        return part
      }) as never)
      stub.resetHistory()
      await assertFinishedByHead(upload, '0123456789')
      assert.equal(stub.callCount, 1)
      for (const response of await Promise.all(responses)) {
        assert.equal(await response.text(), '0123456789')
      }
    })

    for (const object of ['the', 'another', 'no']) {
      it(`should ${object === 'the' ? 'succeed' : 'fail'} if S3 has no multipart upload and ${object} object`, async () => {
        const {client, id, onUploadFinish, patch} = await start(10)
        const complete = client.completeMultipartUpload.bind(client)
        // The first answer is lost, and the SDK gets this one when it tries again.
        sinon.stub(client, 'completeMultipartUpload').callsFake((async (input: never) => {
          if (object === 'the') await complete(input)
          if (object === 'another') {
            // A request that lost its lock can complete the upload with its own data.
            const Bucket = s3ClientConfig.bucket
            await client.putObject({Bucket, Key: id, Body: 'abcdefghij'})
          }
          throw new NoSuchUpload({message: 'gone', $metadata: {}})
        }) as never)

        assert.equal((await patch('0123456789')).status, object === 'the' ? 204 : 500)
        assert.equal(onUploadFinish.callCount, object === 'the' ? 1 : 0)
      })
    }
  })

  it('should mark an upload as completed with an empty write if that failed before', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 60_000})
    const id = shared.testId('complete-later')
    await store.create(new Upload({id, size: 1, offset: 0}))
    // @ts-expect-error protected method
    const complete = sinon.stub(store, 'completeMetadata').rejects(new Error('failed'))
    await assert.rejects(store.write(Readable.from([Buffer.from('a')]), id, 0))
    complete.restore()

    await store.write(Readable.from([]), id, 1)

    // @ts-expect-error protected property
    const {TagSet} = await store.client.getObjectTagging({
      Bucket: s3ClientConfig.bucket,
      Key: `${id}.info`,
    })
    assert.deepEqual(TagSet, [{Key: 'Tus-Completed', Value: 'true'}])
  })

  it('should repair the completion tag on HEAD after completeMetadata failed', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 60_000})
    const id = shared.testId('head-repair-tag')
    const onUploadFinish = sinon.spy(async () => {})
    const server = new TusServer({path: '/files', datastore: store, onUploadFinish})
    const head = () =>
      server.handleWeb(
        new Request(`http://localhost/files/${id}`, {
          method: 'HEAD',
          headers: {'Tus-Resumable': '1.0.0'},
        })
      )
    await store.create(new Upload({id, size: 5, offset: 0}))
    // @ts-expect-error protected property
    const client: S3 = store.client

    // First fail multipart completion on PATCH so HEAD performs recovery, then fail completeMetadata.
    const completeMultipart = sinon
      .stub(client, 'completeMultipartUpload')
      .rejects(new Error('transient'))
    await assert.rejects(store.write(Readable.from([Buffer.from('hello')]), id, 0))
    completeMultipart.restore()

    // @ts-expect-error protected method
    const completeMetadata = sinon.stub(store, 'completeMetadata').rejects(new Error('x'))
    assert.equal((await head()).status, 500)
    assert.equal(onUploadFinish.callCount, 0)
    completeMetadata.restore()

    // Next HEAD should repair the Tus-Completed tag and run onUploadFinish once.
    const completeSpy = sinon.spy(
      store as unknown as {completeMetadata: (upload: Upload) => Promise<void>},
      'completeMetadata'
    )
    const repaired = await head()
    assert.equal(repaired.status, 200)
    assert.equal(repaired.headers.get('Upload-Offset'), '5')
    assert.equal(completeSpy.callCount, 1)
    assert.equal(onUploadFinish.callCount, 1)

    const {TagSet} = await client.getObjectTagging({
      Bucket: s3ClientConfig.bucket,
      Key: `${id}.info`,
    })
    assert.deepEqual(TagSet, [{Key: 'Tus-Completed', Value: 'true'}])

    // A further HEAD is read-only and does not re-write metadata or re-run the hook.
    const followUp = await head()
    assert.equal(followUp.status, 200)
    assert.equal(completeSpy.callCount, 1)
    assert.equal(onUploadFinish.callCount, 1)
  })

  it('should not finish an upload again that another server finished', async () => {
    const options = {s3ClientConfig, expirationPeriodInMilliseconds: 60_000}
    const [store, other] = [new S3Store(options), new S3Store(options)]
    const id = shared.testId('finished-elsewhere')
    await store.create(new Upload({id, size: 5, offset: 0}))
    // Now this server has the state of the upload in its cache.
    assert.equal((await store.getUpload(id)).offset, 0)
    await other.write(Readable.from([Buffer.from('hello')]), id, 0)

    const upload = await store.getUpload(id)
    assert.equal(upload.offset, 5)
    assert.equal(upload.needsCompletion, false)
  })

  it('should use the new state if another server replaced or changed the upload', async () => {
    const options = {s3ClientConfig, expirationPeriodInMilliseconds: 60_000}
    const [store, other] = [new S3Store(options), new S3Store(options)]
    const id = shared.testId('changed-elsewhere')
    await store.create(new Upload({id, offset: 0}))
    await store.getUpload(id)

    // The other server learns the length, but fails after S3 assembled the file.
    await other.declareUploadLength(id, 5)
    // @ts-expect-error protected method
    const completeMetadata = sinon.stub(other, 'completeMetadata').rejects(new Error('x'))
    await assert.rejects(other.write(Readable.from([Buffer.from('hello')]), id, 0))
    completeMetadata.restore()
    const pending = await store.getUpload(id)
    assert.deepEqual([pending.size, pending.offset], [5, 5])
    assert.equal(pending.needsCompletion, true)

    // Then it finishes the upload, and aborts a new one with the same ID.
    await other.write(Readable.from([]), id, 5)
    await sleep(5)
    await other.create(new Upload({id, size: 5, offset: 0}))
    assert.equal((await store.getUpload(id)).offset, 0)
    // @ts-expect-error protected method
    const {'upload-id': UploadId} = await other.getMetadata(id)
    // @ts-expect-error protected property
    await other.client.abortMultipartUpload({
      Bucket: s3ClientConfig.bucket,
      Key: id,
      UploadId,
    })
    assert.equal((await store.getUpload(id)).needsCompletion, false)
  })

  it('should not find an upload that another server removed', async () => {
    const options = {s3ClientConfig, expirationPeriodInMilliseconds: 60_000}
    const [store, other] = [new S3Store(options), new S3Store(options)]
    const id = shared.testId('removed-elsewhere')
    await store.create(new Upload({id, size: 5, offset: 0}))
    await store.getUpload(id)
    await other.remove(id)
    await assert.rejects(store.getUpload(id), ERRORS.FILE_NOT_FOUND)
  })

  it('should still report a finished upload after its deadline if completeMetadata failed', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 60_000})
    const id = shared.testId('head-after-deadline')
    await store.create(new Upload({id, size: 5, offset: 0}))
    // @ts-expect-error protected method
    sinon.stub(store, 'completeMetadata').rejects(new Error('x'))
    await assert.rejects(store.write(Readable.from([Buffer.from('hello')]), id, 0))
    assert.equal((await store.getUpload(id)).needsCompletion, true)

    // @ts-expect-error protected property
    store.expirationPeriodInMilliseconds = 1
    // @ts-expect-error protected property
    sinon.stub(store.client, 'headObject').rejects(new Error('timeout'))
    const response = await new TusServer({path: '/files', datastore: store}).handleWeb(
      new Request(`http://localhost/files/${id}`, {
        method: 'HEAD',
        headers: {'Tus-Resumable': '1.0.0'},
      })
    )
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Upload-Offset'), '5')
  })

  for (const size of [5, undefined]) {
    it(`should not mark an aborted upload of size ${size} as needing completion on HEAD`, async () => {
      const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 60_000})
      const id = shared.testId(`aborted-no-repair-${size}`)
      await store.create(new Upload({id, size, offset: 0}))
      // @ts-expect-error protected method
      const {'upload-id': UploadId} = await store.getMetadata(id)
      // @ts-expect-error protected property
      await store.client.abortMultipartUpload({
        Bucket: s3ClientConfig.bucket,
        Key: id,
        UploadId,
      })

      const upload = await store.getUpload(id)
      assert.equal(upload.needsCompletion, false)
    })
  }

  it('should not mark an aborted upload as needing completion if an older file has its name', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 60_000})
    const id = shared.testId('aborted-replacement')
    const {bucket: Bucket} = s3ClientConfig
    // @ts-expect-error protected property
    const {client} = store
    await store.create(new Upload({id, size: 5, offset: 0}))
    await store.write(Readable.from([Buffer.from('older')]), id, 0)
    await store.create(new Upload({id, size: 5, offset: 0}))
    // @ts-expect-error protected method
    const {'upload-id': UploadId} = await store.getMetadata(id)
    await client.abortMultipartUpload({Bucket, Key: id, UploadId})

    const upload = await store.getUpload(id)
    assert.equal(upload.needsCompletion, false)
  })

  for (const abortsFinished of [false, true]) {
    describe(`removing an upload, S3 ${abortsFinished ? 'accepts' : 'refuses'} to abort a finished one`, () => {
      const {bucket: Bucket} = s3ClientConfig

      async function createUpload(size = 10) {
        const store = new S3Store({s3ClientConfig})
        const id = shared.testId('remove')
        await store.create(new Upload({id, size: 10, offset: 0}))
        // @ts-expect-error protected method
        const {'upload-id': UploadId} = await store.getMetadata(id)
        await store.write(Readable.from(Buffer.alloc(size)), id, 0)

        // @ts-expect-error protected property
        const {client} = store
        // MinIO accepts it when a multipart upload that is gone is aborted, AWS does not.
        const abort = client.abortMultipartUpload.bind(client)
        sinon
          .stub(client, 'abortMultipartUpload')
          .callsFake(async (input: AbortMultipartUploadCommandInput) => {
            if (!abortsFinished) await client.listParts({Bucket, Key: id, UploadId})
            return abort(input)
          })
        return {store, client, id}
      }

      async function objects(client: S3, id: string) {
        const {Contents} = await client.listObjectsV2({Bucket, Prefix: id})
        return (Contents ?? []).map(({Key}) => Key)
      }

      it('should delete a finished upload', async () => {
        const {store, client, id} = await createUpload()

        await store.remove(id)

        assert.deepEqual(await objects(client, id), [])
        await assert.rejects(store.remove(id), ERRORS.FILE_NOT_FOUND)
      })

      it('should not delete another upload whose ID ends with .part', async () => {
        const {store, client, id} = await createUpload()
        const other = `${id}.part`
        await store.create(new Upload({id: other, size: 3, offset: 0}))
        await store.write(Readable.from(Buffer.from('abc')), other, 0)

        await store.remove(id)

        assert.deepEqual(await objects(client, id), [other, `${other}.info`])
      })

      it('should delete an incomplete part that was left when the upload finished', async () => {
        const {store, client, id} = await createUpload()
        await client.putObject({
          Bucket,
          Key: `${id}.part`,
          Body: 'abc',
          Metadata: {'tus-offset': '0'},
        })

        await store.remove(id)

        assert.deepEqual(await objects(client, id), [])
      })

      for (const suffix of ['.part', '', '.info']) {
        it(`should let a repeated call delete the rest after ID${suffix} failed`, async () => {
          const {store, client, id} = await createUpload()
          await client.putObject({Bucket, Key: `${id}.part`, Body: 'abc'})
          const original = client.deleteObject.bind(client)
          const deleteObject = sinon.stub(client, 'deleteObject').callsFake((async (
            input: DeleteObjectCommandInput
          ) => {
            if (input.Key === id + suffix) throw new Error('failed')
            return original(input)
          }) as never)
          // The message of S3 must not reach the client.
          await assert.rejects(store.remove(id), ERRORS.UNKNOWN_ERROR)
          assert.equal((await objects(client, id)).includes(`${id}.info`), true)

          deleteObject.restore()
          await store.remove(id)
          assert.deepEqual(await objects(client, id), [])
        })
      }

      for (const size of [4, 10]) {
        it(`should delete ${size} of 10 bytes without the permission to list objects`, async () => {
          const {store, client, id} = await createUpload(size)
          const original = client.headObject.bind(client)
          sinon.stub(client, 'headObject').callsFake((async (
            input: HeadObjectCommandInput
          ) => {
            return original(input).catch(() => {
              throw {$metadata: {httpStatusCode: 403}}
            })
          }) as never)

          await store.remove(id)

          assert.deepEqual(await objects(client, id), [])
        })
      }

      for (const keepFinished of [false, true]) {
        it(`should ${keepFinished ? 'keep' : 'delete'} an upload that another request finishes meanwhile`, async () => {
          const {store, client, id} = await createUpload(4)
          const original = client.headObject.bind(client)
          const headObject = sinon.stub(client, 'headObject')
          headObject.callsFake(original as never)
          headObject.onFirstCall().callsFake((async () => {
            await store.write(Readable.from(Buffer.alloc(6)), id, 4)
            throw new NotFound({$metadata: {httpStatusCode: 404}, message: ''})
          }) as never)

          const removed = store.remove(id, {keepFinished})

          if (keepFinished) {
            await assert.rejects(removed, ERRORS.INVALID_TERMINATION)
            assert.deepEqual(await objects(client, id), [id, `${id}.info`])
          } else {
            await removed
            assert.deepEqual(await objects(client, id), [])
          }
        })
      }

      it('should let a repeated call decide after checking for the object failed', async () => {
        const {store, client, id} = await createUpload(4)
        const original = client.headObject.bind(client)
        const headObject = sinon.stub(client, 'headObject')
        let calls = 0
        headObject.callsFake((async (input: HeadObjectCommandInput) => {
          if (input.Key !== id) return original(input)
          if (++calls === 2) throw new Error('failed')
          return original(input)
        }) as never)

        await assert.rejects(store.remove(id, {keepFinished: true}), ERRORS.UNKNOWN_ERROR)
        assert.deepEqual(await objects(client, id), [`${id}.info`])

        await store.remove(id, {keepFinished: true})
        assert.deepEqual(await objects(client, id), [])
      })

      it('should not report the message of S3 if reading `.info` fails', async () => {
        const {store, client, id} = await createUpload(4)
        // @ts-expect-error protected method
        await store.clearCache(id)
        sinon.stub(client, 'getObject').rejects(new Error('failed'))
        await assert.rejects(store.remove(id), ERRORS.UNKNOWN_ERROR)
      })

      it('should delete a finished upload that it can not inspect', async () => {
        const {store, client, id} = await createUpload()
        sinon.stub(client, 'headObject').rejects({$metadata: {httpStatusCode: 403}})
        await store.remove(id)
        assert.deepEqual(await objects(client, id), [])
      })

      it('should keep a finished upload if asked to', async () => {
        const {store, client, id} = await createUpload()
        await assert.rejects(
          store.remove(id, {keepFinished: true}),
          ERRORS.INVALID_TERMINATION
        )
        assert.deepEqual(await objects(client, id), [id, `${id}.info`])
      })

      it('should keep an unfinished upload usable if its incomplete part can not be deleted', async () => {
        const {store, client, id} = await createUpload(4)
        const original = client.deleteObject.bind(client)
        const deleteObject = sinon.stub(client, 'deleteObject').callsFake((async (
          input: DeleteObjectCommandInput
        ) => {
          if (input.Key === `${id}.part`) throw new Error('failed')
          return original(input)
        }) as never)

        await assert.rejects(store.remove(id), ERRORS.UNKNOWN_ERROR)
        assert.equal((await store.getUpload(id)).offset, 4)

        deleteObject.restore()
        await store.remove(id)
        assert.deepEqual(await objects(client, id), [])
      })
    })
  }

  it('should reject when clearing the cache fails after removing an upload', async function () {
    const store = this.datastore as S3Store
    const id = shared.testId('remove-cache-failure')
    const error = new Error('cache unavailable')

    // @ts-expect-error protected method
    sinon.stub(store, 'getMetadata').resolves({
      file: new Upload({id, size: 1, offset: 0}),
      'upload-id': 'upload-id',
      'tus-version': '1.0.0',
    })
    // @ts-expect-error protected property
    sinon.stub(store.client, 'abortMultipartUpload').resolves({})
    const missing = new NotFound({$metadata: {}, message: ''})
    // @ts-expect-error protected property
    sinon.stub(store.client, 'headObject').rejects(missing)
    // @ts-expect-error protected property
    sinon.stub(store.client, 'deleteObject').resolves({})
    // @ts-expect-error protected method
    sinon.stub(store, 'clearCache').rejects(error)

    await assert.rejects(store.remove(id), (thrown) => thrown === error)
  })

  it('should delete the incomplete part when removing an upload', async function () {
    const store = this.datastore as S3Store
    const incompleteSize = 1024
    const upload = new Upload({
      id: shared.testId('remove-incomplete-part'),
      size: incompleteSize * 2,
      offset: 0,
    })

    await store.create(upload)
    await store.write(Readable.from(Buffer.alloc(incompleteSize)), upload.id, 0)
    // @ts-expect-error protected method
    assert.equal(await store.getIncompletePartSize(upload.id), incompleteSize)

    await store.remove(upload.id)

    // @ts-expect-error protected method
    assert.equal(await store.getIncompletePartSize(upload.id), undefined)
  })

  it('should preserve content headers metadata on the completed object', async function () {
    const store = this.datastore as S3Store
    const body = gzipSync('x')
    const upload = new Upload({
      id: shared.testId('content-headers'),
      size: body.length,
      offset: 0,
      metadata: {
        contentType: 'text/plain',
        cacheControl: 'max-age=3600',
        contentEncoding: 'gzip',
      },
    })

    await store.create(upload)
    const offset = await store.write(Readable.from(body), upload.id, 0)
    assert.equal(offset, body.length)

    // @ts-expect-error protected property
    const client = store.client
    const head = await client.headObject({Bucket: s3ClientConfig.bucket, Key: upload.id})
    assert.equal(head.ContentType, 'text/plain')
    assert.equal(head.CacheControl, 'max-age=3600')
    assert.equal(head.ContentEncoding, 'gzip')
  })

  for (const [S3Error, completed] of [
    [NoSuchUpload, true],
    [NoSuchKey, true],
    [NotFound, false],
  ] as const) {
    for (const errorField of ['name', 'Code']) {
      const outcome = completed ? 'report a completed upload' : 'propagate the error'

      it(`should ${outcome} when listing parts fails with ${S3Error.name} (via ${errorField})`, async function () {
        const store = this.datastore as S3Store
        const id = shared.testId('missing-multipart-upload')

        // @ts-expect-error protected method
        sinon.stub(store, 'getMetadata').resolves({
          file: new Upload({id, size: 10, offset: 0}),
          'upload-id': 'missing-upload-id',
          'tus-version': '1.0.0',
        })

        const error =
          errorField === 'name'
            ? new S3Error({$metadata: {httpStatusCode: 404}, message: S3Error.name})
            : {Code: S3Error.name}

        // @ts-expect-error protected property
        const client = store.client
        sinon.stub(client, 'listParts').rejects(error)
        const head = sinon
          .stub(client, 'headObject')
          .rejects(new Error('headObject should not be called'))

        if (completed) {
          const upload = await store.getUpload(id)
          assert.equal(upload.offset, 10)
        } else {
          await assert.rejects(store.getUpload(id), (thrown) => thrown === error)
        }
        assert.equal(head.called, false)
      })
    }
  }

  it('should not report an upload as missing when its metadata can not be read', async function () {
    const store = this.datastore as S3Store
    const id = shared.testId('metadata-read-failure')
    const error = Object.assign(new Error('Please reduce your request rate.'), {
      name: 'SlowDown',
      $metadata: {httpStatusCode: 503},
    })
    await store.create(new Upload({id, size: 10, offset: 0}))
    // @ts-expect-error protected property
    const getObject = sinon.stub(store.client, 'getObject').rejects(error)

    await assert.rejects(store.getUpload(id), {status_code: 500, cause: error})

    // The client must not see the message from S3.
    const server = new TusServer({path: '/', datastore: store})
    const response = await server.handleWeb(
      new Request(`http://localhost/${id}`, {
        method: 'PATCH',
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': '0',
          'Content-Type': 'application/offset+octet-stream',
        },
        body: 'data',
      })
    )
    assert.equal(response.status, 500)
    assert.equal(await response.text(), ERRORS.UNKNOWN_ERROR.body)

    getObject.restore()
    assert.equal((await store.getUpload(id)).offset, 0)
    await assert.rejects(store.getUpload(`${id}-missing`), ERRORS.FILE_NOT_FOUND)
  })

  it('should report a cached upload missing after expiration cleanup', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 1})
    const upload = new Upload({
      id: shared.testId('expired-upload'),
      size: 10,
      offset: 0,
    })
    await store.create(upload)
    assert.equal((await store.getUpload(upload.id)).offset, 0)
    // @ts-expect-error protected property
    const client = store.client
    // @ts-expect-error protected property
    const cache = store.cache
    const metadata = await cache.get(upload.id)
    assert.ok(metadata)

    try {
      sinon.stub(client, 'listMultipartUploads').resolves({
        Uploads: [
          {Key: upload.id, UploadId: metadata['upload-id'], Initiated: new Date(0)},
        ],
      })
      await store.deleteExpired()
      assert.equal(await cache.get(upload.id), undefined)
      await assert.rejects(store.getUpload(upload.id), {status_code: 404})
    } finally {
      await client.deleteObject({
        Bucket: s3ClientConfig.bucket,
        Key: `${upload.id}.info`,
      })
    }
  })

  it('should keep an upload that finishes while cleanup waits for its lock', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 1})
    const upload = new Upload({
      id: shared.testId('finishing-upload'),
      size: 10,
      offset: 0,
    })
    await store.create(upload)
    await store.getUpload(upload.id) // caches the metadata
    // @ts-expect-error protected property
    const uploadId = (await store.cache.get(upload.id))?.['upload-id']
    assert.ok(uploadId)
    // @ts-expect-error protected property
    sinon.stub(store.client, 'listMultipartUploads').resolves({
      Uploads: [{Key: upload.id, UploadId: uploadId, Initiated: new Date(0)}],
    })

    try {
      const deleted = await store.deleteExpired(async (id, callback) => {
        await store.write(Readable.from(Buffer.alloc(10)), id, 0)
        await callback()
      })

      assert.equal(deleted, 0)
      // A new store has no cached metadata, so this needs the `.info` object.
      const uncached = new S3Store({s3ClientConfig})
      assert.equal((await uncached.getUpload(upload.id)).offset, 10)
      assert.equal((await buffer(await uncached.read(upload.id))).byteLength, 10)
    } finally {
      await store.remove(upload.id).catch(() => {})
    }
  })

  it('should not abort an expired upload if its metadata can not be deleted', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 1})
    // @ts-expect-error protected property
    const client = store.client
    sinon.stub(client, 'listMultipartUploads').resolves({
      Uploads: [{Key: 'expired', UploadId: 'upload-id', Initiated: new Date(0)}],
    })
    sinon.stub(client, 'listParts').resolves({})
    // S3 answers with 200, even if it could not delete every object.
    sinon.stub(client, 'deleteObjects').resolves({
      Errors: [{Key: 'expired.info', Code: 'InternalError'}],
    })
    const abort = sinon.stub(client, 'abortMultipartUpload').resolves({})

    await assert.rejects(store.deleteExpired(), /expired\.info \(InternalError\)/)
    assert.equal(abort.called, false)
  })

  it('should clean up later pages before reporting an upload that failed', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 1})
    // @ts-expect-error protected property
    const client = store.client
    const page = (Key: string) => ({
      Uploads: [{Key, UploadId: `${Key}-id`, Initiated: new Date(0)}],
    })
    sinon
      .stub(client, 'listMultipartUploads')
      .onFirstCall()
      .resolves({...page('failing'), IsTruncated: true, NextKeyMarker: 'failing'})
      .onSecondCall()
      .resolves(page('remaining'))
    sinon.stub(client, 'listParts').resolves({})
    sinon.stub(client, 'deleteObjects').resolves({})
    const abort = sinon.stub(client, 'abortMultipartUpload').resolves({})
    const error = new Error('locker is unavailable')

    await assert.rejects(
      store.deleteExpired(async (id, callback) => {
        if (id === 'failing') throw error
        await callback()
      }),
      (thrown) => thrown === error
    )
    assert.deepEqual(
      abort.args.map(([input]) => input.Key),
      ['remaining']
    )
  })

  it('should not delete an expired upload it does not get the lock for', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 1})
    // @ts-expect-error protected property
    const client = store.client
    sinon.stub(client, 'listMultipartUploads').resolves({
      Uploads: [{Key: 'locked', UploadId: 'upload-id', Initiated: new Date(0)}],
    })
    const deleteObjects = sinon.stub(client, 'deleteObjects').resolves({})
    const abort = sinon.stub(client, 'abortMultipartUpload').resolves({})

    assert.equal(await store.deleteExpired(async () => {}), 0)
    assert.equal(deleteObjects.called, false)
    assert.equal(abort.called, false)
  })

  it('should tolerate missing file cache entries during expiration cleanup', async () => {
    const directory = await fs.promises.mkdtemp(path.join(tmpdir(), 'tus-expired-cache-'))
    const cache = new FileKvStore<MetadataValue>(directory)
    const store = new S3Store({
      cache,
      s3ClientConfig,
      expirationPeriodInMilliseconds: 1,
    })
    // @ts-expect-error protected property
    const client = store.client
    const get = sinon.spy(cache, 'get')
    const set = sinon.spy(cache, 'set')
    sinon.stub(client, 'listMultipartUploads').resolves({
      Uploads: [{Key: 'expired', UploadId: 'upload-id', Initiated: new Date(0)}],
    })
    sinon.stub(client, 'listParts').resolves({})
    sinon.stub(client, 'deleteObjects').resolves({Deleted: [{Key: 'expired.info'}]})
    sinon.stub(client, 'abortMultipartUpload').resolves({})

    try {
      assert.equal(await store.deleteExpired(), 1)
      assert.equal(get.called, false)
      assert.equal(set.called, false)
    } finally {
      await fs.promises.rm(directory, {recursive: true, force: true})
    }
  })

  it('should reject when cache eviction fails during expiration cleanup', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 1})
    const error = new Error('cache unavailable')
    // @ts-expect-error protected property
    const client = store.client
    // @ts-expect-error protected property
    const cache = store.cache
    sinon.stub(client, 'listMultipartUploads').resolves({
      Uploads: [{Key: 'expired', UploadId: 'upload-id', Initiated: new Date(0)}],
    })
    sinon.stub(client, 'listParts').resolves({})
    sinon.stub(client, 'deleteObjects').resolves({})
    sinon.stub(client, 'abortMultipartUpload').resolves({})
    sinon.stub(cache, 'delete').rejects(error)

    await assert.rejects(store.deleteExpired(), (thrown) => thrown === error)
  })

  it('should not report an expired upload as complete when cache eviction fails', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 1})
    const id = shared.testId('expired-cache-failure')
    await store.create(new Upload({id, size: 10, offset: 0}))
    // @ts-expect-error protected method
    const {'upload-id': UploadId} = await store.getMetadata(id) // caches the metadata
    // @ts-expect-error protected property
    sinon.stub(store.client, 'listMultipartUploads').resolves({
      Uploads: [{Key: id, UploadId, Initiated: new Date(0)}],
    })
    // @ts-expect-error protected property
    const cache = store.cache
    const evict = sinon.stub(cache, 'delete').rejects(new Error('cache unavailable'))

    await assert.rejects(store.deleteExpired(), /cache unavailable/)
    assert.equal((await store.getUpload(id)).offset, 0)

    // The next cleanup finds the upload again.
    evict.restore()
    await store.deleteExpired()
    await assert.rejects(store.getUpload(id), ERRORS.FILE_NOT_FOUND)
    await assert.rejects(
      // @ts-expect-error protected property
      store.client.listParts({Bucket: s3ClientConfig.bucket, Key: id, UploadId}),
      {name: 'NoSuchUpload'}
    )
  })

  it('should not keep metadata that is cached while an expired upload is aborted', async () => {
    const store = new S3Store({s3ClientConfig, expirationPeriodInMilliseconds: 1})
    const id = shared.testId('expired-cached-again')
    await store.create(new Upload({id, size: 10, offset: 0}))
    // @ts-expect-error protected method
    const metadata = await store.getMetadata(id)
    // @ts-expect-error protected property
    const {client, cache} = store
    sinon.stub(client, 'listMultipartUploads').resolves({
      Uploads: [{Key: id, UploadId: metadata['upload-id'], Initiated: new Date(0)}],
    })
    const abort = client.abortMultipartUpload.bind(client)
    // A request that read `.info` before the cleanup deleted it caches the metadata now.
    sinon
      .stub(client, 'abortMultipartUpload')
      .callsFake(async (input: AbortMultipartUploadCommandInput) => {
        await cache.set(id, metadata)
        return abort(input)
      })

    await store.deleteExpired()
    await assert.rejects(store.getUpload(id), ERRORS.FILE_NOT_FOUND)
  })

  it('should use default maxMultipartParts when not specified', () => {
    const store = new S3Store({
      s3ClientConfig,
    })
    assert.equal(store.maxMultipartParts, 10000)
  })

  it('should use custom maxMultipartParts when specified', () => {
    const customMaxParts = 5000
    const store = new S3Store({
      s3ClientConfig,
      maxMultipartParts: customMaxParts,
    })
    assert.equal(store.maxMultipartParts, customMaxParts)
  })

  it('should handle multiple concurrent part uploads with some failures', async () => {
    const store = new S3Store({
      partSize: 5 * 1024 * 1024,
      maxConcurrentPartUploads: 3, // Allow 3 concurrent uploads
      s3ClientConfig,
    })

    const size = 15 * 1024 * 1024 // 15MB will be split into 3 parts
    const upload = new Upload({
      id: shared.testId('concurrent-failures'),
      size,
      offset: 0,
    })

    // @ts-expect-error private method
    const uploadPartStub = sinon.stub(store, 'uploadPart')

    // Make the second part upload fail
    uploadPartStub.onCall(0).resolves('etag1')
    uploadPartStub.onCall(1).rejects(new Error('Part 2 upload failed'))
    uploadPartStub.onCall(2).resolves('etag3')

    await store.create(upload)

    try {
      await store.write(Readable.from(Buffer.alloc(size)), upload.id, upload.offset)
      assert.fail('Expected write to fail but it succeeded')
    } catch {
      assert.equal(uploadPartStub.callCount, 2, '2 parts should have been attempted')
    }
  })

  it('should not have unhandled promise rejections when upload fails immediately', async () => {
    const store = new S3Store({
      partSize: 5 * 1024 * 1024,
      s3ClientConfig,
    })

    const size = 10 * 1024 * 1024 // 10MB
    const upload = new Upload({
      id: shared.testId('immediate-failure'),
      size,
      offset: 0,
    })

    await store.create(upload)

    // Stub uploadPart to fail, creating rejected deferred promises
    // @ts-expect-error private method
    const uploadPartStub = sinon.stub(store, 'uploadPart')
    uploadPartStub.rejects(new Error('Upload part failure'))

    // Create a stream that will fail partway through the SECOND chunk
    // This ensures: 1) First chunk completes, creating a deferred promise that rejects
    //               2) Stream fails while second chunk is being written (pendingChunkFilepath not null)
    let bytesEmitted = 0
    const failingStream = new Readable({
      read() {
        if (bytesEmitted >= 6 * 1024 * 1024) {
          // Fail after emitting 6MB (partway through second chunk), once the first
          // chunk is with its upload. A chunk that is still being written when the
          // stream fails is not uploaded.
          const fail = () => {
            if (uploadPartStub.called) {
              this.destroy()
            } else {
              setImmediate(fail)
            }
          }
          fail()
        } else {
          const chunk = Buffer.alloc(1024 * 1024)
          bytesEmitted += chunk.length
          this.push(chunk)
        }
      },
    })

    // Track if we get an unhandledRejection event
    let unhandledRejection = false
    const handler = () => {
      unhandledRejection = true
    }
    process.once('unhandledRejection', handler)

    try {
      await store.write(failingStream, upload.id, upload.offset)
      assert.fail('Expected write to fail but it succeeded')
    } catch (error) {
      // Expected to throw
      assert.equal(error.message, 'Upload part failure')
    } finally {
      uploadPartStub.restore()
      process.removeListener('unhandledRejection', handler)
    }

    assert.equal(unhandledRejection, false)
  })

  // S3 cannot refuse a write that arrives late, for example from a request that lost the
  // upload lock while its PutObject or UploadPart was still in flight.
  describe('late writes', () => {
    const MiB = 1024 * 1024
    const minPartSize = 5 * MiB
    const bucket = s3ClientConfig.bucket
    // Two instances of the server. They share the bucket and nothing else.
    let a: S3Store
    let b: S3Store
    let id: string
    let data: Buffer

    function clientOf(store: S3Store): S3 {
      // @ts-expect-error protected property
      return store.client
    }

    function deferred() {
      let resolve = () => {}
      const promise = new Promise<void>((done) => {
        resolve = done
      })
      return {promise, resolve}
    }

    async function start(size: number) {
      id = shared.testId('late-write')
      data = randomBytes(size)
      await a.create(new Upload({id, size, offset: 0}))
    }

    // One PATCH as the server runs it: read the offset, then write from it.
    async function patch(store: S3Store, bytes: number) {
      const {offset} = await store.getUpload(id)
      return store.write(
        Readable.from([data.subarray(offset, offset + bytes)]),
        id,
        offset
      )
    }

    // Starts a request on `store` that writes `bytes` to the incomplete part, and holds
    // its PutObject back until land() is called.
    async function requestWithLateIncompletePart(store: S3Store, bytes: number) {
      const client = clientOf(store)
      const putObject = client.putObject.bind(client)
      const reached = deferred()
      const gate = deferred()
      sinon.stub(client, 'putObject').callsFake((async (input: {Key: string}) => {
        if (input.Key !== `${id}.part`) {
          return putObject(input as never)
        }
        reached.resolve()
        await gate.promise
        return putObject(input as never)
      }) as never)

      const {offset} = await store.getUpload(id)
      const write = store.write(
        Readable.from([data.subarray(offset, offset + bytes)]),
        id,
        offset
      )
      await reached.promise

      return {
        async land() {
          gate.resolve()
          await write
        },
      }
    }

    function incompletePart(store: S3Store) {
      return clientOf(store).headObject({Bucket: bucket, Key: `${id}.part`})
    }

    async function putIncompletePart(body: Buffer, metadata?: Record<string, string>) {
      await clientOf(a).putObject({
        Bucket: bucket,
        Key: `${id}.part`,
        Body: body,
        Metadata: metadata,
      })
    }

    async function uploadId() {
      // @ts-expect-error protected method
      const metadata: MetadataValue = await a.getMetadata(id)
      return metadata['upload-id']
    }

    async function putPart(partNumber: number, body: Buffer) {
      await clientOf(a).uploadPart({
        Bucket: bucket,
        Key: id,
        UploadId: await uploadId(),
        PartNumber: partNumber,
        Body: body,
      })
    }

    async function partSizes() {
      const {Parts = []} = await clientOf(b).listParts({
        Bucket: bucket,
        Key: id,
        UploadId: await uploadId(),
      })
      return Object.fromEntries(Parts.map((part) => [part.PartNumber, part.Size]))
    }

    // Fails the upload of this part once the part after it is stored.
    function failPart(store: S3Store, partNumber: number) {
      const client = clientOf(store)
      const uploadPart = client.uploadPart.bind(client)
      const nextStored = deferred()
      sinon.stub(client, 'uploadPart').callsFake((async (input: {PartNumber: number}) => {
        if (input.PartNumber === partNumber) {
          await nextStored.promise
          throw Object.assign(new Error('socket hang up'), {name: 'TimeoutError'})
        }
        const output = await uploadPart(input as never)
        if (input.PartNumber === partNumber + 1) {
          nextStored.resolve()
        }
        return output
      }) as never)
    }

    beforeEach(() => {
      a = new S3Store({partSize: 6 * MiB, s3ClientConfig})
      b = new S3Store({partSize: 6 * MiB, s3ClientConfig})
    })

    afterEach(() => {
      sinon.restore()
    })

    it('should stamp the incomplete part with the offset of its first byte', async () => {
      await start(minPartSize + 2048)

      await patch(a, minPartSize)
      assert.equal(await patch(a, 1024), minPartSize + 1024)

      const {ContentLength, Metadata} = await incompletePart(b)
      assert.equal(ContentLength, 1024)
      assert.deepEqual(Metadata, {'tus-offset': String(minPartSize)})
      assert.equal((await b.getUpload(id)).offset, minPartSize + 1024)
    })

    it('should not count an incomplete part stamped for another offset', async () => {
      await start(2048)
      await putIncompletePart(data.subarray(0, 1024), {'tus-offset': '1024'})

      assert.equal((await b.getUpload(id)).offset, 0)
      // The next write removes it instead of prepending it.
      assert.equal(await patch(b, 1024), 1024)
      const {ContentLength, Metadata} = await incompletePart(b)
      assert.equal(ContentLength, 1024)
      assert.deepEqual(Metadata, {'tus-offset': '0'})
      assert.equal(await patch(b, 1024), 2048)

      assert.deepEqual(await buffer(await b.read(id)), data)
    })

    it('should count an incomplete part without a stamp', async () => {
      await start(2048)
      // As written by a version of the store that did not stamp it.
      await putIncompletePart(data.subarray(0, 1024))

      assert.equal((await b.getUpload(id)).offset, 1024)
      assert.equal(await patch(b, 1024), 2048)

      assert.deepEqual(await buffer(await b.read(id)), data)
    })

    it('should ignore an incomplete part that lands after another request wrote parts', async () => {
      await start(2 * minPartSize + 2048)
      await patch(a, minPartSize)
      // A writes 1024 bytes more and loses the lock while its PutObject is in flight.
      const late = await requestWithLateIncompletePart(a, 1024)

      // B gets the lock. The client resends from the end of the parts.
      assert.equal((await b.getUpload(id)).offset, minPartSize)
      assert.equal(await patch(b, minPartSize), 2 * minPartSize)
      await late.land()

      // Counting it would report 2 * minPartSize + 1024, and its bytes would be stored
      // again at 2 * minPartSize.
      assert.equal((await b.getUpload(id)).offset, 2 * minPartSize)
      const {Metadata} = await incompletePart(b)
      assert.deepEqual(Metadata, {'tus-offset': String(minPartSize)})
      // @ts-expect-error protected method
      const retrieveParts = sinon.spy(b, 'retrieveParts')
      assert.equal(await patch(b, 2048), data.length)

      // The write that completes the upload lists the parts once, when it starts.
      assert.equal(retrieveParts.callCount, 2)
      assert.equal((await buffer(await b.read(id))).equals(data), true)
      await assert.rejects(incompletePart(b), {name: 'NotFound'})
    })

    it('should count an incomplete part that lands before another request wrote anything', async () => {
      await start(2048)
      const late = await requestWithLateIncompletePart(a, 1024)
      await late.land()

      assert.equal((await b.getUpload(id)).offset, 1024)
      assert.equal(await patch(b, 1024), 2048)

      assert.deepEqual(await buffer(await b.read(id)), data)
    })

    it('should reject a write when the upload changed after its offset was checked', async () => {
      await start(2048)
      const late = await requestWithLateIncompletePart(a, 1024)
      // The server has checked the client's offset and is about to write.
      const {offset} = await b.getUpload(id)
      assert.equal(offset, 0)
      await late.land()
      // @ts-expect-error protected method
      const uploadPart = sinon.spy(b, 'uploadPart')

      // Writing would put the body after the late bytes, 1024 bytes too far.
      await assert.rejects(
        b.write(Readable.from([data.subarray(0, 2048)]), id, offset),
        ERRORS.INVALID_OFFSET
      )
      assert.equal(uploadPart.callCount, 0)

      // The late bytes are the right ones for offset 0, so the client carries on after them.
      assert.equal((await b.getUpload(id)).offset, 1024)
      assert.equal(await patch(b, 1024), 2048)
      assert.deepEqual(await buffer(await b.read(id)), data)
    })

    it('should leave the upload as it is when it rejects a write', async () => {
      await start(2 * minPartSize + 2048)
      await patch(a, minPartSize)
      // The server has checked the client's offset and is about to write.
      const {offset} = await b.getUpload(id)
      assert.equal(offset, minPartSize)
      // Part 2 lands late. So did a part after a missing one and an incomplete part that
      // does not start where the parts end. A write removes those, once it is accepted.
      await putPart(2, data.subarray(minPartSize, 2 * minPartSize))
      await putPart(4, data.subarray(0, 1024))
      await putIncompletePart(data.subarray(0, 1024), {'tus-offset': '0'})
      const client = clientOf(b)
      const uploadPart = sinon.spy(client, 'uploadPart')
      const deleteObject = sinon.spy(client, 'deleteObject')
      const putObject = sinon.spy(client, 'putObject')

      await assert.rejects(
        b.write(Readable.from([data.subarray(offset, offset + 2048)]), id, offset),
        ERRORS.INVALID_OFFSET
      )
      assert.equal(uploadPart.callCount, 0)
      assert.equal(deleteObject.callCount, 0)
      assert.equal(putObject.callCount, 0)
      assert.deepEqual(await partSizes(), {1: minPartSize, 2: minPartSize, 4: 1024})
      const {ContentLength, Metadata} = await incompletePart(b)
      assert.equal(ContentLength, 1024)
      assert.deepEqual(Metadata, {'tus-offset': '0'})

      assert.equal(await patch(b, 2048), data.length)
      assert.equal((await buffer(await b.read(id))).equals(data), true)
      await assert.rejects(incompletePart(b), {name: 'NotFound'})
    })

    it('should remove the upload when a late write replaced a part before completion', async () => {
      await start(6 * MiB + minPartSize)
      await patch(a, 6 * MiB)
      const client = clientOf(b)
      const completeMultipartUpload = client.completeMultipartUpload.bind(client)
      const multipartId = await uploadId()
      // A shorter part 1 lands while B is about to complete.
      sinon.stub(client, 'completeMultipartUpload').callsFake((async (input: never) => {
        await clientOf(a).uploadPart({
          Bucket: bucket,
          Key: id,
          UploadId: multipartId,
          PartNumber: 1,
          Body: data.subarray(0, minPartSize),
        })
        return completeMultipartUpload(input)
      }) as never)

      await assert.rejects(patch(b, minPartSize), {name: 'InvalidPart'})

      // The client starts again instead of resuming an upload that cannot be right.
      await assert.rejects(b.getUpload(id), ERRORS.FILE_NOT_FOUND)
      await assert.rejects(clientOf(b).headObject({Bucket: bucket, Key: id}), {
        name: 'NotFound',
      })
    })

    it('should keep a finished upload if a late write could not complete it', async () => {
      await start(6 * MiB + minPartSize)
      await patch(a, 6 * MiB)
      const client = clientOf(b)
      // A completes the upload while B waits for its answer.
      sinon.stub(client, 'completeMultipartUpload').callsFake((async () => {
        await patch(a, minPartSize)
        throw Object.assign(new Error('invalid'), {name: 'InvalidPart'})
      }) as never)
      await assert.rejects(patch(b, minPartSize), {name: 'InvalidPart'})

      assert.equal((await b.getUpload(id)).offset, data.length)
      assert.equal((await buffer(await b.read(id))).equals(data), true)
    })

    it('should leave out a part that a late write added past the end', async () => {
      await start(2048)
      const client = clientOf(b)
      const uploadPart = client.uploadPart.bind(client)
      const multipartId = await uploadId()
      // Part 9 lands while B uploads the last part of the upload.
      sinon.stub(client, 'uploadPart').callsFake((async (input: never) => {
        await clientOf(a).uploadPart({
          Bucket: bucket,
          Key: id,
          UploadId: multipartId,
          PartNumber: 9,
          Body: data.subarray(0, 1024),
        })
        return uploadPart(input)
      }) as never)

      assert.equal(await patch(b, 2048), 2048)

      assert.deepEqual(await buffer(await b.read(id)), data)
    })
    // Parts of one request upload at the same time, so one can fail while a later one
    // is stored. No lock is lost here.
    describe('a part that fails while a later part of the same request is stored', () => {
      const KiB = 1024

      it('should resume from the missing part', async () => {
        await start(2 * 6 * MiB + KiB)
        failPart(a, 2)
        await assert.rejects(patch(a, data.length), {name: 'TimeoutError'})
        assert.deepEqual(await partSizes(), {1: 6 * MiB, 3: KiB})

        // Adding up every part gives 6 MiB + 1 KiB, which skips the bytes of part 2.
        assert.equal((await b.getUpload(id)).offset, 6 * MiB)

        // The client sends 5 MiB, so part 2 is shorter than the one that failed. Part 3
        // was written for a part 2 of 6 MiB and is emptied first.
        assert.equal(await patch(b, minPartSize), 6 * MiB + minPartSize)
        assert.deepEqual(await partSizes(), {1: 6 * MiB, 2: minPartSize, 3: 0})
        assert.equal((await b.getUpload(id)).offset, 6 * MiB + minPartSize)

        assert.equal(await patch(b, data.length), data.length)
        assert.equal((await buffer(await b.read(id))).equals(data), true)
      })

      it('should leave out an emptied part that the upload does not reach', async () => {
        a = new S3Store({partSize: minPartSize, s3ClientConfig})
        await start(2 * minPartSize + KiB)
        failPart(a, 2)
        await assert.rejects(patch(a, data.length), {name: 'TimeoutError'})
        assert.deepEqual(await partSizes(), {1: minPartSize, 3: KiB})

        // This instance has larger parts and sends the rest as one part, number 2.
        assert.equal((await b.getUpload(id)).offset, minPartSize)
        assert.equal(await patch(b, data.length), data.length)

        assert.equal((await buffer(await b.read(id))).equals(data), true)
      })

      it('should wait for every part it empties before it rejects', async () => {
        await start(2 * 6 * MiB + KiB)
        await patch(a, 6 * MiB)
        await putPart(3, data.subarray(0, KiB))
        await putPart(4, data.subarray(0, KiB))
        const client = clientOf(b)
        const uploadPart = client.uploadPart.bind(client)
        const reached = deferred()
        const gate = deferred()
        // Emptying part 3 fails while emptying part 4 is in flight.
        sinon.stub(client, 'uploadPart').callsFake((async (input: {
          PartNumber: number
        }) => {
          if (input.PartNumber === 3) {
            await reached.promise
            throw Object.assign(new Error('socket hang up'), {name: 'TimeoutError'})
          }
          reached.resolve()
          await gate.promise
          return uploadPart(input as never)
        }) as never)

        let settled = false
        const write = patch(b, minPartSize).finally(() => {
          settled = true
        })
        write.catch(() => {})
        await reached.promise
        await sleep(50)
        // Rejecting now unlocks the upload. Part 4 would then be emptied after the next
        // request stored it.
        assert.equal(settled, false)

        gate.resolve()
        await assert.rejects(write, {name: 'TimeoutError'})
        assert.deepEqual(await partSizes(), {1: 6 * MiB, 3: KiB, 4: 0})
      })

      it('should empty parts within the limit of concurrent part uploads', async () => {
        b = new S3Store({partSize: 6 * MiB, maxConcurrentPartUploads: 2, s3ClientConfig})
        await start(2 * 6 * MiB + KiB)
        await patch(a, 6 * MiB)
        for (const partNumber of [3, 4, 5, 6]) {
          await putPart(partNumber, data.subarray(0, KiB))
        }
        const client = clientOf(b)
        const uploadPart = client.uploadPart.bind(client)
        let inFlight = 0
        let peak = 0
        sinon.stub(client, 'uploadPart').callsFake((async (input: never) => {
          peak = Math.max(peak, ++inFlight)
          try {
            return await uploadPart(input)
          } finally {
            inFlight--
          }
        }) as never)

        assert.equal(await patch(b, minPartSize), 6 * MiB + minPartSize)

        assert.equal(peak, 2)
        assert.deepEqual(await partSizes(), {
          1: 6 * MiB,
          2: minPartSize,
          3: 0,
          4: 0,
          5: 0,
          6: 0,
        })
      })
    })

    // A request that resumes an upload reads the incomplete part and sends it again in
    // front of its own bytes. Until those are stored, the incomplete part in S3 is the
    // only copy of bytes the client was already told are safe.
    describe('a write that fails after it read the incomplete part', () => {
      const KiB = 1024
      const partSize = 6 * MiB
      // Where the upload is once `begin` is done.
      const offset = partSize + KiB

      // One part, and an incomplete part of 1 KiB.
      async function begin(size = 2 * partSize + 2 * KiB) {
        await start(size)
        assert.equal(await patch(a, partSize + KiB), offset)
      }

      async function finish(store: S3Store) {
        assert.equal(await patch(store, data.length), data.length)
        assert.equal((await buffer(await store.read(id))).equals(data), true)
      }

      // A request body that fails after these bytes, like a client that went away.
      function dyingBody(bytes: Buffer) {
        return Readable.from(
          (async function* () {
            if (bytes.length > 0) {
              yield bytes
            }
            throw new Error('aborted')
          })()
        )
      }

      const isIncompletePart = (input: {Key?: string}) => input.Key === `${id}.part`
      const isPart = (partNumber: number) => (input: {PartNumber?: number}) =>
        input.PartNumber === partNumber

      // Fails the first call that matches, after `before` if it is given.
      function failOnce(
        store: S3Store,
        method: 'uploadPart' | 'putObject',
        matches: (input: {Key?: string; PartNumber?: number}) => boolean,
        before?: () => Promise<unknown>
      ) {
        const client = clientOf(store)
        const original = (client[method] as (input: never) => Promise<unknown>).bind(
          client
        )
        let failed = false
        return sinon.stub(client, method).callsFake((async (input: never) => {
          if (failed || !matches(input)) {
            return original(input)
          }
          failed = true
          await before?.()
          throw Object.assign(new Error('We encountered an internal error'), {
            name: 'InternalError',
          })
        }) as never)
      }

      it('should keep the offset when the request body fails before its first byte', async () => {
        await begin()

        await assert.rejects(b.write(dyingBody(Buffer.alloc(0)), id, offset), /aborted/)

        assert.equal((await a.getUpload(id)).offset, offset)
        await finish(a)
      })

      it('should keep the offset when the request body fails after some bytes', async () => {
        await begin()

        await assert.rejects(
          b.write(dyingBody(data.subarray(offset, offset + 512)), id, offset),
          /aborted/
        )

        assert.equal((await a.getUpload(id)).offset, offset)
        await finish(a)
      })

      it('should keep the offset when the new incomplete part cannot be stored', async () => {
        await begin()
        failOnce(b, 'putObject', isIncompletePart)

        await assert.rejects(patch(b, 512), {name: 'InternalError'})

        assert.equal((await a.getUpload(id)).offset, offset)
        await finish(a)
      })

      it('should keep the offset when the part that takes its bytes cannot be stored', async () => {
        await begin()
        failOnce(b, 'uploadPart', isPart(2))

        await assert.rejects(patch(b, partSize - KiB), {name: 'InternalError'})

        assert.equal((await a.getUpload(id)).offset, offset)
        await finish(a)
      })

      it('should store no new incomplete part when a part before it fails', async () => {
        await begin()
        const stored = deferred()
        const client = clientOf(b)
        const putObject = client.putObject.bind(client)
        sinon.stub(client, 'putObject').callsFake((async (input: never) => {
          const output = await putObject(input)
          stored.resolve()
          return output
        }) as never)
        // Part 2 fails late, so that an incomplete part that does not wait for it is
        // stored by then.
        failOnce(b, 'uploadPart', isPart(2), () =>
          Promise.race([stored.promise, sleep(500)])
        )

        // 1 KiB + 6 MiB: part 2 fails, and the 1 KiB left over must not replace the 1 KiB
        // in S3. It would start at 12 MiB, where no part ends.
        await assert.rejects(patch(b, partSize), {name: 'InternalError'})

        const {ContentLength, Metadata} = await incompletePart(a)
        assert.equal(ContentLength, KiB)
        assert.deepEqual(Metadata, {'tus-offset': String(partSize)})
        assert.equal((await a.getUpload(id)).offset, offset)
        await finish(a)
      })

      it('should keep the offset when its part fails while the part after it is stored', async () => {
        await begin(3 * partSize + 2 * KiB)
        failPart(b, 2)

        // 1 KiB + 12 MiB: parts 2 and 3, and 1 KiB that must not replace the 1 KiB in S3.
        await assert.rejects(patch(b, 2 * partSize), {name: 'TimeoutError'})

        assert.deepEqual(await partSizes(), {1: partSize, 3: partSize})
        assert.equal((await a.getUpload(id)).offset, offset)
        await finish(a)
      })

      it('should not count its bytes twice when the part is stored and the rest is not', async () => {
        await begin()
        failOnce(b, 'putObject', isIncompletePart)

        // 1 KiB + 6 MiB: part 2 takes 6 MiB, and the 1 KiB left over cannot be stored.
        await assert.rejects(patch(b, partSize), {name: 'InternalError'})

        const {Metadata} = await incompletePart(a)
        assert.deepEqual(Metadata, {'tus-offset': String(partSize)})
        assert.equal((await a.getUpload(id)).offset, 2 * partSize)
        await finish(a)
      })

      it('should not count its bytes twice when it cannot be removed after the part is stored', async () => {
        await begin()
        sinon.stub(clientOf(b), 'deleteObject').rejects(new Error('S3 unavailable'))

        // 1 KiB + 6 MiB - 1 KiB: exactly part 2, and nothing replaces the incomplete part.
        assert.equal(await patch(b, partSize - KiB), 2 * partSize)

        const {Metadata} = await incompletePart(a)
        assert.deepEqual(Metadata, {'tus-offset': String(partSize)})
        assert.equal((await a.getUpload(id)).offset, 2 * partSize)
        await finish(a)
        await assert.rejects(incompletePart(a), {name: 'NotFound'})
      })

      it('should remove the incomplete part once a part holds its bytes', async () => {
        await begin()
        const client = clientOf(b)
        const uploadPart = sinon.spy(client, 'uploadPart')
        const deleteObject = sinon.spy(client, 'deleteObject')

        assert.equal(await patch(b, partSize - KiB), 2 * partSize)

        sinon.assert.callOrder(uploadPart, deleteObject)
        assert.equal(deleteObject.callCount, 1)
        await assert.rejects(incompletePart(a), {name: 'NotFound'})
        await finish(a)
      })

      it('should remove an incomplete part without a stamp before it writes', async () => {
        await begin()
        // As written by a version of the store that did not stamp it. It would be counted
        // next to the part that takes its bytes.
        await putIncompletePart(data.subarray(partSize, offset))
        const uploadPart = failOnce(b, 'uploadPart', isPart(2))
        const deleteObject = sinon.spy(clientOf(b), 'deleteObject')

        await assert.rejects(patch(b, partSize - KiB), {name: 'InternalError'})

        sinon.assert.callOrder(deleteObject, uploadPart)
        assert.equal((await a.getUpload(id)).offset, partSize)
        await finish(a)
      })
    })

    it('should complete an upload when a subclass does not report the parts it uploads', async () => {
      class Store extends S3Store {
        protected async uploadParts(
          metadata: MetadataValue,
          readStream: Readable,
          currentPartNumber: number,
          offset: number
        ) {
          return super.uploadParts(metadata, readStream, currentPartNumber, offset)
        }
      }
      b = new Store({partSize: 6 * MiB, s3ClientConfig})
      await start(2048)

      assert.equal(await patch(b, 1024), 1024)
      assert.equal(await patch(b, 1024), 2048)

      assert.deepEqual(await buffer(await b.read(id)), data)
    })
  })

  describe('temp file cleanup', () => {
    const partSize = 8 * 1024 * 1024
    const metadata = {
      file: new Upload({id: 'upload-id', size: partSize, offset: 0}),
      'upload-id': 'multipart-id',
      'tus-version': '1.0.0',
    }
    let server: Server

    before(async () => {
      server = createServer((_, res) => {
        res.writeHead(500).end('<Error><Code>InternalError</Code></Error>')
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
    })

    after(() => {
      server.closeAllConnections()
      server.close()
    })

    afterEach(() => {
      sinon.restore()
    })

    function createStore(
      options: Partial<ConstructorParameters<typeof S3Store>[0]> = {}
    ) {
      return new S3Store({
        ...options,
        s3ClientConfig: {
          bucket: 'test-bucket',
          region: 'us-east-1',
          endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          forcePathStyle: true,
          credentials: {accessKeyId: 'test', secretAccessKey: 'test'},
          maxAttempts: 1,
          requestChecksumCalculation: 'WHEN_REQUIRED',
        },
      })
    }

    it('closes the part reader after an early S3 error', async () => {
      const store = createStore()
      const createReadStream = sinon.spy(fs, 'createReadStream')
      await assert.rejects(
        // @ts-expect-error protected method
        store.uploadParts(metadata, Readable.from([Buffer.alloc(partSize)]), 1, 0),
        {name: 'InternalError'}
      )
      assert.equal(createReadStream.firstCall.returnValue.destroyed, true)
    })

    it('closes an unread part reader when the upload fails', async () => {
      const store = createStore()
      // @ts-expect-error protected method
      sinon.stub(store, 'uploadPart').rejects(new Error('Upload failed'))
      const createReadStream = sinon.spy(fs, 'createReadStream')
      await assert.rejects(
        // @ts-expect-error protected method
        store.uploadParts(metadata, Readable.from([Buffer.alloc(partSize)]), 1, 0),
        /Upload failed/
      )
      assert.equal(createReadStream.firstCall.returnValue.destroyed, true)
    })

    it('removes the downloaded incomplete part when deleting it from S3 fails', async () => {
      const store = createStore()
      // @ts-expect-error protected method
      sinon.stub(store, 'getMetadata').resolves(metadata)
      // @ts-expect-error protected method
      sinon.stub(store, 'retrieveParts').resolves([])
      // @ts-expect-error protected method
      sinon.stub(store, 'getIncompletePart').resolves(Readable.from([Buffer.alloc(1024)]))
      // @ts-expect-error protected method
      sinon.stub(store, 'deleteIncompletePart').rejects(new Error('Delete failed'))
      // @ts-expect-error protected method
      const uniqueTmpFileName = sinon.spy(store, 'uniqueTmpFileName')

      await assert.rejects(
        store.write(Readable.from([Buffer.alloc(10)]), 'upload-id', 1024),
        /Delete failed/
      )

      const tmpPath: string = await uniqueTmpFileName.firstCall.returnValue
      for (let attempt = 0; attempt < 100 && fs.existsSync(tmpPath); attempt++) {
        await sleep(20)
      }
      assert.equal(fs.existsSync(tmpPath), false)
    })

    // The request can fail while the store prepares the next chunk of its body.
    describe('a request stream that fails between two chunks', () => {
      let directory: string

      async function until(condition: () => boolean) {
        for (let attempt = 0; attempt < 400 && !condition(); attempt++) {
          await sleep(5)
        }
        assert.equal(condition(), true)
      }

      function semaphoreOf(store: S3Store) {
        // @ts-expect-error protected property
        return store.partUploadSemaphore
      }

      beforeEach(() => {
        directory = fs.mkdtempSync(path.join(tmpdir(), 'tus-s3-store-'))
        sinon.stub(os, 'tmpdir').returns(directory)
      })

      afterEach(() => {
        sinon.restore()
        fs.rmSync(directory, {recursive: true, force: true})
      })

      it('gives back a permit that is granted after the request stream failed', async () => {
        const store = createStore({maxConcurrentPartUploads: 1})
        const semaphore = semaphoreOf(store)
        const held = await semaphore.acquire()
        const acquire = sinon.spy(semaphore, 'acquire')
        const source = new PassThrough()
        // @ts-expect-error protected method
        const upload: Promise<number> = store.uploadParts(metadata, source, 1, 0)
        upload.catch(() => {})
        source.write(Buffer.alloc(1024))
        await until(() => acquire.callCount === 1)

        source.destroy(new Error('aborted'))
        await assert.rejects(upload, /aborted/)
        await held.release()

        // The permit went to the upload that is gone. Without giving it back, no other
        // upload on this instance gets one.
        const permit = await Promise.race([semaphore.acquire(), sleep(2000)])
        assert.notEqual(permit, undefined)
        assert.deepEqual(fs.readdirSync(directory), [])
      })

      it('removes a chunk file that opens after the request stream failed', async () => {
        const store = createStore()
        const source = Readable.from(
          (async function* () {
            yield Buffer.alloc(1024)
            throw new Error('aborted')
          })()
        )

        await assert.rejects(
          // @ts-expect-error protected method
          store.uploadParts(metadata, source, 1, 0),
          /aborted/
        )

        await until(() => fs.readdirSync(directory).length === 0)
        const permit = await Promise.race([semaphoreOf(store).acquire(), sleep(2000)])
        assert.notEqual(permit, undefined)
      })

      it('keeps the permit of a part that is still uploading', async () => {
        const store = createStore({
          partSize: 4,
          minPartSize: 4,
          maxConcurrentPartUploads: 1,
        })
        const semaphore = semaphoreOf(store)
        const acquire = sinon.spy(semaphore, 'acquire')
        let finishPart = (_etag: string) => {}
        const part = new Promise<string>((resolve) => {
          finishPart = resolve
        })
        // @ts-expect-error protected method
        const uploadPart = sinon.stub(store, 'uploadPart').returns(part)
        const source = new PassThrough()
        const upload: Promise<number> = store
          // @ts-expect-error protected method
          .uploadParts(
            {...metadata, file: new Upload({id: 'upload-id', size: 100, offset: 0})},
            source,
            1,
            0
          )
        upload.catch(() => {})
        // 4 bytes for part 1, which takes the only permit. The fifth byte waits for one.
        source.write(Buffer.from('12345'))
        await until(() => uploadPart.callCount === 1 && acquire.callCount === 2)

        source.destroy(new Error('aborted'))
        await sleep(20)
        let granted = false
        const next = semaphore.acquire().then((permit) => {
          granted = true
          return permit
        })
        await sleep(20)
        // Part 1 is still uploading.
        assert.equal(granted, false)

        finishPart('etag')
        await assert.rejects(upload, /aborted/)
        const permit = await Promise.race([next, sleep(2000)])
        assert.notEqual(permit, undefined)
        await until(() => fs.readdirSync(directory).length === 0)
      })
    })

    it('removes the downloaded incomplete part when emptying a part fails', async () => {
      const store = createStore()
      // @ts-expect-error protected method
      sinon.stub(store, 'getMetadata').resolves(metadata)
      // Part 1 is missing.
      // @ts-expect-error protected method
      sinon.stub(store, 'retrieveParts').resolves([{PartNumber: 2, Size: 1024}])
      // @ts-expect-error protected method
      sinon.stub(store, 'getIncompletePart').resolves(Readable.from([Buffer.alloc(1024)]))
      // @ts-expect-error protected method
      sinon.stub(store, 'uploadPart').rejects(new Error('Upload failed'))
      // @ts-expect-error protected method
      const deleteIncompletePart = sinon.stub(store, 'deleteIncompletePart').resolves()
      // @ts-expect-error protected method
      const uniqueTmpFileName = sinon.spy(store, 'uniqueTmpFileName')

      await assert.rejects(
        store.write(Readable.from([Buffer.alloc(10)]), 'upload-id', 1024),
        /Upload failed/
      )

      // It is still needed: the bytes were not written anywhere else.
      assert.equal(deleteIncompletePart.callCount, 0)
      const tmpPath: string = await uniqueTmpFileName.firstCall.returnValue
      for (let attempt = 0; attempt < 100 && fs.existsSync(tmpPath); attempt++) {
        await sleep(20)
      }
      assert.equal(fs.existsSync(tmpPath), false)
    })

    for (const failDuring of ['getIncompletePart', 'deleteIncompletePart'] as const) {
      it(`rejects when the source fails during ${failDuring}`, async () => {
        const store = createStore()
        const src = new StreamLimiter(5)
        const failSource = async () => {
          const failed = once(src, 'close').catch(() => {})
          src.on('error', () => {})
          src.write(Buffer.alloc(10))
          await failed
        }
        // @ts-expect-error protected method
        sinon.stub(store, 'getMetadata').resolves(metadata)
        // @ts-expect-error protected method
        sinon.stub(store, 'retrieveParts').resolves([])
        // @ts-expect-error protected method
        sinon.stub(store, 'getIncompletePart').callsFake(async () => {
          if (failDuring === 'getIncompletePart') await failSource()
          return Readable.from([Buffer.alloc(1024)])
        })
        const deleteIncompletePart = sinon.fake(failSource)
        sinon.replace(
          store,
          'deleteIncompletePart' as never,
          deleteIncompletePart as never
        )

        await assert.rejects(store.write(src, 'upload-id', 1024), {status_code: 413})
        // The stored bytes must survive when the source had already failed.
        assert.equal(deleteIncompletePart.called, failDuring === 'deleteIncompletePart')
      })
    }
  })

  shared.shouldHaveStoreMethods()
  shared.shouldCreateUploads()
  shared.shouldRemoveUploads() // Termination extension
  shared.shouldWriteUploads()
  shared.shouldHandleOffset()
  shared.shouldDeclareUploadLength() // Creation-defer-length extension
})
