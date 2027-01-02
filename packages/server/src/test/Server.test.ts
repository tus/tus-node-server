import 'should'

import {strict as assert} from 'node:assert'
import {once} from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import type {AddressInfo} from 'node:net'
import path from 'node:path'
import {Readable} from 'node:stream'
import {setTimeout as sleep} from 'node:timers/promises'
import {FileStore} from '@tus/file-store'
import {MemoryLocker, Server, type ServerOptions} from '@tus/server'
import {DataStore, ERRORS, EVENTS, Metadata, TUS_RESUMABLE, Upload} from '@tus/utils'
import httpMocks from 'node-mocks-http'
import sinon from 'sinon'
import type {ServerRequest} from 'srvx'
import {NodeRequest, sendNodeResponse} from 'srvx/node'
import request from 'supertest'
import Throttle from 'throttle'

// Test server crashes on http://{some-ip} so we remove the protocol...
const removeProtocol = (location: string) => location.slice(6)
const directory = path.resolve(import.meta.dirname, 'output', 'server')

const stubWriteUntilEnd = (datastore: DataStore) => {
  let resume!: () => void
  const started = new Promise<void>((resolve) => {
    resume = resolve
  })
  const write = sinon
    .stub(datastore, 'write')
    .callsFake(async (readable, _id, offset) => {
      for await (const chunk of readable) {
        offset += (chunk as Buffer).byteLength
        resume()
      }
      return offset
    })
  return {started, write}
}

