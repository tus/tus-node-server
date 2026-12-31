import {strict as assert} from 'node:assert'
import {once} from 'node:events'
import {Readable} from 'node:stream'
import {buffer} from 'node:stream/consumers'
import {setTimeout} from 'node:timers/promises'

import type {Bucket} from '@google-cloud/storage'
import {GCSStore} from '@tus/gcs-store'
import {ERRORS, Upload} from '@tus/utils'

import {FakeGCS, type Operation} from './fake-gcs.js'

// These tests don't need an account. The fake server only listens on 127.0.0.1.
describe('GCSStore writes', () => {
  let gcs: FakeGCS
  let bucket: Bucket
  let store: GCSStore

  const write = (data: string, offset: number) =>
    store.write(Readable.from([Buffer.from(data)]), 'id', offset)
  const stored = () => gcs.objects.get('id')?.data.toString()
  /** Make an operation fail once, or always. */
  const fail = (operation: Operation, fault: 'lose' | number, always = false) => {
    let failed = false
    gcs.onOperation = (current) => {
      if (current !== operation || (failed && !always)) return
      failed = true
      return fault
    }
  }
  /** Hold back the first operation of this type until the returned function is called. */
  const holdBack = (operation: Operation, fault?: 'stall') => {
    let release = () => {}
    let reach = () => {}
    const released = new Promise<typeof fault>((resolve) => {
      release = () => resolve(fault)
    })
    const reached = new Promise<void>((resolve) => {
      reach = resolve
    })
    let held = false
    gcs.onOperation = (current) => {
      if (current !== operation || held) return
      held = true
      reach()
      return released
    }
    return {reached, release}
  }

  /** An unhandled rejection stops the process, but Mocha does not report it here. */
  const assertNothingUnhandled = async (run: () => Promise<void>) => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.prependListener('unhandledRejection', onUnhandled)
    try {
      await run()
      await setTimeout(10)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    assert.deepEqual(unhandled, [])
  }

  beforeEach(async () => {
    gcs = new FakeGCS()
    bucket = await gcs.listen()
    store = new GCSStore({bucket})
    const metadata = {filename: 'a.txt', contentType: 'text/x-tus'}
    await store.create(new Upload({id: 'id', size: 10, offset: 0, metadata}))
  })

  afterEach(() => gcs.close())

  it('appends the data and always keeps the metadata', async () => {
    assert.equal(await write('01234', 0), 5)
    gcs.onOperation = () => {
      assert.ok(gcs.objects.get('id')?.metadata?.tus_version)
      return undefined
    }
    assert.equal(await write('56789', 5), 10)

    assert.equal(stored(), '0123456789')
    assert.equal(gcs.objects.get('id')?.contentType, 'text/x-tus')
    assert.deepEqual([...gcs.objects.keys()], ['id'])
    const upload = await store.getUpload('id')
    assert.equal(upload.offset, 10)
    assert.equal(upload.size, 10)
    assert.equal(upload.metadata?.filename, 'a.txt')
  })

  for (const fault of ['lose', 503] as const) {
    it(`appends the data once if the combine request fails (${fault})`, async () => {
      await write('01234', 0)
      fail('compose', fault)
      assert.equal(await write('56789', 5), 10)
      assert.equal(stored(), '0123456789')
      assert.equal((await store.getUpload('id')).offset, 10)
    })
  }

  it('succeeds if only the temporary object can not be deleted', async () => {
    await write('01234', 0)
    fail('delete', 403, true)
    assert.equal(await write('56789', 5), 10)
    assert.equal(stored(), '0123456789')
    // The object that stays behind is not an upload.
    const left = [...gcs.objects.keys()].find((name) => name !== 'id') as string
    await assert.rejects(store.getUpload(left), ERRORS.FILE_NOT_FOUND)
  })

  it('keeps a length that is declared during a write', async () => {
    const id = 'deferred'
    const send = (data: string, offset: number) =>
      store.write(Readable.from([Buffer.from(data)]), id, offset)
    await store.create(new Upload({id, offset: 0}))
    await send('01234', 0)
    const {reached, release} = holdBack('compose')
    const slow = send('56789', 5)
    await reached
    await store.declareUploadLength(id, 10)
    release()
    await assert.rejects(slow, ERRORS.INVALID_OFFSET)
    assert.equal((await store.getUpload(id)).size, 10)
    assert.equal(await send('56789', 5), 10)
  })

  it('rejects if the upload and the delete request fail', async () => {
    await write('01234', 0)
    gcs.onOperation = (operation) => (operation === 'get' ? undefined : 503)
    // An unhandled rejection stops the process, but Mocha does not report it here.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.prependListener('unhandledRejection', onUnhandled)
    try {
      await assert.rejects(write('56789', 5), ERRORS.FILE_WRITE_ERROR)
      await setTimeout(10)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    assert.deepEqual(unhandled, [])
    assert.equal(stored(), '01234')
  })

  it('succeeds if the response to the first write is lost', async () => {
    fail('upload', 'lose')
    assert.equal(await write('01234', 0), 5)
    assert.equal(stored(), '01234')
  })

  it('keeps the upload if the first write fails', async () => {
    fail('upload', 503, true)
    await assert.rejects(write('01234', 0), ERRORS.FILE_WRITE_ERROR)
    gcs.onOperation = () => undefined
    assert.equal((await store.getUpload('id')).offset, 0)
    assert.equal(await write('01234', 0), 5)
  })

  it('keeps the upload if the request fails during the first write', async () => {
    const readable = new Readable({read() {}})
    readable.push('012')
    gcs.onOperation = (operation) => {
      if (operation === 'start') readable.destroy(new Error('failed'))
      return undefined
    }
    await assert.rejects(store.write(readable, 'id', 0), ERRORS.FILE_WRITE_ERROR)
    assert.equal((await store.getUpload('id')).offset, 0)
  })

  it('rejects if the request fails while the metadata is loaded', async () => {
    const readable = new Readable({read() {}})
    readable.on('error', () => {})
    gcs.onOperation = () => {
      readable.destroy(new Error('failed'))
      return undefined
    }
    await assert.rejects(store.write(readable, 'id', 0), ERRORS.FILE_WRITE_ERROR)
  })

  for (const operation of ['start', 'upload'] as const) {
    it(`stores only one of two first writes (${operation})`, async () => {
      const {reached, release} = holdBack(operation)
      const slow = write('abc', 0)
      await reached
      assert.equal(await write('01234', 0), 5)
      release()
      await assert.rejects(slow, ERRORS.INVALID_OFFSET)
      assert.equal(stored(), '01234')
    })
  }

  it('stores only one of two writes at the same offset', async () => {
    await write('01234', 0)
    const {reached, release} = holdBack('start')
    const slow = write('56789', 5)
    await reached
    assert.equal(await write('56789', 5), 10)
    release()
    await assert.rejects(slow, ERRORS.INVALID_OFFSET)
    assert.equal(stored(), '0123456789')
  })

  it('keeps the temporary objects of two requests apart', async () => {
    await write('01234', 0)
    const first = holdBack('compose')
    const slow = write('56789', 5)
    await first.reached
    const second = holdBack('compose')
    const fast = write('56789', 5)
    await second.reached
    second.release()
    assert.equal(await fast, 10)
    first.release()
    await assert.rejects(slow, ERRORS.INVALID_OFFSET)
    assert.equal(stored(), '0123456789')
  })

  it('rejects a write at another offset', async () => {
    await write('01234', 0)
    await assert.rejects(write('0123456789', 0), ERRORS.INVALID_OFFSET)
    assert.equal(stored(), '01234')
  })

  it('does not find objects that are not uploads', async () => {
    gcs.put('other', {data: Buffer.from('data')})
    await assert.rejects(store.getUpload('other'), ERRORS.FILE_NOT_FOUND)
  })

  for (const [fault, failures, requests] of [
    [503, 1, 2],
    ['lose', 1, 2],
    [503, Number.POSITIVE_INFINITY, 4],
    [403, 1, 1],
  ] as const) {
    it(`reads an upload if ${failures} requests fail (${fault})`, async () => {
      await write('01234', 0)
      let count = 0
      gcs.onOperation = () => (++count <= failures ? fault : undefined)
      await assertNothingUnhandled(async () => {
        const data = buffer(store.read('id'))
        if (requests > failures) assert.equal((await data).toString(), '01234')
        else await assert.rejects(data, {code: fault})
      })
      assert.equal(count, requests)
    })
  }

  it('only retries a download if the SDK may retry', async () => {
    await write('01234', 0)
    const {retryOptions} = bucket.storage
    const read = async (after?: boolean) => {
      retryOptions.autoRetry = false
      let count = 0
      gcs.onOperation = () => {
        retryOptions.autoRetry = after
        return ++count === 1 ? 503 : undefined
      }
      return buffer(store.read('id'))
    }
    await assert.rejects(read(false), {code: 503})
    // The SDK only turned it off for a moment.
    assert.equal((await read(true)).toString(), '01234')
  })

  it('only starts to read when the data is needed', async () => {
    await write('01234', 0)
    let count = 0
    gcs.onOperation = () => {
      count++
      return undefined
    }
    const readable = store.read('id')
    await setTimeout(50)
    assert.equal(count, 0)
    assert.equal((await buffer(readable)).toString(), '01234')
  })

  it('stops the retries if nobody reads anymore', async () => {
    await write('01234', 0)
    let count = 0
    gcs.onOperation = () => {
      count++
      return 503
    }
    Object.assign(bucket.storage.retryOptions, {
      retryDelayMultiplier: 0.1,
      maxRetryDelay: 0.1,
    })
    const readable = store.read('id').resume()
    while (!count) await setTimeout(1)
    await setTimeout(20)
    readable.destroy()
    await setTimeout(300)
    assert.equal(count, 1)
  })

  it('stops the retries after the total timeout', async () => {
    await write('01234', 0)
    Object.assign(bucket.storage.retryOptions, {
      maxRetries: 50,
      retryDelayMultiplier: 1,
      maxRetryDelay: 0.05,
      totalTimeout: 0.2,
    })
    let count = 0
    gcs.onOperation = () => {
      count++
      return 503
    }
    await assert.rejects(buffer(store.read('id')), {code: 503})
    assert.ok(count > 1 && count < 20, `${count} requests`)
  })

  for (const early of [true, false]) {
    it(`only closes its own connection if the reader stops ${early ? 'early' : 'halfway'}`, async () => {
      // More than the buffers of the sockets and streams.
      const data = Buffer.alloc(20_000_000, 'data')
      gcs.put('stopped', {data})
      gcs.put('other', {data})
      const other = store.read('other')
      await once(other, 'readable')

      const {reached, release} = holdBack('get')
      const stopped = store.read('stopped')
      stopped.once('readable', () => stopped.read())
      await reached
      if (early) stopped.destroy()
      release()
      if (!early) {
        await once(stopped, 'readable')
        stopped.destroy()
      }
      // The test times out if the connection stays open.
      while (!gcs.operations.includes('closed stopped')) await setTimeout(10)
      assert.ok((await buffer(other)).equals(data))
    })
  }

  it('closes a download if the reader stopped before the response', async () => {
    await write('01234', 0)
    const {reached, release} = holdBack('get', 'stall')
    await assertNothingUnhandled(async () => {
      const readable = store.read('id').resume()
      await reached
      readable.destroy()
      release()
      while (!gcs.operations.includes('closed id')) await setTimeout(10)
    })
  })

  it('survives a reader that stops before the response arrives', async () => {
    await write('01234', 0)
    const {reached, release} = holdBack('get')
    await assertNothingUnhandled(async () => {
      const readable = store.read('id').resume()
      await reached
      readable.destroy()
      release()
      await setTimeout(100)
    })
  })
})
