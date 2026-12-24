/* eslint-disable max-nested-callbacks */
import 'should'

import {strict as assert} from 'node:assert'
import {buffer} from 'node:stream/consumers'

import sinon from 'sinon'

import {EVENTS, Upload, DataStore, type CancellationContext} from '@tus/utils'
import {PostHandler} from '../handlers/PostHandler.js'
import {MemoryLocker} from '@tus/server'
import {createContext} from './utils.js'

const options = {
  path: '/test',
  namingFunction: () => '1234',
  locker: new MemoryLocker(),
}

describe('PostHandler', () => {
  let context: CancellationContext

  const store = sinon.createStubInstance(DataStore)
  store.hasExtension.withArgs('creation-defer-length').returns(true)

  beforeEach(() => {
    context = createContext()
  })

  describe('constructor()', () => {
    it('must check for naming function', () => {
      assert.throws(() => {
        // @ts-expect-error expected
        new PostHandler(store)
      }, Error)
      assert.doesNotThrow(() => {
        new PostHandler(store, options)
      })
    })
  })

  describe('send()', () => {
    describe('test errors', () => {
      it('must 400 if the Upload-Length and Upload-Defer-Length headers are both missing', async () => {
        const handler = new PostHandler(store, options)
        const req = new Request(`https://example.com${options.path}`)
        return assert.rejects(() => handler.send(req, context), {
          status_code: 400,
        })
      })

      it('must 400 if the Upload-Length and Upload-Defer-Length headers are both present', async () => {
        const handler = new PostHandler(store, options)
        const req = new Request(`https://example.com${options.path}`, {
          headers: {
            'upload-length': '512',
            'upload-defer-length': '1',
          },
        })

        return assert.rejects(() => handler.send(req, context), {
          status_code: 400,
        })
      })

      it("must 501 if the 'concatenation' extension is not supported", async () => {
        const handler = new PostHandler(store, options)
        const req = new Request(`https://example.com${options.path}`, {
          headers: {'upload-concat': 'partial', 'upload-length': '1000'},
        })
        return assert.rejects(() => handler.send(req, context), {
          status_code: 501,
        })
      })

      it('should send error when naming function throws', async () => {
        const handler = new PostHandler(store, {
          path: '/test',
          locker: new MemoryLocker(),
          namingFunction: () => {
            throw {status_code: 400}
          },
        })
        const req = new Request('https://example.com/test', {
          headers: {'upload-length': '1000'},
        })

        return assert.rejects(() => handler.send(req, context), {
          status_code: 400,
        })
      })

      it('should call custom namingFunction', async () => {
        const fake_store = sinon.createStubInstance(DataStore)
        const namingFunction = sinon.stub().returns('1234')
        const handler = new PostHandler(fake_store, {
          path: '/test/',
          namingFunction,
          locker: new MemoryLocker(),
        })
        const req = new Request('https://example.com/test', {
          headers: {'upload-length': '1000'},
        })
        await handler.send(req, context)
        assert.equal(namingFunction.calledOnce, true)
      })

      it('should call custom async namingFunction', async () => {
        const fake_store = sinon.createStubInstance(DataStore)
        const namingFunction = sinon.stub().resolves('1234')
        const handler = new PostHandler(fake_store, {
          path: '/test/',
          namingFunction,
          locker: new MemoryLocker(),
        })
        const req = new Request('https://example.com/test', {
          headers: {'upload-length': '1000'},
        })
        await handler.send(req, context)
        assert.equal(namingFunction.calledOnce, true)
      })

      it('should send error when store rejects', () => {
        const fake_store = sinon.createStubInstance(DataStore)
        fake_store.create.rejects({status_code: 500})

        const handler = new PostHandler(fake_store, options)
        const req = new Request('https://example.com/test', {
          headers: {'upload-length': '1000'},
        })

        return assert.rejects(() => handler.send(req, context), {
          status_code: 500,
        })
      })
    })

    describe('test successful scenarios', () => {
      it('must acknowledge successful POST requests with the 201', async () => {
        const handler = new PostHandler(store, {
          path: '/test/output',
          locker: new MemoryLocker(),
          namingFunction: () => '1234',
        })
        const req = new Request('https://example.com/test/output', {
          headers: {'upload-length': '1000', host: 'localhost:3000'},
        })
        const res = await handler.send(req, context)
        assert.equal(
          res.headers.get('location'),
          'http://localhost:3000/test/output/1234'
        )
        assert.equal(res.status, 201)
      })
    })

    describe('respect forwarded headers', () => {
      const handler = new PostHandler(store, {
        path: '/test/output',
        locker: new MemoryLocker(),
        respectForwardedHeaders: true,
        namingFunction: () => '1234',
      })

      it('should handle X-Forwarded-Host with X-Forwarded-Proto', async () => {
        const req = new Request('https://example.com/test/output', {
          headers: {
            'upload-length': '1000',
            host: 'localhost:3000',
            'x-forwarded-host': 'foo.com',
            'x-forwarded-proto': 'https',
          },
        })
        const res = await handler.send(req, context)
        assert.equal(res.headers.get('location'), 'https://foo.com/test/output/1234')
        assert.equal(res.status, 201)
      })

      it('should handle Forwarded', async () => {
        const req = new Request('https://example.com/test/output', {
          headers: {
            'upload-length': '1000',
            host: 'localhost:3000',
            forwarded: 'for=localhost:3000;by=203.0.113.60;proto=https;host=foo.com',
          },
        })
        const res = await handler.send(req, context)
        assert.equal(res.headers.get('location'), 'https://foo.com/test/output/1234')
        assert.equal(res.status, 201)
      })

      it('should fallback on invalid Forwarded', async () => {
        const req = new Request('https://example.com/test/output', {
          headers: {
            'upload-length': '1000',
            host: 'localhost:3000',
            forwarded: 'invalid',
          },
        })
        const res = await handler.send(req, context)
        assert.equal(
          res.headers.get('location'),
          'http://localhost:3000/test/output/1234'
        )
        assert.equal(res.status, 201)
      })

      it('should fallback on invalid X-Forwarded headers', async () => {
        const req = new Request('https://example.com/test/output', {
          headers: {
            'upload-length': '1000',
            host: 'localhost:3000',
            'x-forwarded-proto': 'foo',
          },
        })
        const res = await handler.send(req, context)
        assert.equal(
          res.headers.get('location'),
          'http://localhost:3000/test/output/1234'
        )
        assert.equal(res.status, 201)
      })

      it('should handle root as path', async () => {
        const handler = new PostHandler(store, {
          path: '/',
          locker: new MemoryLocker(),
          respectForwardedHeaders: true,
          namingFunction: () => '1234',
        })
        const req = new Request('https://example.com/', {
          headers: {'upload-length': '1000', host: 'localhost:3000'},
        })
        const res = await handler.send(req, context)
        assert.equal(res.headers.get('location'), 'http://localhost:3000/1234')
        assert.equal(res.status, 201)
      })
    })

    describe('events', () => {
      it(`must fire the ${EVENTS.POST_CREATE} event`, async () => {
        const store = sinon.createStubInstance(DataStore)
        const file = new Upload({id: '1234', size: 1024, offset: 0})
        const handler = new PostHandler(store, options)
        const spy = sinon.spy()
        const req = new Request('https://example.com/test/output', {
          headers: {'upload-length': '1024'},
        })
        store.create.resolves(file)
        handler.on(EVENTS.POST_CREATE, spy)

        await handler.send(req, context)
        assert.equal(spy.calledOnce, true)
      })

      it(`must fire the ${EVENTS.POST_CREATE} event with absolute URL`, (done) => {
        const file = new Upload({id: '1234', size: 10, offset: 0})
        store.create.resolves(file)
        const handler = new PostHandler(store, {
          path: '/test/output',
          locker: new MemoryLocker(),
          namingFunction: () => '1234',
        })
        handler.on(EVENTS.POST_CREATE, (_, __, url) => {
          assert.strictEqual(url, 'http://localhost:3000/test/output/1234')
          done()
        })

        const req = new Request('http://localhost:3000/test/output', {
          headers: {'upload-length': '1000', host: 'localhost:3000'},
        })
        handler.send(req, context)
      })

      it(`must fire the ${EVENTS.POST_CREATE} event with relative URL`, (done) => {
        const fake_store = sinon.createStubInstance(DataStore)

        const file = new Upload({id: '1234', size: 10, offset: 0})
        fake_store.create.resolves(file)

        const handler = new PostHandler(fake_store, {
          path: '/test/output',
          locker: new MemoryLocker(),
          relativeLocation: true,
          namingFunction: () => '1234',
        })
        handler.on(EVENTS.POST_CREATE, (_, __, url) => {
          assert.strictEqual(url, '/test/output/1234')
          done()
        })

        const req = new Request('http://localhost:3000/test/output', {
          headers: {'upload-length': '1000', host: 'localhost:3000'},
        })
        handler.send(req, context)
      })

      it(`must fire the ${EVENTS.POST_CREATE} event when upload is complete with single request`, (done) => {
        const fake_store = sinon.createStubInstance(DataStore)

        const upload_length = 1000

        fake_store.create.resolvesArg(0)
        fake_store.write.resolves(upload_length)

        const handler = new PostHandler(fake_store, {
          path: '/test/output',
          locker: new MemoryLocker(),
        })
        handler.on(EVENTS.POST_CREATE, () => {
          done()
        })

        const req = new Request('https://example.com/test/output', {
          headers: {
            'upload-length': `${upload_length}`,
            host: 'localhost:3000',
            'content-type': 'application/offset+octet-stream',
          },
        })
        handler.send(req, context)
      })

      it('should call onUploadCreate hook', async () => {
        const store = sinon.createStubInstance(DataStore)
        const spy = sinon.stub().resolvesArg(1)
        const handler = new PostHandler(store, {
          path: '/test/output',
          locker: new MemoryLocker(),
          onUploadCreate: spy,
        })

        const req = new Request('https://example.com/test/output', {
          headers: {
            'upload-length': '1024',
            host: 'localhost:3000',
          },
        })
        store.create.resolvesArg(0)

        await handler.send(req, context)
        assert.equal(spy.calledOnce, true)
        const upload = spy.args[0][1]
        assert.equal(upload.offset, 0)
        assert.equal(upload.size, 1024)
      })

      it('should call onUploadFinish hook when creation-with-upload is used', async () => {
        const store = sinon.createStubInstance(DataStore)
        const spy = sinon.stub().resolvesArg(1)
        const handler = new PostHandler(store, {
          path: '/test/output',
          locker: new MemoryLocker(),
          onUploadFinish: spy,
        })

        const req = new Request('https://example.com/test/output', {
          headers: {
            'upload-length': '1024',
            host: 'localhost:3000',
            'content-type': 'application/offset+octet-stream',
          },
        })
        store.create.resolvesArg(0)
        store.write.resolves(1024)

        await handler.send(req, context)
        assert.equal(spy.calledOnce, true)
        const upload = spy.args[0][1]
        assert.equal(upload.offset, 1024)
        assert.equal(upload.size, 1024)
      })

      it('should accept an onUploadCreate hook that returns nothing', async () => {
        const store = sinon.createStubInstance(DataStore)
        const onUploadCreate = sinon.spy(async () => {})
        const handler = new PostHandler(store, {...options, onUploadCreate})
        const req = new Request('https://example.com/test/output', {
          headers: {'upload-length': '1024', 'upload-metadata': 'foo YmFy'},
        })

        const res = await handler.send(req, context)

        assert.equal(res.status, 201)
        assert.equal(onUploadCreate.calledOnce, true)
        assert.deepEqual(store.create.firstCall.args[0].metadata, {foo: 'bar'})
      })

      for (const size of [0, 1024]) {
        const scenario = size === 0 ? 'an empty file' : 'creation-with-upload'

        it(`should accept an onUploadFinish hook that returns nothing for ${scenario}`, async () => {
          const store = sinon.createStubInstance(DataStore)
          store.write.resolves(size)
          const onUploadFinish = sinon.spy(async () => {})
          const handler = new PostHandler(store, {...options, onUploadFinish})
          const headers = new Headers({'upload-length': size.toString()})
          if (size > 0) {
            headers.set('content-type', 'application/offset+octet-stream')
          }
          const req = new Request('https://example.com/test/output', {headers})

          const res = await handler.send(req, context)

          assert.equal(res.status, 201)
          assert.equal(onUploadFinish.calledOnce, true)
        })
      }

      it('should let onUploadFinish override response headers without mutating them', async () => {
        const store = sinon.createStubInstance(DataStore)
        store.write.resolves(0)
        const hookHeaders = Object.freeze({'x-test': 'overridden'})
        const handler = new PostHandler(store, {
          path: '/test/output',
          locker: new MemoryLocker(),
          onUploadFinish: async () => ({headers: hookHeaders}),
        })

        const req = new Request('https://example.com/test/output', {
          headers: {'upload-length': '0', host: 'localhost:3000'},
        })
        const res = await handler.send(req, context, new Headers({'x-test': 'default'}))

        assert.equal(res.headers.get('x-test'), 'overridden')
        assert.deepEqual(hookHeaders, {'x-test': 'overridden'})
      })

      for (const size of [1024, undefined]) {
        const scenario = size === undefined ? 'deferred' : 'positive'

        it(`should not write or finish an ordinary POST with ${scenario} size`, async () => {
          const store = sinon.createStubInstance(DataStore)
          store.hasExtension.withArgs('creation-defer-length').returns(true)
          store.create.resolvesArg(0)
          const onUploadFinish = sinon.stub().resolves({})
          const onPostFinish = sinon.spy()
          const handler = new PostHandler(store, {...options, onUploadFinish})
          handler.on(EVENTS.POST_FINISH, onPostFinish)
          const headers = new Headers()
          if (size === undefined) {
            headers.set('upload-defer-length', '1')
          } else {
            headers.set('upload-length', size.toString())
          }
          const req = new Request('https://example.com/test', {method: 'POST', headers})

          const res = await handler.send(req, context)

          assert.equal(res.status, 201)
          assert.equal(store.create.calledOnce, true)
          assert.equal(store.write.called, false)
          assert.equal(onUploadFinish.called, false)
          assert.equal(onPostFinish.called, false)
        })
      }

      for (const creationWithUpload of [false, true]) {
        const scenario = creationWithUpload ? 'creation-with-upload' : 'ordinary POST'

        it(`should finalize an empty file before onUploadFinish for ${scenario}`, async () => {
          const store = sinon.createStubInstance(DataStore)
          const files = new Map<string, Buffer>()
          store.create.resolvesArg(0)
          store.write.callsFake(async (stream, id) => {
            files.set(id, await buffer(stream))
            return 0
          })
          const onUploadFinish = sinon.spy(async (_req: Request, upload: Upload) => {
            assert.deepEqual(
              files.get(upload.id),
              Buffer.alloc(0),
              'The empty file must exist before onUploadFinish'
            )
            assert.equal(upload.offset, 0)
            assert.equal(upload.size, 0)
            return {}
          })
          const handler = new PostHandler(store, {...options, onUploadFinish})
          const headers = new Headers({'upload-length': '0', host: 'localhost:3000'})
          if (creationWithUpload) {
            headers.set('content-type', 'application/offset+octet-stream')
          }
          const req = new Request('https://example.com/test', {
            method: 'POST',
            headers,
            body: creationWithUpload ? new Uint8Array(0) : undefined,
          })

          const res = await handler.send(req, context)

          assert.equal(res.status, 201)
          assert.equal(onUploadFinish.calledOnce, true)
        })
      }

      it('does not set Location header if onUploadFinish hook returned a not eligible status code', async () => {
        const store = sinon.createStubInstance(DataStore)
        store.write.resolves(0)
        const handler = new PostHandler(store, {
          path: '/test/output',
          locker: new MemoryLocker(),
          onUploadFinish: async (_req, res) => ({res, status_code: 200}),
        })

        const req = new Request('https://example.com/test/output', {
          headers: {'upload-length': '0', host: 'localhost:3000'},
        })
        store.create.resolvesArg(0)

        const res = await handler.send(req, context)
        assert.equal(res.headers.get('location'), null)
      })
    })
  })
})
