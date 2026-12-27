import {strict as assert} from 'node:assert'
import {once} from 'node:events'

import {StreamLimiter} from '../models/index.js'

describe('StreamLimiter', () => {
  it('passes everything through when the source ends at the limit', async () => {
    const limiter = new StreamLimiter(10)
    for (const chunk of ['01234', '56789', '']) limiter.write(Buffer.from(chunk))
    limiter.end()

    assert.equal(Buffer.concat(await limiter.toArray()).toString(), '0123456789')
  })

  it('does not pass the last allowed byte on when more data follows', async () => {
    const limiter = new StreamLimiter(10)
    const received: Buffer[] = []
    limiter.on('data', (chunk) => received.push(chunk))
    const error = once(limiter, 'error')
    for (const chunk of ['01234', '56789', '', 'A']) limiter.write(Buffer.from(chunk))

    assert.equal((await error)[0].status_code, 413)
    assert.equal(Buffer.concat(received).toString(), '01234')
  })
})
