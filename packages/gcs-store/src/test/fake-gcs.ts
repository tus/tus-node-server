import {once} from 'node:events'
import http from 'node:http'
import type {AddressInfo} from 'node:net'

import {CRC32C, Storage} from '@google-cloud/storage'

type StoredObject = {
  data: Buffer
  generation: number
  metageneration: number
  contentType?: string
  metadata?: Record<string, string>
}
export type Operation = 'get' | 'update' | 'delete' | 'start' | 'upload' | 'compose'
/** `lose` does the operation but closes the connection instead of responding, `stall` only sends the headers. */
type Fault = 'lose' | 'stall' | number | undefined

/** The few calls of the GCS JSON API that the store uses, with faults on the wire. */
export class FakeGCS {
  objects = new Map<string, StoredObject>()
  /** Called before each operation. Can wait, and can make the operation fail. */
  onOperation: (operation: Operation, name: string) => Fault | Promise<Fault> = () =>
    undefined
  operations: string[] = []
  #sessions = new Map<
    string,
    {name: string; match: string | null; resource: object; done?: boolean}
  >()
  #generation = 1_700_000_000_000_000
  #server = http.createServer((req, res) => {
    this.#handle(req, res).catch(() => res.destroy())
  })

  async listen() {
    this.#server.listen(0, '127.0.0.1')
    await once(this.#server, 'listening')
    return new Storage({
      projectId: 'test',
      apiEndpoint: this.#url,
      retryOptions: {retryDelayMultiplier: 0.01},
    }).bucket('test')
  }

  close() {
    this.#server.closeAllConnections()
    this.#server.close()
  }

  get #url() {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }

  put(name: string, object: Omit<StoredObject, 'generation' | 'metageneration'>) {
    // GCS stores all metadata values as strings, and none for `null`.
    const metadata =
      object.metadata &&
      Object.fromEntries(
        Object.entries(object.metadata)
          .filter(([, value]) => value !== null)
          .map(([key, value]) => [key, `${value}`])
      )
    this.objects.set(name, {
      ...object,
      metadata,
      generation: ++this.#generation,
      metageneration: 1,
    })
  }

  #resource(name: string) {
    const object = this.objects.get(name)
    if (!object) return {status: 404}
    const {data, generation, metageneration, contentType, metadata} = object
    const crc32c = new CRC32C()
    crc32c.update(data)
    return {
      status: 200,
      body: {
        name,
        contentType,
        metadata,
        generation: `${generation}`,
        metageneration: `${metageneration}`,
        size: `${data.length}`,
        crc32c: crc32c.toString(),
      },
    }
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url as string, this.#url)
    const chunks: Buffer[] = []
    // Throws if the connection closes too early. Nothing is stored then.
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)

    const session = this.#sessions.get(url.searchParams.get('upload_id') ?? '')
    const [, object, compose] = /\/o\/([^/]+)(\/compose)?$/.exec(url.pathname) ?? []
    const name =
      session?.name ?? url.searchParams.get('name') ?? decodeURIComponent(object)
    const operation: Operation = session
      ? 'upload'
      : compose
        ? 'compose'
        : req.method === 'POST'
          ? 'start'
          : req.method === 'PATCH'
            ? 'update'
            : req.method === 'DELETE'
              ? 'delete'
              : 'get'

    this.operations.push(`${operation} ${name}`)
    const fault = await this.onOperation(operation, name)
    const match = session ? session.match : url.searchParams.get('ifGenerationMatch')
    const generation = this.objects.get(name)?.generation ?? 0
    const metamatch = url.searchParams.get('ifMetagenerationMatch')

    let result: {status: number; body?: object; location?: string}
    if (typeof fault === 'number') {
      result = {status: fault}
    } else if (session?.done) {
      result = this.#resource(name)
    } else if (session && req.headers['content-range'] === 'bytes */*') {
      // The SDK asks how much of an interrupted upload was received.
      result = {status: 308}
    } else if (
      (match !== null && Number(match) !== generation) ||
      (metamatch !== null && Number(metamatch) !== this.objects.get(name)?.metageneration)
    ) {
      result = {status: 412}
    } else if (operation === 'start') {
      const id = `${this.#sessions.size + 1}`
      const contentType = req.headers['x-upload-content-type']
      this.#sessions.set(id, {
        name,
        match,
        resource: {contentType, ...JSON.parse(body.toString() || '{}')},
      })
      result = {status: 200, location: `${this.#url}/upload?upload_id=${id}`}
    } else if (operation === 'upload') {
      this.put(name, {data: body, ...session?.resource})
      if (session) session.done = true
      result = this.#resource(name)
    } else if (operation === 'compose') {
      const {sourceObjects, destination} = JSON.parse(body.toString())
      const sources = (
        sourceObjects as {name: string; generation?: number | string}[]
      ).map((source) => {
        const stored = this.objects.get(source.name)
        return source.generation && Number(source.generation) !== stored?.generation
          ? undefined
          : stored?.data
      })
      if (sources.includes(undefined)) {
        result = {status: 404}
      } else {
        // As in GCS, the metadata of the sources is not copied.
        this.put(name, {data: Buffer.concat(sources as Buffer[]), ...destination})
        result = this.#resource(name)
      }
    } else {
      result = this.#resource(name)
      const stored = this.objects.get(name)
      if (stored && operation === 'delete') {
        this.objects.delete(name)
        result = {status: 204}
      } else if (stored && operation === 'update') {
        const {metadata, ...rest} = JSON.parse(body.toString())
        Object.assign(stored, rest, {
          metadata: {...stored.metadata, ...metadata},
          metageneration: stored.metageneration + 1,
        })
        result = this.#resource(name)
      }
    }

    if (fault === 'lose') {
      res.destroy()
      return
    }
    if (fault === 'stall') {
      res.once('close', () => this.operations.push(`closed ${name}`))
      res.flushHeaders()
      return
    }
    if (result.status === 200 && url.searchParams.get('alt') === 'media') {
      // Node.js 20 also emits `finish` if the client closed the connection.
      let isFinished = false
      res.once('finish', () => {
        isFinished = !req.socket.destroyed
      })
      res.once('close', () => {
        if (!isFinished) this.operations.push(`closed ${name}`)
      })
      res.end(this.objects.get(name)?.data)
      return
    }
    if (result.location) res.setHeader('Location', result.location)
    res.writeHead(result.status, {'Content-Type': 'application/json'})
    res.end(
      result.status === 204
        ? undefined
        : JSON.stringify(
            result.body ??
              (result.status >= 400
                ? {error: {code: result.status, message: 'fault'}}
                : {})
          )
    )
  }
}