describe('Server', () => {
  before(async () => {
    await fs.mkdir(directory, {recursive: true})
  })
  after(async () => {
    await fs.rm(directory, {force: true, recursive: true})
  })

  describe('instantiation', () => {
    it('constructor must require options', () => {
      assert.throws(() => {
        // @ts-expect-error missing argument
        new Server()
      }, Error)
      assert.throws(() => {
        // @ts-expect-error missing argument
        new Server({})
      }, Error)
    })

    it('should accept valid options', () => {
      assert.doesNotThrow(() => {
        new Server({path: '/files', datastore: new DataStore()})
      })
      assert.doesNotThrow(() => {
        new Server({
          path: '/files',
          datastore: new DataStore(),
          namingFunction() {
            return '1234'
          },
        })
      })
    })

    it('should throw on invalid namingFunction', () => {
      assert.throws(() => {
        new Server({
          path: '/files',
          // @ts-expect-error invalid argument
          namingFunction: '1234',
          datastore: new DataStore(),
        })
      }, Error)
    })

    it('setting the DataStore should attach handlers', (done) => {
      const server = new Server({path: '/files', datastore: new DataStore()})
      server.handlers.should.have.property('HEAD')
      server.handlers.should.have.property('OPTIONS')
      server.handlers.should.have.property('POST')
      server.handlers.should.have.property('PATCH')
      server.handlers.should.have.property('DELETE')
      done()
    })
  })

  describe('listen', () => {
    let server: InstanceType<typeof Server>

    before(() => {
      server = new Server({path: '/test/output', datastore: new DataStore()})
    })

    it('should create an instance of http.Server', (done) => {
      const new_server = server.listen()
      assert.equal(new_server instanceof http.Server, true)
      new_server.close()
      done()
    })
  })

  describe('get', () => {
    let server: InstanceType<typeof Server>
    let listener: http.Server

    before(() => {
      server = new Server({path: '/test/output', datastore: new DataStore()})
      server.get('/some_url', (_req) => {
        return new Response('Hello world!\n', {status: 200})
      })
      listener = server.listen()
    })

    after(() => {
      listener.close()
    })

    it('should respond to user implemented GET requests', (done) => {
      request(listener).get('/some_url').expect(200, 'Hello world!\n', done)
    })

    it('should 404 non-user implemented GET requests', (done) => {
      request(listener).get('/not_here').expect(404, done)
    })
  })

  describe('handle', () => {
    let server: InstanceType<typeof Server>
    let listener: http.Server

    before(() => {
      server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
      })
      listener = server.listen()
    })

    after(async () => {
      listener.close()
    })

    it('should 412 !OPTIONS requests without the Tus header', (done) => {
      request(listener).post('/').expect(412, 'Tus-Resumable Required\n', done)
    })

    it('responds with a 500 if Node.js refuses a header', async () => {
      const server = new Server({path: '/files', datastore: new DataStore()})
      const cancel = sinon.spy()
      // `Headers` accepts this character, but `http.ServerResponse` does not.
      server.get('/files/invalid', async () => {
        const headers = {'X-First': '1', 'X-Name': 'a\x7fb'}
        return new Response(new ReadableStream({cancel}, {highWaterMark: 0}), {headers})
      })
      server.get('/files/failed', async () => {
        const start = (c: ReadableStreamDefaultController) => c.error(new Error('failed'))
        return new Response(new ReadableStream({start}), {headers: {'X-Name': 'a\x7fb'}})
      })
      const httpServer = http
        .createServer((req, res) => {
          res.setHeader('X-Before', '1')
          server.handle(req, res)
        })
        .listen(0, '127.0.0.1')
      try {
        await request(httpServer).get('/files/failed').expect(500)
        const response = await request(httpServer).get('/files/invalid').expect(500)
        assert.equal(response.headers['x-first'], undefined)
        assert.equal(response.headers['x-before'], '1')
        assert.equal(cancel.callCount, 1)
      } finally {
        httpServer.close()
      }
    })

    it('keeps CORS and Tus-Resumable headers if Node.js refuses a PATCH response header', async () => {
      const origin = 'https://app.example.com'
      const hookServer = new Server({
        path: '/files',
        datastore: new FileStore({directory}),
        allowedOrigins: [origin],
        allowedCredentials: true,
        onUploadFinish: async () => ({
          headers: {'X-Bad': 'a\x7fb'},
        }),
      })
      const httpServer = hookServer.listen(0, '127.0.0.1')
      try {
        const created = await request(httpServer)
          .post('/files')
          .set('Origin', origin)
          .set('Tus-Resumable', TUS_RESUMABLE)
          .set('Upload-Length', '5')
          .expect(201)
        const locPath = new URL(created.headers.location).pathname

        const res = await request(httpServer)
          .patch(locPath)
          .set('Origin', origin)
          .set('Tus-Resumable', TUS_RESUMABLE)
          .set('Upload-Offset', '0')
          .set('Content-Type', 'application/offset+octet-stream')
          .send('hello')
          .expect(500)

        assert.equal(res.headers['tus-resumable'], TUS_RESUMABLE)
        assert.equal(res.headers['access-control-allow-origin'], origin)
        assert.equal(res.headers['access-control-allow-credentials'], 'true')
        assert.ok(res.headers['access-control-expose-headers'])
        assert.equal(res.headers['x-bad'], undefined)
      } finally {
        httpServer.close()
      }
    })

    it('keeps a HEAD error out of caches if Node.js refuses a response header', async () => {
      const datastore = new DataStore()
      sinon
        .stub(datastore, 'getUpload')
        .resolves(new Upload({id: '1', offset: 5, size: 5, needsCompletion: true}))
      sinon.stub(datastore, 'write').resolves(5)
      const httpServer = new Server({
        path: '/files',
        datastore,
        onUploadFinish: async () => ({headers: {'X-Bad': 'a\x7fb'}}),
        onResponseError: () => ({status_code: 404, body: 'gone'}),
      }).listen(0, '127.0.0.1')
      try {
        const res = await request(httpServer)
          .head('/files/1')
          .set('Tus-Resumable', TUS_RESUMABLE)
          .expect(404)
        assert.equal(res.headers['cache-control'], 'no-store')
      } finally {
        httpServer.close()
      }
    })

    it('calls onResponseError if Node.js refuses a response header', async () => {
      const seenErrors: unknown[] = []
      const hookServer = new Server({
        path: '/files',
        datastore: new DataStore(),
        onResponseError: async (_req, err) => {
          seenErrors.push(err)
          return {status_code: 502, body: 'invalid header mapped\n'}
        },
      })
      hookServer.get('/files/bad-header', async () => {
        return new Response('ok', {headers: {'X-Name': 'a\x7fb'}})
      })
      const httpServer = hookServer.listen(0, '127.0.0.1')
      try {
        await request(httpServer)
          .get('/files/bad-header')
          .expect(502, 'invalid header mapped\n')
        assert.equal(seenErrors.length, 1)
        assert.ok(seenErrors[0] instanceof Error)
      } finally {
        httpServer.close()
      }
    })

    it('keeps response headers behind middleware that wraps writeHead', async () => {
      server.get('/cookies', () => {
        const headers = new Headers({Location: '/somewhere'})
        headers.append('Set-Cookie', 'a=1')
        headers.append('Set-Cookie', 'b=2')
        return new Response('ok', {headers})
      })
      const app = http.createServer((req, res) => {
        // Same array handling as on-headers < 1.1.0, which Next.js bundles.
        const writeHead = res.writeHead.bind(res)
        res.writeHead = (status: number, _reason?: unknown, headers?: unknown) => {
          for (const [name, value] of headers as [string, string][]) {
            res.setHeader(name, value)
          }
          return writeHead(status)
        }
        server.handle(req, res).catch((error) => res.destroy(error))
      })

      const res = await request(app).get('/cookies').expect(200, 'ok')
      assert.equal(res.headers.location, '/somewhere')
      assert.deepEqual(res.headers['set-cookie'], ['a=1', 'b=2'])
    })

    it('should 412 !OPTIONS requests with an unsupported version', async () => {
      const {headers} = await request(listener)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '5')
        .expect(201)
      const file = new URL(headers.location, 'http://localhost').pathname
      const onIncomingRequest = sinon.stub().resolves()
      server.options.onIncomingRequest = onIncomingRequest

      try {
        const requests = [
          request(listener).post(server.options.path).set('Upload-Length', '5'),
          // The version decides the status if other headers are invalid too.
          request(listener).post(server.options.path).set('Upload-Length', '-3'),
          request(listener)
            .patch(file)
            .set('Upload-Offset', '0')
            .set('Content-Type', 'application/offset+octet-stream')
            .send('hello'),
          request(listener).head(file),
          request(listener).delete(file),
        ]
        for (const req of requests) {
          const res = await req.set('Tus-Resumable', '0.0.1')
          assert.equal(res.status, 412)
          assert.equal(res.headers['tus-version'], '1.0.0')
          assert.match(res.headers['access-control-expose-headers'], /Tus-Version/)
        }
        assert.equal(onIncomingRequest.callCount, 0)
      } finally {
        server.options.onIncomingRequest = undefined
      }

      await request(listener)
        .head(file)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .expect(200)
        .expect('Upload-Offset', '0')
    })

    it('should include CORS headers on 412 and validation 400 responses', async () => {
      const origin = 'https://app.example.com'
      const corsServer = new Server({
        path: '/files',
        datastore: new DataStore(),
        allowedOrigins: [origin],
        allowedCredentials: true,
      })

      const precondition = await corsServer.handleWeb(
        new Request('http://localhost/files', {
          method: 'POST',
          headers: {Origin: origin},
        })
      )
      assert.equal(precondition.status, 412)
      assert.equal(precondition.headers.get('Access-Control-Allow-Origin'), origin)
      assert.equal(precondition.headers.get('Access-Control-Allow-Credentials'), 'true')
      assert.ok(precondition.headers.get('Access-Control-Expose-Headers'))

      const invalid = await corsServer.handleWeb(
        new Request('http://localhost/files', {
          method: 'POST',
          headers: {
            Origin: origin,
            'Tus-Resumable': TUS_RESUMABLE,
            'Upload-Length': '-3',
          },
        })
      )
      assert.equal(invalid.status, 400)
      assert.equal(invalid.headers.get('Access-Control-Allow-Origin'), origin)
      assert.equal(invalid.headers.get('Access-Control-Allow-Credentials'), 'true')
      assert.ok(invalid.headers.get('Access-Control-Expose-Headers'))
    })

    it('should reject encoded path traversal IDs', async () => {
      const outsidePath = path.resolve(directory, '..', 'outside-victim')
      await fs.writeFile(outsidePath, 'keep me')

      try {
        const response = await server.handleWeb(
          new Request('http://localhost/test/output/..%2Foutside-victim', {
            method: 'DELETE',
            headers: {'Tus-Resumable': TUS_RESUMABLE},
          })
        )
        assert.equal(response.status, 404)
        assert.equal(await fs.readFile(outsidePath, 'utf8'), 'keep me')
      } finally {
        await fs.rm(outsidePath, {force: true})
      }
    })

    it('should not expose handleWeb request body errors', async () => {
      const datastore = new DataStore()
      sinon
        .stub(datastore, 'getUpload')
        .resolves(new Upload({id: 'stream-error', offset: 0, size: 10}))
      const {started} = stubWriteUntilEnd(datastore)

      let controller!: ReadableStreamDefaultController<Uint8Array>
      const response = new Server({path: '/files', datastore}).handleWeb(
        new Request('http://localhost/files/stream-error', {
          method: 'PATCH',
          headers: {
            'Content-Length': '10',
            'Content-Type': 'application/offset+octet-stream',
            'Tus-Resumable': TUS_RESUMABLE,
            'Upload-Offset': '0',
          },
          duplex: 'half',
          body: new ReadableStream<Uint8Array>({
            start(streamController) {
              controller = streamController
            },
          }),
        })
      )

      controller.enqueue(Buffer.from('chunk'))
      await started
      controller.error(new Error('private runtime body failure'))

      const res = await response
      assert.equal(res.status, ERRORS.ABORTED.status_code)
      assert.equal(await res.text(), ERRORS.ABORTED.body)
    })

    it('should stop and release the lock when the signal of a handleWeb request aborts', async () => {
      const datastore = new DataStore()
      sinon
        .stub(datastore, 'getUpload')
        .resolves(new Upload({id: 'web-abort', offset: 0, size: 10}))
      const {started} = stubWriteUntilEnd(datastore)
      const locker = new MemoryLocker()
      const client = new AbortController()
      const cancel = sinon.spy()

      const response = new Server({path: '/files', datastore, locker}).handleWeb(
        new Request('http://localhost/files/web-abort', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/offset+octet-stream',
            'Tus-Resumable': TUS_RESUMABLE,
            'Upload-Offset': '0',
          },
          duplex: 'half',
          // The body never ends, like the one of a client that is gone.
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Buffer.from('chunk'))
            },
            cancel,
          }),
          signal: client.signal,
        })
      )
      await started
      assert.equal(locker.locks.size, 1)
      client.abort()

      const res = await Promise.race([response, sleep(1000)])
      assert.ok(res, 'the request should not wait for the rest of the body')
      assert.equal(res.headers.get('Upload-Offset'), '5')
      assert.equal(locker.locks.size, 0)
      assert.equal(cancel.calledOnce, true)
    })

    it('should cancel the body of an aborted handleWeb request that is not valid', async () => {
      const cancel = sinon.spy()
      const response = await new Server({
        path: '/files',
        datastore: new FileStore({directory}),
      }).handleWeb(
        new Request('http://localhost/files/1', {
          method: 'PATCH',
          duplex: 'half',
          body: new ReadableStream({cancel}),
          signal: AbortSignal.abort(),
        })
      )
      assert.equal(response.status, 412)
      assert.equal(cancel.calledOnce, true)
    })

    for (const moment of ['before the lock', 'before the write']) {
      it(`should cancel the body of a handleWeb request that is aborted ${moment}`, async () => {
        const client = new AbortController()
        const cancel = sinon.spy()
        const server = new Server({
          path: '/files',
          datastore: new FileStore({directory}),
          onUploadCreate: async () => {
            if (moment === 'before the lock') client.abort()
            return {}
          },
        })
        server.on(EVENTS.POST_CREATE, () => client.abort())
        await server.handleWeb(
          new Request('http://localhost/files', {
            method: 'POST',
            headers: {
              'Tus-Resumable': TUS_RESUMABLE,
              'Upload-Length': '10',
              'Content-Type': 'application/offset+octet-stream',
            },
            duplex: 'half',
            body: new ReadableStream({cancel}),
            signal: client.signal,
          })
        )
        assert.equal(cancel.calledOnce, true)
      })
    }

    it('should not take a lock for a handleWeb request that was aborted before', async () => {
      const datastore = new DataStore()
      const remove = sinon.spy(datastore, 'remove')
      const response = await new Server({path: '/files', datastore}).handleWeb(
        new Request('http://localhost/files/web-aborted', {
          method: 'DELETE',
          headers: {'Tus-Resumable': TUS_RESUMABLE},
          signal: AbortSignal.abort(),
        })
      )

      assert.equal(response.status, ERRORS.ERR_LOCK_TIMEOUT.status_code)
      assert.equal(remove.called, false)
    })

    it('should gracefully finish a partial write when a Node client disconnects', async () => {
      const datastore = new DataStore()
      sinon
        .stub(datastore, 'getUpload')
        .resolves(new Upload({id: '1234', offset: 0, size: 2}))
      const {started, write} = stubWriteUntilEnd(datastore)

      const s = new Server({path: '/files', datastore}).listen()
      if (!s.listening) {
        await once(s, 'listening')
      }

      const req = http.request({
        hostname: '127.0.0.1',
        port: (s.address() as AddressInfo).port,
        path: '/files/1234',
        method: 'PATCH',
        headers: {
          'Content-Length': '2',
          'Content-Type': 'application/offset+octet-stream',
          'Tus-Resumable': TUS_RESUMABLE,
          'Upload-Offset': '0',
        },
      })
      req.on('error', () => {})

      try {
        req.write('x')
        await started
        req.destroy()
        assert.equal(await write.firstCall.returnValue, 1)
      } finally {
        s.close()
      }
    })

    it('OPTIONS should return configuration', (done) => {
      request(listener)
        .options('/')
        .expect(204, '', (err, res) => {
          res.headers.should.have.property('access-control-allow-methods')
          res.headers.should.have.property('access-control-allow-headers')
          res.headers.should.have.property('access-control-max-age')
          res.headers.should.have.property('tus-resumable')
          res.headers['tus-resumable'].should.equal(TUS_RESUMABLE)
          done(err)
        })
    })

    it('OPTIONS should return returns custom headers in Access-Control-Allow-Headers', (done) => {
      server.options.allowedHeaders = ['Custom-Header']

      request(listener)
        .options('/')
        .expect(204, '', (err, res) => {
          res.headers.should.have.property('access-control-allow-headers')
          res.headers['access-control-allow-headers'].should.containEql('Custom-Header')
          server.options.allowedHeaders = []
          done(err)
        })
    })

    it('OPTIONS should return returns custom headers in Access-Control-Expose-Headers', (done) => {
      server.options.exposedHeaders = ['Custom-Header']

      request(listener)
        .options('/')
        .expect(204, '', (err, res) => {
          res.headers.should.have.property('access-control-expose-headers')
          res.headers['access-control-expose-headers'].should.containEql('Custom-Header')
          server.options.exposedHeaders = []
          done(err)
        })
    })

    it('OPTIONS should return returns custom headers in Access-Control-Allow-Credentials', (done) => {
      server.options.allowedCredentials = true

      request(listener)
        .options('/')
        .expect(204, '', (err, res) => {
          res.headers.should.have.property('access-control-allow-credentials')
          res.headers['access-control-allow-credentials'].should.containEql('true')
          server.options.allowedCredentials = undefined
          done(err)
        })
    })

    it('HEAD should 404 non files', (done) => {
      request(listener)
        .head('/')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .expect(404, {}, done)
    })

    it('HEAD should prevent caching of 404 and 410 responses', async () => {
      const datastore = new FileStore({directory, expirationPeriodInMilliseconds: 1})
      const expiringListener = new Server({path: '/files', datastore}).listen()
      const {id} = await datastore.create(
        new Upload({
          id: 'expired',
          offset: 0,
          size: 5,
          creation_date: new Date(0).toISOString(),
        })
      )

      try {
        await request(expiringListener)
          .head('/files/unknown')
          .set('Tus-Resumable', TUS_RESUMABLE)
          .expect(404)
          .expect('Cache-Control', 'no-store')
        await request(expiringListener)
          .head(`/files/${id}`)
          .set('Tus-Resumable', TUS_RESUMABLE)
          .expect(410)
          .expect('Cache-Control', 'no-store')
      } finally {
        expiringListener.close()
      }
    })

    it('HEAD error responses in handleWeb should have a null body', async () => {
      const datastore = new DataStore()
      sinon
        .stub(datastore, 'getUpload')
        .resolves(new Upload({id: '1234', offset: 5, size: 5, needsCompletion: true}))
      sinon.stub(datastore, 'write').resolves(5)
      const onResponseError = sinon.stub().resolves({status_code: 422, body: 'invalid'})
      const headServer = new Server({
        path: '/files',
        datastore,
        onUploadFinish: async () => {
          throw {status_code: 422, body: 'invalid'}
        },
        onResponseError,
      })

      const hookFail = await headServer.handleWeb(
        new Request('http://localhost/files/1234', {
          method: 'HEAD',
          headers: {'Tus-Resumable': TUS_RESUMABLE},
        })
      )
      assert.equal(hookFail.status, 422)
      assert.equal(hookFail.headers.get('Tus-Resumable'), TUS_RESUMABLE)
      assert.equal(hookFail.headers.get('Cache-Control'), 'no-store')
      assert.equal(hookFail.body, null)
      assert.equal(onResponseError.calledOnce, true)

      const missingHeader = await headServer.handleWeb(
        new Request('http://localhost/files/1234', {method: 'HEAD'})
      )
      assert.equal(missingHeader.status, 412)
      assert.equal(missingHeader.body, null)
    })

    it('POST should require Upload-Length header', (done) => {
      request(listener)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .expect(400, done)
    })

    it('POST should require non negative Upload-Length number', (done) => {
      request(listener)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '-3')
        .expect(400, 'Invalid upload-length\n', done)
    })

    it('POST should validate the metadata header', (done) => {
      request(listener)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Metadata', '')
        .expect(400, 'Invalid upload-metadata\n', done)
    })

    it('PATCH should 415 an unsupported Content-Type', (done) => {
      request(listener)
        .patch(`${server.options.path}/123`)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Offset', '0')
        .set('Content-Type', 'text/plain')
        .send('hello')
        .expect(415, 'Invalid content-type\n', done)
    })

    it('DELETE should return 404 when file does not exist', (done) => {
      request(server.listen())
        .delete(`${server.options.path}/123`)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .expect(404, 'The file for this url was not found\n', done)
    })

    it('DELETE should return 404 on invalid paths', (done) => {
      request(server.listen())
        .delete('/this/is/wrong/123')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .expect(404, 'The file for this url was not found\n', done)
    })

    it('DELETE should return 204 on proper deletion', (done) => {
      const s = server.listen()
      request(s)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '12345678')
        .then((res) => {
          request(s)
            .delete(removeProtocol(res.headers.location))
            .set('Tus-Resumable', TUS_RESUMABLE)
            .expect(204, done)
        })
    })

    it('POST should ignore invalid Content-Type header', (done) => {
      request(listener)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '300')
        .set('Upload-Metadata', 'is_confidential')
        .set('Content-Type', 'application/false')
        .expect(201, {}, (err, res) => {
          res.headers.should.have.property('location')
          done(err)
        })
    })

    it('should 404 other requests', (done) => {
      request(listener).get('/').set('Tus-Resumable', TUS_RESUMABLE).expect(404, {}, done)
    })

    it('should allow overriding the HTTP method', async () => {
      const {headers} = await request(listener)
        .post('/test/output')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '5')
        .expect(201)
      const path = new URL(headers.location, 'http://localhost').pathname

      await request(listener)
        .post(path)
        .set('X-HTTP-Method-Override', 'PATCH')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Offset', '0')
        .set('Content-Type', 'application/offset+octet-stream')
        .send('hello')
        .expect(204)
        .expect('Upload-Offset', '5')

      await request(listener)
        .post(path)
        .set('X-HTTP-Method-Override', 'DELETE')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .expect(204)
      await request(listener).head(path).set('Tus-Resumable', TUS_RESUMABLE).expect(404)
    })

    it('should show the overriding HTTP method to hooks', async () => {
      const methods: string[] = []
      const hookServer = new Server({
        path: '/files',
        datastore: new FileStore({directory}),
        onIncomingRequest: async (req) => {
          methods.push(req.method, `copy ${req.clone().method}`)
        },
        onUploadFinish: async (req) => {
          methods.push(`finish ${req.method}`)
          return {}
        },
      })
      const send = (url: string, headers: Record<string, string>, body?: string) =>
        hookServer.handleWeb(
          new Request(url, {
            method: 'POST',
            headers: {'Tus-Resumable': TUS_RESUMABLE, ...headers},
            body,
          })
        )

      const created = await send('http://localhost/files', {'Upload-Defer-Length': '1'})
      assert.equal(created.status, 201)
      const patched = await send(
        created.headers.get('Location') as string,
        {
          'X-HTTP-Method-Override': 'PATCH',
          'Upload-Offset': '0',
          'Upload-Length': '5',
          'Content-Type': 'application/offset+octet-stream',
        },
        'hello'
      )
      assert.equal(patched.status, 204)
      assert.equal(patched.headers.get('Upload-Offset'), '5')
      assert.deepEqual(methods, [
        'POST',
        'copy POST',
        'PATCH',
        'copy PATCH',
        'finish PATCH',
      ])
    })

    it('should keep the platform context when overriding the HTTP method', async () => {
      const seen: unknown[] = []
      const hookServer = new Server({
        path: '/files',
        datastore: new FileStore({directory}),
        onIncomingRequest: async (req) => {
          const platformReq = req as PlatformRequest
          platformReq.context = {user: 'changed'}
          seen.push(req.clone().method, platformReq.cookies, platformReq.context)
        },
      })
      // Like NextRequest, which has getters on its prototype
      class PlatformRequest extends Request {
        context = {user: 'original'}
        get cookies() {
          return this.headers.get('cookie')
        }
      }
      const req = new PlatformRequest('http://localhost/files/unknown', {
        method: 'POST',
        headers: {
          'Tus-Resumable': TUS_RESUMABLE,
          'X-HTTP-Method-Override': 'DELETE',
          cookie: 'a=b',
        },
      })

      const res = await hookServer.handleWeb(req)
      assert.equal(res.status, 404)
      assert.deepEqual(seen, ['DELETE', 'a=b', {user: 'changed'}])
    })

    it('should allow cloning a proxied request when overriding the HTTP method', async () => {
      const seen: unknown[] = []
      const hookServer = new Server({
        path: '/files',
        datastore: new FileStore({directory}),
        onIncomingRequest: async (req) => {
          const clone = req.clone()
          seen.push(req.method, clone.method, clone.clone().method, await clone.text())
        },
      })
      // Like the App Router of Next.js
      const wrap = (req: Request): Request =>
        new Proxy(req, {
          get(target, name) {
            if (name === 'clone') return () => wrap(target.clone())
            const value = Reflect.get(target, name, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      const headers = {'Tus-Resumable': TUS_RESUMABLE}
      const created = await hookServer.handleWeb(
        wrap(
          new Request('http://localhost/files', {
            method: 'POST',
            headers: {...headers, 'Upload-Length': '5'},
          })
        )
      )

      const res = await hookServer.handleWeb(
        wrap(
          new Request(created.headers.get('Location') as string, {
            method: 'POST',
            headers: {
              ...headers,
              'X-HTTP-Method-Override': 'PATCH',
              'Upload-Offset': '0',
              'Content-Type': 'application/offset+octet-stream',
            },
            body: 'hello',
          })
        )
      )
      assert.equal(res.status, 204)
      assert.equal(res.headers.get('Upload-Offset'), '5')
      assert.deepEqual(seen.slice(4), ['PATCH', 'PATCH', 'PATCH', 'hello'])
    })

    it('should keep the connection usable after rejecting an overridden request', async () => {
      const agent = new http.Agent({keepAlive: true, maxSockets: 1})
      const httpServer = server.listen({host: '127.0.0.1', port: 0})
      await new Promise((resolve) => httpServer.once('listening', resolve))
      const {port} = httpServer.address() as AddressInfo
      const send = (method: string, headers: http.OutgoingHttpHeaders, body?: Buffer) =>
        new Promise<{status?: number; reused: boolean}>((resolve, reject) => {
          const req = http.request(
            {agent, host: '127.0.0.1', port, method, path: '/test/output/file', headers},
            (res) => {
              res.resume()
              res.on('end', () =>
                resolve({status: res.statusCode, reused: req.reusedSocket})
              )
            }
          )
          req.on('error', reject)
          req.end(body)
        })

      try {
        const rejected = await send(
          'POST',
          {
            'Tus-Resumable': TUS_RESUMABLE,
            'X-HTTP-Method-Override': 'PATCH',
            'Upload-Offset': '0',
            'Content-Type': 'text/plain',
          },
          Buffer.alloc(1024 * 1024)
        )
        assert.equal(rejected.status, 415)
        const next = await send('HEAD', {'Tus-Resumable': TUS_RESUMABLE})
        assert.deepEqual(next, {status: 404, reused: true})
      } finally {
        agent.destroy()
        httpServer.close()
      }
    })

    it('should override the HTTP method of a Node.js request that was already read', async () => {
      const seen: unknown[] = []
      const hookServer = new Server({
        path: '/files',
        datastore: new FileStore({directory}),
        onIncomingRequest: async (req) => {
          seen.push(
            req.method,
            req.clone().method,
            Boolean((req as ServerRequest).runtime?.node)
          )
        },
      })
      const httpServer = http.createServer(async (req, res) => {
        const webRequest = new NodeRequest({req, res})
        // This makes srvx create the underlying web request, with the original method.
        assert.equal(webRequest.bodyUsed, false)
        await sendNodeResponse(res, await hookServer.handleWeb(webRequest))
      })

      const {headers} = await request(httpServer)
        .post('/files')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '5')
        .expect(201)
      await request(httpServer)
        .post(new URL(headers.location, 'http://localhost').pathname)
        .set('X-HTTP-Method-Override', 'PATCH')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Offset', '0')
        .set('Content-Type', 'application/offset+octet-stream')
        .send('hello')
        .expect(204)
        .expect('Upload-Offset', '5')
      assert.deepEqual(seen, ['POST', 'POST', true, 'PATCH', 'PATCH', true])
    })

    it('should 404 an unknown overriding HTTP method', async () => {
      for (const method of ['TRACE', 'PATCH, PATCH', 'constructor']) {
        const headers = {'Tus-Resumable': TUS_RESUMABLE, 'X-HTTP-Method-Override': method}
        await request(listener).post('/test/output/file').set(headers).expect(404)
        const res = await server.handleWeb(
          new Request('http://localhost/test/output/file', {method: 'POST', headers})
        )
        assert.equal(res.status, 404)
      }
    })

    it('should read the body of a GET request that is overridden with PATCH', async () => {
      const {headers} = await request(listener)
        .post('/test/output')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '5')
        .expect(201)

      await request(listener)
        .get(new URL(headers.location, 'http://localhost').pathname)
        .set('X-HTTP-Method-Override', 'PATCH')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Offset', '0')
        .set('Content-Type', 'application/offset+octet-stream')
        .send('hello')
        .expect(204)
        .expect('Upload-Offset', '5')
    })

    it('should validate the request as the overriding HTTP method', async () => {
      await request(listener)
        .post('/test/output/file')
        .set('X-HTTP-Method-Override', 'PATCH')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Offset', '0')
        .set('Content-Type', 'text/plain')
        .send('hello')
        .expect(415, 'Invalid content-type\n')
    })

    it('should return a wildcard origin if allowedOrigins is undefined', async () => {
      const origin = 'vimeo.com'
      const defaultServer = new Server({
        path: '/files',
        datastore: new DataStore(),
        allowedCredentials: true,
      })
      const response = await defaultServer.handleWeb(
        new Request('http://localhost/files', {
          method: 'OPTIONS',
          headers: {Origin: origin},
        })
      )

      assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*')
      assert.equal(response.headers.get('Access-Control-Allow-Credentials'), 'true')
    })

    it('should allow overriding the HTTP origin only if match allowedOrigins', (done) => {
      const origin = 'vimeo.com'
      server.options.allowedOrigins = ['vimeo.com']
      request(listener)
        .options('/')
        .set('Origin', origin)
        .expect(204)
        .then((res) => {
          assert.equal(res.headers['access-control-allow-origin'], origin)
          done()
        })
        .catch(done)
    })

    it('should allow overriding the HTTP origin only if match allowedOrigins with multiple allowed domains', (done) => {
      const origin = 'vimeo.com'
      server.options.allowedOrigins = ['google.com', 'vimeo.com']
      request(listener)
        .options('/')
        .set('Origin', origin)
        .expect(204)
        .then((res) => {
          assert.equal(res.headers['access-control-allow-origin'], origin)
          done()
        })
        .catch(done)
    })

    it('should not allow overriding the HTTP origin if does not match allowedOrigins', (done) => {
      const origin = 'vimeo.com'
      server.options.allowedOrigins = ['google.com']
      request(listener)
        .options('/')
        .set('Origin', origin)
        .expect(204)
        .then((res) => {
          assert.equal(res.headers['access-control-allow-origin'], 'google.com')
          done()
        })
        .catch(done)
    })

    it('should return Access-Control-Allow-Origin if no origin header', (done) => {
      server.options.allowedOrigins = ['google.com']
      request(listener)
        .options('/')
        .expect(204)
        .then((res) => {
          assert.equal(res.headers['access-control-allow-origin'], 'google.com')
          done()
        })
        .catch(done)
    })

    it('should omit Access-Control-Allow-Origin if allowedOrigins is empty', (done) => {
      server.options.allowedOrigins = []
      request(listener)
        .options('/')
        .set('Origin', 'vimeo.com')
        .expect(204)
        .then((res) => {
          assert.equal(res.headers['access-control-allow-origin'], undefined)
          done()
        })
        .catch(done)
    })

    it('should support a function for dynamic allowedOrigins', async () => {
      const origin = 'https://tenant.example.com'
      const allowedOrigins = new Set<string>()
      const dynamicServer = new Server({
        path: '/files',
        datastore: new DataStore(),
        allowedOrigins: (requestOrigin) => allowedOrigins.has(requestOrigin),
      })

      const deniedResponse = await dynamicServer.handleWeb(
        new Request('http://localhost/files', {
          method: 'OPTIONS',
          headers: {Origin: origin},
        })
      )
      assert.equal(deniedResponse.headers.get('Access-Control-Allow-Origin'), null)

      allowedOrigins.add(origin)

      const allowedResponse = await dynamicServer.handleWeb(
        new Request('http://localhost/files', {
          method: 'OPTIONS',
          headers: {Origin: origin},
        })
      )
      assert.equal(allowedResponse.headers.get('Access-Control-Allow-Origin'), origin)
    })

    it('should not invoke handlers if onIncomingRequest throws', (done) => {
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        async onIncomingRequest() {
          throw {status_code: 403, body: 'Access denied'}
        },
      })
      request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '4')
        .set('Upload-Offset', '0')
        .set('Content-Type', 'application/offset+octet-stream')
        .send('test')
        .expect(403, 'Access denied', done)
    })

    it('can use namingFunction to create a nested directory structure', (done) => {
      const route = '/test/output'
      const server = new Server({
        path: route,
        datastore: new FileStore({directory}),
        namingFunction() {
          return 'foo/bar/id'
        },
        generateUrl(_, {proto, host, path, id}) {
          id = Buffer.from(id, 'utf-8').toString('base64url')
          return `${proto}://${host}${path}/${id}`
        },
        getFileIdFromRequest(_req, lastPath) {
          if (!lastPath) {
            return
          }

          return Buffer.from(lastPath, 'base64url').toString('utf-8')
        },
      })
      const length = Buffer.byteLength('test', 'utf8').toString()
      const s = server.listen()
      request(s)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', length)
        .then((res) => {
          request(s)
            .patch(removeProtocol(res.headers.location))
            .send('test')
            .set('Tus-Resumable', TUS_RESUMABLE)
            .set('Upload-Offset', '0')
            .set('Content-Type', 'application/offset+octet-stream')
            .expect(204, () => {
              s.close()
              done()
            })
        })
    })
  })

  describe('cleanUpExpiredUploads', () => {
    const expiration = 200

    const startPatch = async (options: Partial<ServerOptions>) => {
      const datastore = new FileStore({
        // Other tests leave uploads behind that cleanup would count.
        directory: await fs.mkdtemp(path.join(directory, 'expiration-')),
        expirationPeriodInMilliseconds: expiration,
      })
      const onUploadFinish = sinon.stub().resolves({})
      const server = new Server({
        path: '/test/output',
        datastore,
        onUploadFinish,
        ...options,
      })
      const upload = new Upload({id: 'expiring', size: 8, offset: 0})
      await datastore.create(upload)

      let body!: ReadableStreamDefaultController<Uint8Array>
      const write = sinon.spy(datastore, 'write')
      const patch = server.handleWeb(
        new Request(`http://localhost/test/output/${upload.id}`, {
          method: 'PATCH',
          headers: {
            'Tus-Resumable': TUS_RESUMABLE,
            'Upload-Offset': '0',
            'Content-Type': 'application/offset+octet-stream',
          },
          body: new ReadableStream({
            start(controller) {
              body = controller
            },
          }),
          duplex: 'half',
        } as RequestInit)
      )
      body.enqueue(Buffer.from('half'))
      // The upload expires while the PATCH is writing.
      await sleep(expiration + 50)
      assert.equal(write.calledOnce, true)

      return {server, datastore, upload, patch, body, onUploadFinish}
    }

    it('keeps an upload that a running PATCH finishes', async () => {
      const {server, datastore, upload, patch, body, onUploadFinish} = await startPatch(
        {}
      )

      const cleanup = server.cleanUpExpiredUploads()
      await sleep(50)
      body.enqueue(Buffer.from('half'))
      body.close()

      const response = await patch
      assert.equal(response.status, 204)
      assert.equal(response.headers.get('upload-offset'), '8')
      assert.equal(await cleanup, 0)
      assert.equal(onUploadFinish.calledOnce, true)
      assert.equal((await datastore.getUpload(upload.id)).offset, 8)
      await datastore.remove(upload.id)
    })

    it('stops a PATCH that does not finish in time before deleting its upload', async () => {
      const {server, datastore, upload, patch, onUploadFinish} = await startPatch({
        lockDrainTimeout: 50,
      })

      assert.equal(await server.cleanUpExpiredUploads(), 1)

      const response = await patch
      assert.equal(response.status, 410)
      assert.equal(response.headers.get('upload-offset'), null)
      assert.equal(onUploadFinish.called, false)
      await assert.rejects(datastore.getUpload(upload.id), {status_code: 404})
    })

    it('skips an upload that stays locked and deletes the others', async () => {
      const {server, datastore, upload, patch, body} = await startPatch({
        locker: Promise.resolve(new MemoryLocker({acquireLockTimeout: 50})),
      })
      const other = new Upload({
        id: `${upload.id}-other`,
        size: 8,
        offset: 0,
        creation_date: new Date(0).toISOString(),
      })
      await datastore.create(other)

      assert.equal(await server.cleanUpExpiredUploads(), 1)
      await assert.rejects(datastore.getUpload(other.id), {status_code: 404})

      body.enqueue(Buffer.from('half'))
      body.close()
      assert.equal((await patch).headers.get('upload-offset'), '8')
      assert.equal((await datastore.getUpload(upload.id)).offset, 8)
      await datastore.remove(upload.id)
    })

    it('supports stores that ignore the lock', async () => {
      class CustomStore extends DataStore {
        extensions = ['expiration']
        async deleteExpired() {
          return 3
        }
      }
      const server = new Server({path: '/test/output', datastore: new CustomStore()})

      assert.equal(await server.cleanUpExpiredUploads(), 3)
    })
  })

  describe('hooks', () => {
    let server: InstanceType<typeof Server>
    let listener: http.Server

    beforeEach(() => {
      server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
      })
      listener = server.listen()
    })

    afterEach(() => {
      listener.close()
    })

    it('should fire when an endpoint is created', (done) => {
      server.on(EVENTS.POST_CREATE, (_, upload, url) => {
        assert.ok(url)
        assert.equal(upload.size, 12_345_678)
        done()
      })
      request(listener)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '12345678')
        .end((err) => {
          if (err) {
            done(err)
          }
        })
    })

    it('should preserve custom request', (done) => {
      const userData = {username: 'admin'}
      const requestHeaders = {
        'Tus-Resumable': TUS_RESUMABLE,
        'Upload-Length': '12345678',
      }
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        async onIncomingRequest(req) {
          // @ts-expect-error fine
          if (req?.node?.req?.user?.username === 'admin') {
            done()
          } else {
            done(new Error('user data should be preserved in onIncomingRequest'))
          }
        },
      })

      // Simulate Express middleware by adding user property to request
      const req = httpMocks.createRequest({
        method: 'POST',
        url: server.options.path,
        headers: requestHeaders,
        rawHeaders: Object.entries(requestHeaders).flat(),
      })
      // Add custom property like Express middleware would
      req.user = userData
      const res = httpMocks.createResponse({req})

      server.handle(req, res)
    })

    it('should fire when a file is deleted', (done) => {
      server.on(EVENTS.POST_TERMINATE, (req, id) => {
        assert.ok(req)
        assert.ok(id)
        done()
      })
      request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '12345678')
        .then((res) => {
          request(server.listen())
            .delete(removeProtocol(res.headers.location))
            .set('Tus-Resumable', TUS_RESUMABLE)
            .end((err) => {
              if (err) {
                done(err)
              }
            })
        })
    })

    it('should receive throttled POST_RECEIVE event', (done) => {
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        postReceiveInterval: 500,
      })
      const size = 1024 * 1024
      let received = 0
      server.on(EVENTS.POST_RECEIVE, () => {
        received++
      })

      const originalWrite = server.datastore.write.bind(server.datastore)
      // Slow down writing
      sinon.stub(server.datastore, 'write').callsFake((stream, ...args) => {
        // bytes per second a bit slower than exactly 2s so we can test getting four events
        const throttleStream = new Throttle({bps: size / 2 - size / 10})
        return originalWrite(stream.pipe(throttleStream), ...args)
      })

      const data = Buffer.alloc(size, 'a')

      request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', data.byteLength.toString())
        .then((res) => {
          request(server.listen())
            .patch(removeProtocol(res.headers.location))
            .send(data)
            .set('Tus-Resumable', TUS_RESUMABLE)
            .set('Upload-Offset', '0')
            .set('Content-Type', 'application/offset+octet-stream')
            .end((err) => {
              assert.ok(received >= 4, 'should have received 4 or more events')
              done(err)
            })
        })
    })

    it('should fire when an upload is finished', (done) => {
      const length = Buffer.byteLength('test', 'utf8').toString()
      server.on(EVENTS.POST_FINISH, (req, res, upload) => {
        assert.ok(req instanceof Request)
        assert.ok(res instanceof Response)
        assert.equal(upload.offset, Number(length))
        done()
      })
      const s = server.listen()
      request(s)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', length)
        .then((res) => {
          request(s)
            .patch(removeProtocol(res.headers.location))
            .send('test')
            .set('Tus-Resumable', TUS_RESUMABLE)
            .set('Upload-Offset', '0')
            .set('Content-Type', 'application/offset+octet-stream')
            .end((err) => {
              if (err) {
                done(err)
              }
            })
        })
    })

    it('should call onUploadCreate and return its error to the client', (done) => {
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        async onUploadCreate() {
          throw {body: 'no', status_code: 500}
        },
      })
      request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '4')
        .expect(500, 'no', done)
    })

    it('should allow metadata to be changed in onUploadCreate', (done) => {
      const filename = 'foo.txt'
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        async onUploadCreate(_, upload) {
          const metadata = {...upload.metadata, filename}
          return {metadata}
        },
      })
      const s = server.listen()
      request(s)
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '4')
        .expect(201)
        .then((res) => {
          request(s)
            .head(removeProtocol(res.headers.location))
            .set('Tus-Resumable', TUS_RESUMABLE)
            .expect(200)
            .then((r) => {
              const metadata = Metadata.parse(r.headers['upload-metadata'])
              assert.equal(metadata.filename, filename)
              done()
            })
        })
    })

    it('should call onUploadFinish and return its error to the client', (done) => {
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        onUploadFinish(_, upload) {
          assert.ok(upload.storage?.path, 'should have storage.path')
          assert.ok(upload.storage?.type, 'should have storage.type')
          throw {body: 'no', status_code: 500}
        },
      })
      request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '4')
        .then((res) => {
          request(server.listen())
            .patch(removeProtocol(res.headers.location))
            .send('test')
            .set('Tus-Resumable', TUS_RESUMABLE)
            .set('Upload-Offset', '0')
            .set('Content-Type', 'application/offset+octet-stream')
            .expect(500, 'no', done)
        })
    })

    it('should call onUploadFinish and return its error to the client with creation-with-upload ', (done) => {
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        async onUploadFinish() {
          throw {body: 'no', status_code: 500}
        },
      })
      request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '4')
        .set('Upload-Offset', '0')
        .set('Content-Type', 'application/offset+octet-stream')
        .send('test')
        .expect(500, 'no', done)
    })

    for (const body of ['', 'data']) {
      it(`should allow onUploadFinish to move the file of a POST with ${body.length} bytes`, async () => {
        const datastore = new FileStore({
          directory,
          expirationPeriodInMilliseconds: 60_000,
        })
        const server = new Server({
          path: '/test/output',
          datastore,
          async onUploadFinish(_, upload) {
            await datastore.remove(upload.id)
            return {}
          },
        })

        const response = await server.handleWeb(
          new Request('http://localhost/test/output', {
            method: 'POST',
            headers: {
              'Tus-Resumable': TUS_RESUMABLE,
              'Upload-Length': String(body.length),
              'Content-Type': 'application/offset+octet-stream',
            },
            body,
          })
        )

        assert.equal(response.status, 201)
        assert.equal(response.headers.has('upload-expires'), false)
      })
    }

    it('should allow response to be changed in onUploadFinish', (done) => {
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        async onUploadFinish(_, res) {
          return {
            res,
            status_code: 200,
            body: '{ fileProcessResult: 12 }',
            headers: {'X-TestHeader': '1'},
          }
        },
      })

      request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '4')
        .then((res) => {
          request(server.listen())
            .patch(removeProtocol(res.headers.location))
            .send('test')
            .set('Tus-Resumable', TUS_RESUMABLE)
            .set('Upload-Offset', '0')
            .set('Content-Type', 'application/offset+octet-stream')
            .expect(200, '{ fileProcessResult: 12 }')
            .then((r) => {
              assert.equal(r.headers['upload-offset'], '4')
              assert.equal(r.headers['x-testheader'], '1')
              done()
            })
        })
    })

    it('should fire when an upload is finished with upload-defer-length', (done) => {
      const length = Buffer.byteLength('test', 'utf8').toString()
      server.on(EVENTS.POST_FINISH, (req, res, upload) => {
        assert.ok(req instanceof Request)
        assert.ok(res instanceof Response)
        assert.equal(upload.offset, Number(length))
        done()
      })
      request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Defer-Length', '1')
        .then((res) => {
          request(server.listen())
            .patch(removeProtocol(res.headers.location))
            .set('Tus-Resumable', TUS_RESUMABLE)
            .set('Upload-Offset', '0')
            .set('Upload-Length', length)
            .set('Content-Type', 'application/offset+octet-stream')
            .send('test')
            .end((err) => {
              if (err) {
                done(err)
              }
            })
        })
    })

    for (const deferred of [false, true]) {
      it(`should call onUploadFinish after an oversized PATCH is resumed (${deferred ? 'deferred' : 'known'} length)`, async () => {
        const onUploadFinish = sinon.stub().resolves()
        const finished = sinon.spy()
        const server = new Server({
          path: '/files',
          datastore: new FileStore({directory}),
          onUploadFinish,
        })
        server.on(EVENTS.POST_FINISH, finished)
        const send = (
          method: string,
          url: string,
          headers = {},
          body?: string | ReadableStream
        ) =>
          server.handleWeb(
            new Request(url, {
              method,
              headers: {'Tus-Resumable': TUS_RESUMABLE, ...headers},
              body,
              duplex: 'half',
            })
          )
        const patch = {'Content-Type': 'application/offset+octet-stream'}
        const length = {'Upload-Length': '10'}

        const created = await send(
          'POST',
          'http://localhost/files',
          deferred ? {'Upload-Defer-Length': '1'} : length
        )
        const url = created.headers.get('Location') as string

        // Without a Content-Length, the server only notices the third chunk when it arrives.
        const oversized = await send(
          'PATCH',
          url,
          {...patch, ...(deferred ? length : {}), 'Upload-Offset': '0'},
          new ReadableStream({
            async start(controller) {
              for (const chunk of ['01234', '56789', 'A']) {
                controller.enqueue(Buffer.from(chunk))
                await sleep(20)
              }
              controller.close()
            },
          })
        )
        assert.equal(oversized.status, 413)
        assert.equal(onUploadFinish.callCount, 0)

        // A client that sees all bytes here is done and sends no other request.
        const head = await send('HEAD', url)
        assert.equal(head.status, 200)
        const offset = Number.parseInt(head.headers.get('Upload-Offset') as string, 10)
        assert.ok(offset < 10, `the upload should not look finished at ${offset}`)

        const resumed = await send(
          'PATCH',
          url,
          {...patch, 'Upload-Offset': String(offset)},
          '0123456789'.slice(offset)
        )
        assert.equal(resumed.status, 204)
        assert.equal(onUploadFinish.callCount, 1)
        assert.equal(finished.callCount, 1)

        const id = url.split('/').pop() as string
        assert.equal(await fs.readFile(path.join(directory, id), 'utf8'), '0123456789')
      })
    }

    it('should not finish a deferred upload when data follows the declared length', async () => {
      const onUploadFinish = sinon.stub().resolves()
      const server = new Server({
        path: '/files',
        datastore: new FileStore({directory}),
        onUploadFinish,
      })
      const send = (method: string, url: string, headers = {}, chunks: string[] = []) =>
        server.handleWeb(
          new Request(url, {
            method,
            headers: {'Tus-Resumable': TUS_RESUMABLE, ...headers},
            // A stream has no Content-Length.
            body: chunks.length
              ? Readable.toWeb(Readable.from(chunks.map((chunk) => Buffer.from(chunk))))
              : undefined,
            duplex: 'half',
          } as RequestInit)
        )
      const patch = {'Content-Type': 'application/offset+octet-stream'}

      const created = await send('POST', 'http://localhost/files', {
        'Upload-Defer-Length': '1',
      })
      const url = created.headers.get('Location') as string
      await send('PATCH', url, {...patch, 'Upload-Offset': '0'}, ['01234'])

      const atEnd = {...patch, 'Upload-Offset': '5'}
      const oversized = await send('PATCH', url, {...atEnd, 'Upload-Length': '5'}, ['AB'])
      assert.equal(oversized.status, 413)
      assert.equal(onUploadFinish.callCount, 0)

      const head = await send('HEAD', url)
      assert.equal(head.headers.get('Upload-Offset'), '5')
      assert.equal(head.headers.get('Upload-Length'), null)
      assert.equal(head.headers.get('Upload-Defer-Length'), '1')

      const resumed = await send('PATCH', url, {...atEnd, 'Upload-Length': '7'}, ['AB'])
      assert.equal(resumed.status, 204)
      assert.equal(onUploadFinish.callCount, 1)
      const id = url.split('/').pop() as string
      assert.equal(await fs.readFile(path.join(directory, id), 'utf8'), '01234AB')
    })

    it('should accept a PATCH that repeats the declared length, but no other length', async () => {
      const onUploadFinish = sinon.stub().resolves()
      const server = new Server({
        path: '/files',
        datastore: new FileStore({directory}),
        onUploadFinish,
      })
      const send = (method: string, url: string, headers = {}, body?: string) =>
        server.handleWeb(
          new Request(url, {
            method,
            headers: {'Tus-Resumable': TUS_RESUMABLE, ...headers},
            body,
          })
        )
      const created = await send('POST', 'http://localhost/files', {
        'Upload-Defer-Length': '1',
      })
      const url = created.headers.get('Location') as string
      const patch = async (offset: number, length: number, body?: string) => {
        const res = await send(
          'PATCH',
          url,
          {
            'Content-Type': 'application/offset+octet-stream',
            'Upload-Offset': String(offset),
            'Upload-Length': String(length),
          },
          body
        )
        return res.status
      }

      assert.equal(await patch(0, 10, '01234'), 204)
      assert.equal(await patch(5, 11, '56789'), 400)
      assert.equal(await patch(5, 3, '56789'), 400)
      assert.equal(await patch(5, 10, '56789A'), 413)
      assert.equal(onUploadFinish.callCount, 0)

      assert.equal(await patch(5, 10, '56789'), 204)
      assert.equal(onUploadFinish.callCount, 1)

      // All data arrived: the same request has an old offset now, an empty one is at the end.
      assert.equal(await patch(5, 10, '56789'), 409)
      assert.equal(await patch(10, 9), 400)
      assert.equal(onUploadFinish.callCount, 1)
      assert.equal(await patch(10, 10), 204)
      assert.equal(onUploadFinish.callCount, 2)

      const id = url.split('/').pop() as string
      assert.equal(await fs.readFile(path.join(directory, id), 'utf8'), '0123456789')
    })

    it('should fire onResponseError hook when an error is thrown', async () => {
      const spy = sinon.spy()
      const server = new Server({
        path: '/test/output',
        datastore: new FileStore({directory}),
        onResponseError: () => {
          spy()
          return {status_code: 404, body: 'custom-error'}
        },
        onUploadFinish() {
          throw {body: 'no', status_code: 500}
        },
      })

      await request(server.listen())
        .post(server.options.path)
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '4')
        .set('Upload-Offset', '0')
        .set('Content-Type', 'application/offset+octet-stream')
        .send('test')
        .expect(404, 'custom-error')

      assert.equal(spy.calledOnce, true)
    })

    describe('errors without a body', () => {
      const secret = 'arn:aws:iam::123456789012:user/tus is not authorized'
      const {body: fallback} = ERRORS.UNKNOWN_ERROR

      const respond = async (error: unknown, options: Partial<ServerOptions> = {}) => {
        const datastore = new DataStore()
        sinon.stub(datastore, 'getUpload').rejects(error)
        const server = new Server({path: '/files', datastore, ...options})
        const response = await server.handleWeb(
          new Request('http://localhost/files/id', {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/offset+octet-stream',
              'Tus-Resumable': TUS_RESUMABLE,
              'Upload-Offset': '0',
            },
          })
        )
        return {status: response.status, body: await response.text()}
      }

      it('should not send the message of an unexpected error to the client', async () => {
        assert.deepEqual(await respond(new Error(secret)), {status: 500, body: fallback})
      })

      it('should send the message of an error with a status_code', async () => {
        const error = Object.assign(new Error('Quota exceeded'), {status_code: 403})
        assert.deepEqual(await respond(error), {
          status: 403,
          body: `${fallback}Quota exceeded\n`,
        })
      })

      it('should pass the unexpected error to onResponseError', async () => {
        const error = new Error(secret)
        const onResponseError = sinon.spy((_req: Request, err: unknown) => ({
          status_code: 503,
          body: (err as Error).message,
        }))
        assert.deepEqual(await respond(error, {onResponseError}), {
          status: 503,
          body: secret,
        })
        assert.equal(onResponseError.firstCall.args[1], error)
      })
    })

    it('should omit the body when onResponseError returns a null-body status', async () => {
      for (const status_code of [204, 205, 304]) {
        const server = new Server({
          path: '/test/output',
          datastore: new DataStore(),
          onResponseError: () => ({status_code, body: 'ignored'}),
        })
        server.get('/error', () => {
          throw new Error('test error')
        })

        const response = await server.handleWeb(new Request('http://localhost/error'))

        assert.equal(response.status, status_code)
        assert.equal(response.headers.has('Content-Length'), false)
        assert.equal(response.body, null)
      }
    })
  })
})
