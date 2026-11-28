import 'should'

import {strict as assert} from 'node:assert'
import {once} from 'node:events'
import {createReadStream} from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import type {AddressInfo} from 'node:net'
import path from 'node:path'
import {Readable} from 'node:stream'
import {FileStore} from '@tus/file-store'
import {Server} from '@tus/server'
import {DataStore, ERRORS, EVENTS, Metadata, TUS_RESUMABLE, Upload} from '@tus/utils'
import httpMocks from 'node-mocks-http'
import sinon from 'sinon'
import {FastResponse} from 'srvx/node'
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

    const pagesApp = (onHandled?: () => void, tus = server) =>
      http.createServer((req, res) => {
        Object.assign(res, {revalidate: async () => {}})
        const writeHead = res.writeHead.bind(res)
        res.writeHead = (
          status,
          reason?,
          headers?: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[]
        ) => {
          if (typeof reason !== 'string') return writeHead(status, reason)
          // The compression bundled with Next.js Pages cannot read flat arrays.
          return writeHead(status, reason, Array.isArray(headers) ? undefined : headers)
        }
        if (onHandled) {
          const end = res.end.bind(res)
          res.end = (chunk?: unknown) => {
            assert.notEqual(
              typeof chunk,
              'function',
              'compression treats this argument as body data'
            )
            return end(chunk)
          }
        }
        res.setHeader('X-App', 'pages')
        void tus.handle(req, res).then(onHandled, (error) => res.destroy(error))
      })

    it('preserves upload headers through Next.js Pages middleware', async () => {
      await request(pagesApp())
        .post('/test/output')
        .set('Tus-Resumable', TUS_RESUMABLE)
        .set('Upload-Length', '1')
        .expect(201)
        .expect('Location', /\/test\/output\/.+/)
        .expect('Tus-Resumable', TUS_RESUMABLE)
        .expect('X-App', 'pages')
    })

    it('finishes a buffered response through Pages compression middleware', async () => {
      const body = 'buffered response '.repeat(100)
      const onHandled = sinon.spy()
      server.get('/buffered', () => new FastResponse(body))
      await request(pagesApp(onHandled)).get('/buffered').expect(200, body)
      assert.equal(onHandled.calledOnce, true)
    })

    it('preserves an early stream error through Pages middleware', async () => {
      server.get('/failed-stream', () => {
        const body = new Readable({
          read() {
            this.destroy(new Error('read failed'))
          },
        })
        return new FastResponse(body, {headers: {'X-Success': 'true'}})
      })
      const response = await request(pagesApp()).get('/failed-stream').expect(500)
      assert.equal(response.headers['x-success'], undefined)
    })

    it('returns 500 when a built-in download fails before sending any bytes', async () => {
      const store = sinon.createStubInstance(FileStore)
      store.getUpload.resolves(new Upload({id: 'failed-download', size: 3, offset: 3}))
      store.read.callsFake(() => createReadStream(path.join(directory, 'missing-file')))
      const tus = new Server({path: '/files', datastore: store})
      const app = http.createServer((req, res) => {
        void tus.handle(req, res).catch((error) => res.destroy(error))
      })

      const response = await request(app).get('/files/failed-download').expect(500)
      assert.equal(response.headers['content-disposition'], undefined)
    })

    it('handles a download stream that fails while releasing the upload lock', async () => {
      const store = sinon.createStubInstance(FileStore)
      store.getUpload.resolves(new Upload({id: 'failed-download', size: 3, offset: 3}))
      let streamClosed: Promise<void> | undefined
      store.read.callsFake(() => {
        const stream = createReadStream(path.join(directory, 'missing-file'))
        streamClosed = new Promise((resolve) => stream.once('close', resolve))
        return stream
      })
      const locker = {
        newLock: () => ({lock: async () => {}, unlock: async () => streamClosed}),
      }
      const tus = new Server({path: '/files', datastore: store, locker})
      await request(pagesApp(undefined, tus)).get('/files/failed-download').expect(500)
    })

    it('keeps separate Set-Cookie headers through Pages middleware', async () => {
      server.get('/cookies', () => {
        const headers = new Headers()
        headers.append('Set-Cookie', 'first=1; Path=/')
        headers.append('Set-Cookie', 'second=2; Path=/')
        return new Response('ok', {status: 202, statusText: 'Queued', headers})
      })
      const response = await request(pagesApp()).get('/cookies').expect(202, 'ok')
      assert.deepEqual(response.headers['set-cookie'], [
        'first=1; Path=/',
        'second=2; Path=/',
      ])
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

    it.skip('should allow overriding the HTTP method', (done) => {
      const req = httpMocks.createRequest({
        headers: {'x-http-method-override': 'OPTIONS'},
        method: 'GET',
      })

      // @ts-expect-error todo
      const res = new http.ServerResponse({method: 'OPTIONS'})
      server.handle(req, res)
      assert.equal(req.method, 'OPTIONS')
      done()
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
