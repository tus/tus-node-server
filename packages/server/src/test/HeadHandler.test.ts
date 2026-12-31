import {strict as assert} from 'node:assert'

import sinon from 'sinon'

import {ERRORS, EVENTS, DataStore, Upload, type CancellationContext} from '@tus/utils'
import {HeadHandler} from '../handlers/HeadHandler.js'
import {MemoryLocker, type ServerOptions} from '@tus/server'
import {createContext} from './utils.js'

describe('HeadHandler', () => {
  const path = '/test/output'
  const url = `https://example.com${path}`
  const fake_store = sinon.createStubInstance(DataStore)
  const handler = new HeadHandler(fake_store, {
    relativeLocation: true,
    path,
    locker: new MemoryLocker(),
  })
  let req: Request
  let context: CancellationContext

  beforeEach(() => {
    req = new Request(`${url}/1234`, {
      method: 'HEAD',
    })
    context = createContext()
  })

  it('should 404 if no file id match', () => {
    fake_store.getUpload.rejects(ERRORS.FILE_NOT_FOUND)
    return assert.rejects(() => handler.send(req, context), {status_code: 404})
  })

  it('should 404 if no file ID', () => {
    req = new Request(`${url}/`, {
      method: 'HEAD',
    })
    return assert.rejects(() => handler.send(req, context), {status_code: 404})
  })

  it('should resolve with the offset and cache-control', async () => {
    fake_store.getUpload.resolves(new Upload({id: '1234', offset: 0}))
    const res = await handler.send(req, context)
    assert.equal(res.headers.get('Upload-Offset'), '0')
    assert.equal(res.headers.get('Cache-Control'), 'no-store')
    assert.equal(res.status, 200)
  })

  it('should resolve with upload-length', async () => {
    const file = new Upload({
      id: '1234',
      offset: 0,
      size: 512,
    })
    fake_store.getUpload.resolves(file)
    const res = await handler.send(req, context)
    assert.equal(res.headers.get('Upload-Length'), '512')
    assert.equal(res.headers.has('Upload-Defer-Length'), false)
  })

  it('should resolve with upload-defer-length', async () => {
    const file = new Upload({
      id: '1234',
      offset: 0,
    })
    fake_store.getUpload.resolves(file)
    const res = await handler.send(req, context)
    assert.equal(res.headers.get('Upload-Defer-Length'), '1')
    assert.equal(res.headers.has('Upload-Length'), false)
  })

  it('should resolve with metadata', async () => {
    const file = new Upload({
      id: '1234',
      offset: 0,
      metadata: {is_confidential: null, foo: 'bar'},
    })
    fake_store.getUpload.resolves(file)
    const res = await handler.send(req, context)
    assert.equal(res.headers.get('Upload-Metadata'), 'is_confidential,foo YmFy')
  })

  it('should resolve without metadata', async () => {
    const file = new Upload({
      id: '1234',
      offset: 0,
    })
    fake_store.getUpload.resolves(file)
    const res = await handler.send(req, context)
    assert.equal(res.headers.has('Upload-Metadata'), false)
  })

  describe('an upload that needs completion', () => {
    const upload = {id: '1234', offset: 4, size: 4}

    beforeEach(() => {
      fake_store.write.reset()
    })

    it('should finish it with an empty write before it releases the lock', async () => {
      const locker = new MemoryLocker()
      const handler = new HeadHandler(fake_store, {relativeLocation: true, path, locker})
      fake_store.getUpload.resolves(new Upload({...upload, needsCompletion: true}))
      fake_store.write.callsFake(async (stream, id, offset) => {
        assert.equal(locker.locks.has('1234'), true)
        assert.deepEqual(await stream.toArray(), [])
        assert.deepEqual([id, offset], ['1234', 4])
        return offset
      })
      const res = await handler.send(req, context)
      assert.equal(res.headers.get('Upload-Offset'), '4')
      assert.equal(fake_store.write.callCount, 1)
      assert.equal(locker.locks.size, 0)
    })

    it('should fail if that fails', () => {
      fake_store.getUpload.resolves(new Upload({...upload, needsCompletion: true}))
      fake_store.write.rejects(new Error('failed'))
      return assert.rejects(() => handler.send(req, context), {message: 'failed'})
    })

    it('should not write to a finished upload', async () => {
      fake_store.getUpload.resolves(new Upload(upload))
      const res = await handler.send(req, context)
      assert.equal(res.headers.get('Upload-Offset'), '4')
      assert.equal(fake_store.write.callCount, 0)
    })

    function createHandler(onUploadFinish: ServerOptions['onUploadFinish']) {
      const locker = new MemoryLocker()
      const handler = new HeadHandler(fake_store, {path, locker, onUploadFinish})
      const onEvent = sinon.spy()
      handler.on(EVENTS.POST_FINISH, onEvent)
      return {handler, locker, onEvent}
    }

    it('should run the hook and the event if it finished the upload', async () => {
      const onUploadFinish = sinon.spy(async (_: Request, file: Upload) => {
        file.metadata = {internal: 'x'}
        // Like for PATCH, so that the hook can send requests for this upload.
        assert.equal(locker.locks.size, 0)
        assert.equal(fake_store.write.callCount, 1)
        const headers = {'X-Id': 5, 'Upload-Offset': 0, 'cache-control': 'public'}
        return {status_code: 204, headers, body: 'not for HEAD'}
      })
      const {handler, locker, onEvent} = createHandler(onUploadFinish)
      fake_store.getUpload.resolves(new Upload({...upload, needsCompletion: true}))
      fake_store.write.resolves(4)

      const res = await handler.send(req, context)
      assert.equal(res.status, 204)
      assert.equal(res.headers.get('X-Id'), '5')
      assert.equal(res.headers.get('Upload-Offset'), '4')
      assert.equal(res.headers.get('Cache-Control'), 'no-store')
      assert.equal(
        res.headers.get('Upload-Metadata')?.includes('internal') ?? false,
        false
      )
      assert.equal(await res.text(), '')

      assert.equal(onUploadFinish.callCount, 1)
      const [hookReq, hookUpload] = onUploadFinish.firstCall.args as unknown[]
      assert.equal(hookReq, req)
      assert.equal((hookUpload as Upload).needsCompletion, false)
      assert.deepEqual(onEvent.args, [[req, res, hookUpload]])
    })

    it('should fail without the event if the hook fails', async () => {
      const {handler, onEvent} = createHandler(async () => {
        throw {status_code: 422, body: 'invalid'}
      })
      fake_store.getUpload.resolves(new Upload({...upload, needsCompletion: true}))
      fake_store.write.resolves(4)
      const headers = new Headers()
      await assert.rejects(() => handler.send(req, context, headers), {status_code: 422})
      // The server uses them for the error, which must not look like a finished upload.
      assert.equal(headers.has('Upload-Offset'), false)
      assert.equal(onEvent.callCount, 0)
    })

    it('should not run them if it did not finish the upload', async () => {
      const onUploadFinish = sinon.spy(async () => {})
      const {handler, onEvent} = createHandler(onUploadFinish)
      fake_store.getUpload.resolves(new Upload(upload))
      await handler.send(req, context)

      fake_store.getUpload.resolves(new Upload({...upload, needsCompletion: true}))
      fake_store.write.rejects(new Error('failed'))
      await assert.rejects(() => handler.send(req, context), {message: 'failed'})

      assert.equal(onUploadFinish.callCount, 0)
      assert.equal(onEvent.callCount, 0)
    })
  })

  describe('expiration', () => {
    const creation_date = new Date(Date.now() - 120_000).toISOString()

    before(() => {
      fake_store.hasExtension.withArgs('expiration').returns(true)
      fake_store.getExpiration.returns(60_000)
    })

    it('should resolve completed uploads after expiration', async () => {
      fake_store.getUpload.resolves(
        new Upload({id: '1234', offset: 4, size: 4, creation_date})
      )
      const res = await handler.send(req, context)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('Upload-Offset'), '4')
    })

    it('should 410 uploads that need completion after expiration', async () => {
      fake_store.write.reset()
      fake_store.getUpload.resolves(
        new Upload({id: '1234', offset: 4, size: 4, creation_date, needsCompletion: true})
      )
      await assert.rejects(() => handler.send(req, context), {status_code: 410})
      assert.equal(fake_store.write.callCount, 0)
    })

    for (const size of [4, undefined]) {
      it(`should 410 unfinished uploads after expiration (size: ${size})`, () => {
        fake_store.getUpload.resolves(
          new Upload({id: '1234', offset: 0, size, creation_date})
        )
        return assert.rejects(() => handler.send(req, context), {status_code: 410})
      })
    }
  })
})
