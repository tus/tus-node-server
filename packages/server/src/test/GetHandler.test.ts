import 'should'

import {strict as assert} from 'node:assert'
import fs from 'node:fs'
import stream from 'node:stream'

import sinon from 'sinon'

import {GetHandler} from '../handlers/GetHandler.js'
import {type CancellationContext, DataStore, type Locker, Upload} from '@tus/utils'
import {FileStore} from '@tus/file-store'
import {MemoryLocker} from '@tus/server'
import {createContext} from './utils.js'

describe('GetHandler', () => {
  const path = '/test/output'
  const serverOptions = {path, locker: new MemoryLocker()}
  let req: Request
  let context: CancellationContext

  beforeEach(() => {
    req = new Request('http://localhost/test', {method: 'GET'})
    context = createContext()
  })

  describe('test error responses', () => {
    it('should 404 when file does not exist', async () => {
      const store = sinon.createStubInstance(FileStore)
      store.getUpload.rejects({status_code: 404})
      const handler = new GetHandler(store, {path, locker: new MemoryLocker()})
      const spy_getFileIdFromRequest = sinon.spy(handler, 'getFileIdFromRequest')
      req = new Request(`http://localhost${path}/1234`, {method: 'GET'})
      await assert.rejects(() => handler.send(req, context), {status_code: 404})
      assert.equal(spy_getFileIdFromRequest.calledOnceWith(req), true)
    })

    it('should 404 for non registered path', async () => {
      const store = sinon.createStubInstance(FileStore)
      const handler = new GetHandler(store, {path, locker: new MemoryLocker()})
      const spy_getFileIdFromRequest = sinon.spy(handler, 'getFileIdFromRequest')
      req = new Request('http://localhost/not_a_valid_file_path', {method: 'GET'})
      await assert.rejects(() => handler.send(req, context), {status_code: 404})
      assert.equal(spy_getFileIdFromRequest.callCount, 1)
    })

    it('should 404 when file is not complete', async () => {
      const store = sinon.createStubInstance(FileStore)
      store.getUpload.resolves(new Upload({id: '1234', offset: 512, size: 1024}))
      const handler = new GetHandler(store, {path, locker: new MemoryLocker()})
      const fileId = '1234'
      req = new Request(`http://localhost${path}/${fileId}`, {method: 'GET'})
      await assert.rejects(() => handler.send(req, context), {status_code: 404})
      assert.equal(store.getUpload.calledWith(fileId), true)
    })

    it('should 500 on error store.getUpload error', () => {
      const store = new DataStore()
      // @ts-expect-error ...
      store.read = () => {}
      const fakeStore = sinon.stub(store)
      fakeStore.getUpload.rejects()
      const handler = new GetHandler(fakeStore, serverOptions)
      req = new Request(`http://localhost${path}/1234`, {method: 'GET'})
      return assert.rejects(() => handler.send(req, context))
    })

    it.skip('test invalid stream', async () => {
      const store = sinon.createStubInstance(FileStore)
      const size = 512
      store.getUpload.resolves(new Upload({id: '1234', offset: size, size}))
      store.read.returns(fs.createReadStream('invalid_path'))
      const handler = new GetHandler(store, {path, locker: new MemoryLocker()})
      const fileId = '1234'
      req = new Request(`http://localhost${path}/${fileId}`, {method: 'GET'})
      await handler.send(req, context)
      assert.equal(store.getUpload.calledWith(fileId), true)
      assert.equal(store.read.calledWith(fileId), true)
    })
  })

  describe('send()', () => {
    it('test if `file_id` is properly passed to store', async () => {
      const store = sinon.createStubInstance(FileStore)
      store.getUpload.resolves(new Upload({id: '1234', offset: 512, size: 512}))
      // @ts-expect-error should
      store.read.returns(stream.Readable.from(Buffer.alloc(512)))
      const handler = new GetHandler(store, {path, locker: new MemoryLocker()})
      const fileId = '1234'
      req = new Request(`http://localhost${path}/${fileId}`, {method: 'GET'})
      await handler.send(req, context)
      assert.equal(store.getUpload.calledWith(fileId), true)
      assert.equal(store.read.calledWith(fileId), true)
    })

    it('test successful response', async () => {
      const store = sinon.createStubInstance(FileStore)
      const size = 512
      store.getUpload.resolves(new Upload({id: '1234', offset: size, size}))
      // @ts-expect-error should
      store.read.returns(stream.Readable.from(Buffer.alloc(size), {objectMode: false}))
      const handler = new GetHandler(store, {path, locker: new MemoryLocker()})
      const fileId = '1234'
      req = new Request(`http://localhost${path}/${fileId}`, {method: 'GET'})
      const res = await handler.send(req, context)
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('Content-Type'), 'application/octet-stream')
      assert.equal(res.headers.get('Content-Disposition'), 'attachment')
      assert.equal(store.getUpload.calledOnceWith(fileId), true)
      assert.equal(store.read.calledOnceWith(fileId), true)
    })
  })

  describe('file streams', () => {
    it('does not open the file if a header is invalid', async () => {
      const store = sinon.createStubInstance(FileStore)
      const metadata = {filetype: 'text/plain; a="\u732b"'}
      store.getUpload.resolves(new Upload({id: '1234', offset: 5, size: 5, metadata}))
      const handler = new GetHandler(store, serverOptions)
      req = new Request(`http://localhost${path}/1234`, {method: 'GET'})
      await assert.rejects(() => handler.send(req, context), TypeError)
      assert.equal(store.read.callCount, 0)
    })

    const slowLocker = (unlock: () => Promise<void>) => ({
      newLock: () => ({lock: async () => {}, unlock}),
    })
    const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 50))

    const setup = (
      locker: Locker,
      file: stream.Readable = fs.createReadStream(import.meta.filename)
    ) => {
      const store = sinon.createStubInstance(FileStore)
      store.getUpload.resolves(new Upload({id: '1234', offset: 5, size: 5}))
      // @ts-expect-error can be any stream
      store.read.returns(file)
      req = new Request(`http://localhost${path}/1234`, {method: 'GET'})
      return {handler: new GetHandler(store, {path, locker}), file, store}
    }

    it('fails only the response if the file cannot be opened while the lock is released', async () => {
      const {handler} = setup(slowLocker(wait), fs.createReadStream('/does/not/exist'))
      const response = await handler.send(req, context)
      await assert.rejects(() => response.text(), {code: 'ENOENT'})
    })

    it('fails only the response if opening the file fails right away', async () => {
      const file = new stream.PassThrough()
      const {handler, store} = setup(slowLocker(wait), file)
      // @ts-expect-error can be any stream
      store.read.callsFake(() => {
        queueMicrotask(() => file.emit('error', new Error('cannot open')))
        return file
      })
      const response = await handler.send(req, context)
      await assert.rejects(() => response.text(), /cannot open/)
    })

    it('leaves the headers for an error response alone if the file cannot be read', async () => {
      const {handler, store} = setup(new MemoryLocker())
      store.read.throws(new Error('cannot read'))
      const headers = new Headers({'Tus-Resumable': '1.0.0'})
      await assert.rejects(() => handler.send(req, context, headers), /cannot read/)
      assert.deepEqual([...headers.keys()], ['tus-resumable'])
    })

    it('closes the file if releasing the lock fails', async () => {
      const {handler, file} = setup(slowLocker(() => Promise.reject(new Error('gone'))))
      await assert.rejects(() => handler.send(req, context), /gone/)
      assert.equal(file.destroyed, true)
    })

    it('closes the file if the response is cancelled before it is read', async () => {
      const {handler, file} = setup(new MemoryLocker())
      const response = await handler.send(req, context)
      await response.body?.cancel()
      assert.equal(file.destroyed, true)
    })

    it('sends the whole file', async () => {
      const {handler, file} = setup(new MemoryLocker())
      const response = await handler.send(req, context)
      assert.equal(await response.text(), fs.readFileSync(import.meta.filename, 'utf8'))
      assert.equal(file.destroyed, true)
    })
  })

  describe('filterContentType', () => {
    it('should return default headers value without metadata', () => {
      const fakeStore = sinon.stub(new DataStore())
      const handler = new GetHandler(fakeStore, serverOptions)
      const size = 512
      const upload = new Upload({id: '1234', offset: size, size})

      const res = handler.filterContentType(upload)

      assert.deepEqual(res, {
        contentType: 'application/octet-stream',
        contentDisposition: 'attachment',
      })
    })

    it('should return headers allow render in browser when filetype is in whitelist', () => {
      const fakeStore = sinon.stub(new DataStore())
      const handler = new GetHandler(fakeStore, serverOptions)
      const size = 512
      const upload = new Upload({
        id: '1234',
        offset: size,
        size,
        metadata: {filetype: 'image/png', filename: 'pet.png'},
      })

      const res = handler.filterContentType(upload)

      assert.deepEqual(res, {
        contentType: 'image/png',
        contentDisposition: 'inline; filename="pet.png"',
      })
    })

    it('should return an encoded filename when it has non-ASCII characters', async () => {
      const store = sinon.createStubInstance(FileStore)
      const metadata = {filetype: 'image/png', filename: "it’s Zoë's 猫 (1).png"}
      store.getUpload.resolves(new Upload({id: '1234', offset: 1, size: 1, metadata}))
      // @ts-expect-error should
      store.read.returns(stream.Readable.from(Buffer.alloc(1), {objectMode: false}))
      const handler = new GetHandler(store, {path, locker: new MemoryLocker()})
      req = new Request(`http://localhost${path}/1234`, {method: 'GET'})

      const res = await handler.send(req, context)

      assert.equal(res.status, 200)
      assert.equal(
        res.headers.get('Content-Disposition'),
        `inline; filename="it_s Zo_'s _ (1).png"; filename*=UTF-8''it%E2%80%99s%20Zo%C3%AB%27s%20%E7%8C%AB%20%281%29.png`
      )
    })

    it('should return headers force download when filetype is not in whitelist', () => {
      const fakeStore = sinon.stub(new DataStore())
      const handler = new GetHandler(fakeStore, serverOptions)
      const size = 512
      const upload = new Upload({
        id: '1234',
        offset: size,
        size,
        metadata: {filetype: 'application/zip', filename: 'pets.zip'},
      })

      const res = handler.filterContentType(upload)

      assert.deepEqual(res, {
        contentType: 'application/zip',
        contentDisposition: 'attachment; filename="pets.zip"',
      })
    })

    it('should return headers when filetype is not a valid form', () => {
      const fakeStore = sinon.stub(new DataStore())
      const handler = new GetHandler(fakeStore, serverOptions)
      const size = 512
      const upload = new Upload({
        id: '1234',
        offset: size,
        size,
        metadata: {filetype: 'image_png', filename: 'pet.png'},
      })

      const res = handler.filterContentType(upload)

      assert.deepEqual(res, {
        contentType: 'application/octet-stream',
        contentDisposition: 'attachment; filename="pet.png"',
      })
    })

    for (const [name, filetype, contentType] of [
      ['a quoted parameter', 'text/plain; a="b.c"', 'text/plain; a="b.c"'],
      [
        'an unterminated quoted parameter',
        `text/plain;a="${'.'.repeat(5000)}`,
        'application/octet-stream',
      ],
    ]) {
      it(`should handle a filetype with ${name}`, () => {
        const handler = new GetHandler(sinon.stub(new DataStore()), serverOptions)
        const upload = new Upload({id: '1234', offset: 1, size: 1, metadata: {filetype}})

        assert.deepEqual(handler.filterContentType(upload), {
          contentType,
          contentDisposition: 'attachment',
        })
      })
    }
  })

  describe('quote', () => {
    it('should return simple quoted string', () => {
      const fakeStore = sinon.stub(new DataStore())
      const handler = new GetHandler(fakeStore, serverOptions)

      const res = handler.quote('pet.png')

      assert.equal(res, '"pet.png"')
    })

    it('should return quoted string when include quotes', () => {
      const fakeStore = sinon.stub(new DataStore())
      const handler = new GetHandler(fakeStore, serverOptions)

      const res = handler.quote('"pet.png"')

      assert.equal(res, '"\\"pet.png\\""')
    })
  })

  describe('registerPath()', () => {
    it('should call registered path handler', async () => {
      const fakeStore = sinon.stub(new DataStore())
      const handler = new GetHandler(fakeStore, serverOptions)
      const customPath1 = '/path1'
      const pathHandler1 = sinon.spy()
      handler.registerPath(customPath1, pathHandler1)
      const customPath2 = '/path2'
      const pathHandler2 = sinon.spy()
      handler.registerPath(customPath2, pathHandler2)
      req = new Request(`http://localhost${customPath1}`, {method: 'GET'})
      await handler.send(req, context)
      assert.equal(pathHandler1.calledOnce, true)
      assert.equal(pathHandler2.callCount, 0)
      req = new Request(`http://localhost${customPath2}`, {method: 'GET'})
      await handler.send(req, context)
      assert.equal(pathHandler1.callCount, 1)
      assert.equal(pathHandler2.calledOnce, true)
    })

    it('should not call DataStore when path matches registered path', async () => {
      const fakeStore = sinon.stub(new DataStore())
      const handler = new GetHandler(fakeStore, serverOptions)
      const spy_getFileIdFromRequest = sinon.spy(handler, 'getFileIdFromRequest')
      const customPath = '/path'
      handler.registerPath(customPath, () => new Response(''))
      req = new Request(`http://localhost${customPath}`, {method: 'GET'})
      await handler.send(req, context)
      assert.equal(spy_getFileIdFromRequest.callCount, 0)
      assert.equal(fakeStore.getUpload.callCount, 0)
    })
  })

  describe('DataStore without `read` method', () => {
    it('should 404 if not implemented', async () => {
      const fakeStore = sinon.stub(new DataStore())
      fakeStore.getUpload.resolves(new Upload({id: '1234', offset: 512, size: 512}))
      const handler = new GetHandler(fakeStore, serverOptions)
      req = new Request(`http://localhost${path}/1234`, {method: 'GET'})
      await assert.rejects(() => handler.send(req, context), {status_code: 404})
    })
  })
})
