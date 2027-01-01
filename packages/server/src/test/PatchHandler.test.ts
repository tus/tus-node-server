import 'should'

import {strict as assert} from 'node:assert'
import type http from 'node:http'
import streamP from 'node:stream/promises'
import stream, {PassThrough} from 'node:stream'

import sinon from 'sinon'

import {PatchHandler} from '../handlers/PatchHandler.js'
import {Upload, DataStore, type CancellationContext} from '@tus/utils'
import {MemoryLocker} from '@tus/server'
import {createContext} from './utils.js'

describe('PatchHandler', () => {
  const path = '/test/output'
  let req: Request
  let store: sinon.SinonStubbedInstance<DataStore>
  let handler: InstanceType<typeof PatchHandler>
  let context: CancellationContext

  beforeEach(() => {
    store = sinon.createStubInstance(DataStore)
    handler = new PatchHandler(store, {path, locker: new MemoryLocker()})
    req = new Request(`https://example.com${path}/1234`, {
      method: 'PATCH',
      headers: new Headers(),
      duplex: 'half',
    })
    context = createContext()
  })

  it('should 403 if no Content-Type header', () => {
    return assert.rejects(() => handler.send(req, context), {status_code: 403})
  })

  it('should 403 if no Upload-Offset header', () => {
    req.headers.set('content-type', 'application/offset+octet-stream')
    return assert.rejects(() => handler.send(req, context), {status_code: 403})
  })

  it('should call onUploadFinished hook', async () => {
    const size = 1024
    const req = new Request(`https://example.com${path}/1234`, {
      method: 'PATCH',
      headers: new Headers(),
      duplex: 'half',
      body: new ArrayBuffer(size),
    })
    const spy = sinon.stub()
    const handler = new PatchHandler(store, {
      path: '/test/output',
      onUploadFinish: spy,
      locker: new MemoryLocker(),
    })

    req.headers.set('upload-offset', '0')
    req.headers.set('content-type', 'application/offset+octet-stream')
    store.getUpload.resolves(new Upload({id: '1234', offset: 0, size: size}))
    store.write.resolves(size)

    await handler.send(req, context)
    assert.equal(spy.calledOnce, true)
    const upload = spy.args[0][1]
    assert.equal(upload.offset, size)
    assert.equal(upload.size, size)
  })

  it('should not pass needsCompletion to the hook once the upload is finished', async () => {
    const spy = sinon.stub()
    const handler = new PatchHandler(store, {
      path,
      onUploadFinish: spy,
      locker: new MemoryLocker(),
    })
    req.headers.set('upload-offset', '4')
    req.headers.set('content-type', 'application/offset+octet-stream')
    store.getUpload.resolves(
      new Upload({id: '1234', offset: 4, size: 4, needsCompletion: true})
    )
    store.write.resolves(4)

    await handler.send(req, context)
    assert.equal(spy.args[0][1].needsCompletion, false)
  })

  describe('send()', () => {
    it('should 404 urls without a path', () => {
      req = new Request(`https://example.com${path}/`, {
        method: 'PATCH',
        headers: new Headers(),
        duplex: 'half',
      })
      return assert.rejects(() => handler.send(req, context), {status_code: 404})
    })

    it('should 403 if the offset is omitted', () => {
      req.headers.set('content-type', 'application/offset+octet-stream')
      req = new Request(`https://example.com${path}/file`, {
        method: 'PATCH',
        headers: new Headers(),
        duplex: 'half',
      })
      return assert.rejects(() => handler.send(req, context), {status_code: 403})
    })

    it('should 403 the content-type is omitted', () => {
      req.headers.set('upload-offset', '0')
      req = new Request(`https://example.com${path}/file`, {
        method: 'PATCH',
        headers: new Headers(),
        duplex: 'half',
      })
      return assert.rejects(() => handler.send(req, context), {status_code: 403})
    })

    it('should declare upload-length once it is send', async () => {
      const req = new Request(`https://example.com${path}/file`, {
        method: 'PATCH',
        headers: new Headers({
          'Content-Length': '10',
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '0',
          'Upload-Length': '10',
        }),
        duplex: 'half',
        body: new ArrayBuffer(10),
      })

      store.hasExtension.withArgs('creation-defer-length').returns(true)
      store.getUpload.resolves(new Upload({id: '1234', offset: 0}))
      store.write.resolves(5)
      store.declareUploadLength.resolves()

      await handler.send(req, context)

      assert.equal(store.declareUploadLength.calledOnceWith('file', 10), true)
    })

    for (const {offset, length, body} of [
      {offset: 4, length: 6, body: 10},
      {offset: 0, length: 0, body: 1},
    ]) {
      it(`rejects a body exceeding the declared length ${length} at offset ${offset}`, async () => {
        const request = new Request(`https://example.com${path}/file`, {
          method: 'PATCH',
          headers: {
            'Content-Length': String(body),
            'Content-Type': 'application/offset+octet-stream',
            'Upload-Offset': String(offset),
            'Upload-Length': String(length),
          },
          duplex: 'half',
          body: new ArrayBuffer(body),
        })
        store.hasExtension.withArgs('creation-defer-length').returns(true)
        const upload = new Upload({id: 'file', offset})
        store.getUpload.resolves(upload)

        await assert.rejects(handler.send(request, context), {
          status_code: 413,
          body: "upload's size exceeded\n",
        })
        assert.equal(store.declareUploadLength.called, false)
        assert.equal(store.write.called, false)
        assert.equal(upload.size, undefined)
      })
    }

    it('accepts a zero-length declaration with an empty body', async () => {
      const request = new Request(`https://example.com${path}/file`, {
        method: 'PATCH',
        headers: {
          'Content-Length': '0',
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '0',
          'Upload-Length': '0',
        },
        duplex: 'half',
        body: new ArrayBuffer(0),
      })
      store.hasExtension.withArgs('creation-defer-length').returns(true)
      store.getUpload.resolves(new Upload({id: 'file', offset: 0}))
      store.write.resolves(0)

      const response = await handler.send(request, context)
      assert.equal(response.status, 204)
      assert.equal(store.declareUploadLength.calledOnceWith('file', 0), true)
    })

    it('does not declare the current offset as length if the request stops before its end', async () => {
      const req = new Request(`https://example.com${path}/1234`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '5',
          'Upload-Length': '5',
        },
        duplex: 'half',
        body: new ReadableStream(
          {
            pull() {
              context.abort()
              return new Promise(() => {})
            },
          },
          // Only pull once the handler reads the body.
          {highWaterMark: 0}
        ),
      })
      store.hasExtension.withArgs('creation-defer-length').returns(true)
      store.getUpload.resolves(new Upload({id: '1234', offset: 5}))

      await assert.rejects(() => handler.send(req, context), {status_code: 400})
      assert.equal(store.declareUploadLength.called, false)
      assert.equal(store.write.called, false)
    })

    describe('when the declared length is the current offset', () => {
      const request = (chunks: string[], headers = {}) =>
        new Request(`https://example.com${path}/1234`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/offset+octet-stream',
            'Upload-Offset': '5',
            'Upload-Length': '5',
            ...headers,
          },
          duplex: 'half',
          body: ReadableStream.from(chunks.map((chunk) => Buffer.from(chunk))),
        } as RequestInit)

      beforeEach(() => {
        store.hasExtension.withArgs('creation-defer-length').returns(true)
        store.getUpload.resolves(new Upload({id: '1234', offset: 5}))
        store.write.resolves(5)
      })

      it('finishes the upload if it is cancelled after the end of the request', async () => {
        const onUploadFinish = sinon.stub().resolves()
        const handler = new PatchHandler(store, {
          path,
          onUploadFinish,
          locker: new MemoryLocker(),
        })
        store.declareUploadLength.callsFake(async () => context.abort())

        const res = await handler.send(request(['']), context)
        assert.equal(res.status, 204)
        assert.equal(store.write.callCount, 1)
        assert.equal(onUploadFinish.callCount, 1)
      })

      it('finishes the upload if it is cancelled right after the end of the request', async () => {
        const req = new Request(`https://example.com${path}/1234`, {
          method: 'PATCH',
          headers: request([]).headers,
          duplex: 'half',
          body: new ReadableStream(
            {
              async pull(controller) {
                await new Promise(setImmediate)
                controller.close()
                context.abort()
              },
            },
            {highWaterMark: 0}
          ),
        } as RequestInit)
        const res = await handler.send(req, context)
        assert.equal(res.status, 204)
        assert.equal(store.declareUploadLength.calledOnceWith('1234', 5), true)
      })

      it('rejects text chunks', async () => {
        const req = request([])
        const body = ReadableStream.from(['', 'AB'])
        Object.defineProperty(req, 'body', {value: body})
        await assert.rejects(() => handler.send(req, context), {status_code: 413})
        assert.equal(store.declareUploadLength.called, false)
      })

      it('rejects data if the Content-Length is invalid', async () => {
        const req = request(['AB'], {'Content-Length': 'unknown'})
        await assert.rejects(() => handler.send(req, context), {status_code: 413})
        assert.equal(store.declareUploadLength.called, false)
        assert.equal(store.write.called, false)
      })
    })

    it('should 400 if upload-length is already set', () => {
      const req = new Request(`https://example.com${path}/file`, {
        method: 'PATCH',
        headers: new Headers({
          'Content-Length': '10',
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '0',
          'Upload-Length': '10',
        }),
        duplex: 'half',
        body: new ArrayBuffer(10),
      })

      store.getUpload.resolves(new Upload({id: '1234', offset: 0, size: 20}))
      store.hasExtension.withArgs('creation-defer-length').returns(true)

      return assert.rejects(() => handler.send(req, context), {status_code: 400})
    })

    it('should not mistake 1e+21 for the upload-length 1', () => {
      const req = new Request(`https://example.com${path}/file`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '0',
          'Upload-Length': '1e+21',
        },
        duplex: 'half',
        body: new ArrayBuffer(1),
      })
      store.getUpload.resolves(new Upload({id: 'file', offset: 0, size: 1}))
      store.hasExtension.withArgs('creation-defer-length').returns(true)

      return assert.rejects(() => handler.send(req, context), {status_code: 400})
    })

    it('should accept the same upload-length again without declaring it again', async () => {
      const req = new Request(`https://example.com${path}/file`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '0',
          'Upload-Length': '10',
        },
        duplex: 'half',
        body: new ArrayBuffer(10),
      })
      store.getUpload.resolves(new Upload({id: 'file', offset: 0, size: 10}))
      store.hasExtension.withArgs('creation-defer-length').returns(true)
      store.write.resolves(10)

      const res = await handler.send(req, context)
      assert.equal(res.status, 204)
      assert.equal(store.declareUploadLength.called, false)
      assert.equal(store.write.callCount, 1)
    })

    it('must return a promise if the headers validate', () => {
      const req = new Request(`https://example.com${path}/1234`, {
        method: 'PATCH',
        headers: new Headers({
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '0',
          'Upload-Length': '512',
        }),
        duplex: 'half',
        body: new ArrayBuffer(512),
      })
      // eslint-disable-next-line new-cap
      handler.send(req, context).should.be.a.Promise()
    })

    it('must 409 if the offset does not match', () => {
      const req = new Request(`https://example.com${path}/1234`, {
        method: 'PATCH',
        headers: new Headers({
          'Content-Type': 'application/offset+octet-stream',
          'Upload-Offset': '10',
          'Upload-Length': '512',
        }),
        duplex: 'half',
        body: new ArrayBuffer(512),
      })

      store.getUpload.resolves(new Upload({id: '1234', offset: 0, size: 512}))
      store.hasExtension.withArgs('creation-defer-length').returns(true)

      return assert.rejects(() => handler.send(req, context), {status_code: 409})
    })

    it('must acknowledge successful PATCH requests with the 204', async () => {
      req.headers.set('upload-offset', '0')
      req.headers.set('content-type', 'application/offset+octet-stream')

      store.getUpload.resolves(new Upload({id: '1234', offset: 0, size: 1024}))
      store.write.resolves(10)

      const res = await handler.send(req, context)

      assert.equal(res.headers.get('upload-offset'), '10')
      assert.equal(res.headers.has('Content-Length'), false)
      assert.equal(res.status, 204)
    })
  })

  it('should throw max size exceeded error when upload-length is higher then the maxSize', async () => {
    const handler = new PatchHandler(store, {
      path,
      maxSize: 5,
      locker: new MemoryLocker(),
    })
    const req = new Request(`https://example.com${path}/file`, {
      method: 'PATCH',
      headers: new Headers({
        'Content-Length': '10',
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': '0',
        'Upload-Length': '10',
      }),
      duplex: 'half',
      body: new ArrayBuffer(10),
    })

    store.hasExtension.withArgs('creation-defer-length').returns(true)
    store.getUpload.resolves(new Upload({id: '1234', offset: 0}))
    store.write.resolves(5)
    store.declareUploadLength.resolves()

    try {
      await handler.send(req, context)
      throw new Error('failed test')
    } catch (e) {
      assert.equal('body' in e, true)
      assert.equal('status_code' in e, true)
      assert.equal(e.body, 'Maximum size exceeded\n')
      assert.equal(e.status_code, 413)
    }
  })

  it('should throw max size exceeded error when the request body is bigger then the maxSize', async () => {
    const handler = new PatchHandler(store, {
      path,
      maxSize: 5,
      locker: new MemoryLocker(),
    })
    const req = new Request(`https://example.com${path}/1234`, {
      method: 'PATCH',
      headers: new Headers({
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': '0',
        'Upload-Length': '30',
      }),
      duplex: 'half',
      body: Buffer.alloc(30),
    })

    store.hasExtension.withArgs('creation-defer-length').returns(true)
    store.getUpload.resolves(new Upload({id: '1234', offset: 0}))
    store.declareUploadLength.resolves()

    try {
      await handler.send(req, context)
      throw new Error('failed test')
    } catch (e) {
      assert.equal(e.message !== 'failed test', true, 'failed test')
      assert.equal('body' in e, true)
      assert.equal('status_code' in e, true)
      assert.equal(e.body, 'Maximum size exceeded\n')
      assert.equal(e.status_code, 413)
      assert.equal(context.signal.aborted, true)
    }
  })

  it('should gracefully terminate request stream when context is cancelled', async () => {
    const handler = new PatchHandler(store, {path, locker: new MemoryLocker()})
    const bodyStream = new PassThrough() // 20kb buffer
    const req = new Request(`https://example.com${path}/1234`, {
      method: 'PATCH',
      headers: new Headers({
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Offset': '0',
      }),
      duplex: 'half',
      body: bodyStream,
    })

    context = createContext()

    let accumulatedBuffer: Buffer = Buffer.alloc(0)

    store.getUpload.resolves(new Upload({id: '1234', offset: 0}))
    store.write.callsFake(async (readable: http.IncomingMessage | stream.Readable) => {
      const writeStream = new stream.PassThrough()
      const chunks: Buffer[] = []

      writeStream.on('data', (chunk) => {
        chunks.push(chunk) // Accumulate chunks in the outer buffer
      })

      await streamP.pipeline(readable, writeStream)

      accumulatedBuffer = Buffer.concat([accumulatedBuffer, ...chunks])

      return writeStream.readableLength
    })
    store.declareUploadLength.resolves()

    await new Promise((resolve, reject) => {
      handler.send(req, context).then(resolve).catch(reject)

      // sends the first 20kb
      bodyStream.write(Buffer.alloc(1024 * 20))

      // write 15kb
      bodyStream.write(Buffer.alloc(1024 * 15))

      // simulate that the request was cancelled
      setTimeout(() => {
        context.abort()
      }, 200)
    })

    // We expect that all the data was written to the store, 35kb
    assert.equal(accumulatedBuffer.byteLength, 35 * 1024)
    bodyStream.end()
  })
})
