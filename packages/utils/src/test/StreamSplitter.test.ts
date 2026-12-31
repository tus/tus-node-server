import os from 'node:os'
import fs from 'node:fs'
import fsProm from 'node:fs/promises'
import path from 'node:path'
import stream from 'node:stream/promises'
import {setTimeout as sleep} from 'node:timers/promises'
import {strict as assert} from 'node:assert'

import {StreamSplitter} from '../models/index.js'
import {PassThrough, Readable} from 'node:stream'

const fileSize = 20_971_520

describe('StreamSplitter', () => {
  it('should buffer chunks until optimal part size', async () => {
    const readStream = fs.createReadStream('../../test/fixtures/test.pdf')
    const optimalChunkSize = 8 * 1024 * 1024
    const parts = [optimalChunkSize, optimalChunkSize, fileSize - optimalChunkSize * 2]
    let offset = 0
    let index = 0
    const splitterStream = new StreamSplitter({
      chunkSize: optimalChunkSize,
      directory: os.tmpdir(),
    }).on('chunkFinished', ({size}) => {
      offset += size
      assert.equal(parts[index], size)
      index++
    })
    await stream.pipeline(readStream, splitterStream)
    assert.equal(offset, fileSize)
  })

  it('should split to multiple chunks when single buffer exceeds chunk size', async () => {
    const optimalChunkSize = 1024
    const expectedChunks = 7

    const readStream = Readable.from([Buffer.alloc(expectedChunks * optimalChunkSize)])

    let chunksStarted = 0
    let chunksFinished = 0
    const splitterStream = new StreamSplitter({
      chunkSize: optimalChunkSize,
      directory: os.tmpdir(),
    })
      .on('chunkStarted', () => {
        chunksStarted++
      })
      .on('chunkFinished', () => {
        chunksFinished++
      })

    await stream.pipeline(readStream, splitterStream)

    assert.equal(chunksStarted, expectedChunks)
    assert.equal(chunksFinished, expectedChunks)
  })

  // The source of an upload is a request, and it can fail at any point.
  describe('when the stream is destroyed while a chunk starts or finishes', () => {
    let directory: string

    async function until(condition: () => boolean) {
      for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
        await sleep(5)
      }
      assert.equal(condition(), true)
    }

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stream-splitter-'))
    })

    afterEach(() => {
      fs.rmSync(directory, {recursive: true, force: true})
    })

    it('should close and remove a chunk file that opens after the stream was destroyed', async () => {
      const open = fsProm.open
      let handle: fsProm.FileHandle | undefined
      let chunksStarted = 0
      const splitterStream = new StreamSplitter({chunkSize: 1024, directory}).on(
        'chunkStarted',
        () => {
          chunksStarted++
        }
      )
      // The stream fails once the file is open and before the splitter holds its handle.
      fsProm.open = (async (...args: Parameters<typeof open>) => {
        handle = await open(...args)
        splitterStream.destroy(new Error('aborted'))
        return handle
      }) as typeof open

      try {
        await assert.rejects(
          stream.pipeline(Readable.from([Buffer.alloc(10)]), splitterStream),
          /aborted/
        )
        await until(() => handle?.fd === -1 && fs.readdirSync(directory).length === 0)
      } finally {
        fsProm.open = open
        await handle?.close()
      }

      assert.equal(chunksStarted, 0)
      assert.equal(splitterStream.fileHandle, null)
    })

    it('should not open a chunk file when the stream is destroyed while a listener waits', async () => {
      let waiting = () => {}
      const reached = new Promise<void>((resolve) => {
        waiting = resolve
      })
      let resume = () => {}
      const gate = new Promise<void>((resolve) => {
        resume = resolve
      })
      let chunksStarted = 0
      const splitterStream = new StreamSplitter({chunkSize: 1024, directory})
        // Like a store that waits for a free upload slot.
        .on('beforeChunkStarted', async () => {
          waiting()
          await gate
        })
        .on('chunkStarted', () => {
          chunksStarted++
        })
      const source = new PassThrough()
      const pipeline = stream.pipeline(source, splitterStream)
      source.write(Buffer.alloc(10))
      await reached

      source.destroy(new Error('aborted'))
      await assert.rejects(pipeline, /aborted/)
      resume()
      await sleep(50)

      assert.equal(chunksStarted, 0)
      assert.equal(splitterStream.fileHandle, null)
      assert.deepEqual(fs.readdirSync(directory), [])
    })

    it('should not finish a chunk once the stream is destroyed', async () => {
      let chunksFinished = 0
      const splitterStream = new StreamSplitter({chunkSize: 4, directory})
        .on('chunkStarted', () => {
          const handle = splitterStream.fileHandle as fsProm.FileHandle
          const close = handle.close.bind(handle)
          // The stream fails while the chunk file is being closed.
          handle.close = async () => {
            splitterStream.destroy(new Error('aborted'))
            await close()
          }
        })
        .on('chunkFinished', () => {
          chunksFinished++
        })

      await assert.rejects(
        stream.pipeline(Readable.from([Buffer.alloc(5)]), splitterStream),
        /aborted/
      )
      await sleep(50)

      assert.equal(chunksFinished, 0)
    })
  })
})
