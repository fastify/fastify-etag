'use strict'

const { test } = require('node:test')
const { createHash } = require('node:crypto')
const http = require('node:http')
const { Readable } = require('node:stream')
const generic = require('./generic')
const fnv1a = require('../fnv1a')
const Fastify = require('fastify')
const Etag = require('..')

test('should throw an Error if used non valid algorithm', async t => {
  const app = Fastify()
  await t.assert.rejects(() => Etag(app, { algorithm: 'invalid' }), new TypeError('Algorithm invalid not supported.'))
})

test('should emit deprecation warning', async (t) => {
  function inspect (error) {
    t.assert.strictEqual(error.code, 'FSTETAGDEP001')
  }
  t.plan(1)
  t.after(() => {
    process.off('warning', inspect)
  })
  process.on('warning', inspect)
  const app = Fastify()
  Etag(app, { algorithm: 'fnv1a' })
  Etag(app, { algorithm: 'fnv1a' })
  await app.ready()
})

test('strong md5', (t) => generic(t, {
  algorithm: 'md5'
}, (body) => {
  return '"' + createHash('md5').update(body).digest().toString('base64') + '"'
}))

test('strong sha1', (t) => generic(t, {
  algorithm: 'sha1'
}, (body) => {
  return '"' + createHash('sha1').update(body).digest().toString('base64') + '"'
}))

test('weak fnv1a', (t) => generic(t, {
  algorithm: 'fnv1a'
}, (body) => {
  return '"' + fnv1a(body).toString(36) + '"'
}))

test('hashFn -> fnv1a', (t) => generic(t, {
  hashFn: Etag.fnv1a
}, (body) => {
  return '"' + fnv1a(body).toString(36) + '"'
}))

test('default -> sha1', (t) => generic(t, {}, (body) => {
  return '"' + createHash('sha1').update(body).digest().toString('base64') + '"'
}))

async function injectRaw (app, path, headers = {}) {
  await app.listen({ port: 0 })
  const { port } = app.server.address()

  try {
    return await new Promise((resolve, reject) => {
      const req = http.get({ port, path, headers }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            body: Buffer.concat(chunks).toString(),
            headers: res.headers,
            statusCode: res.statusCode,
            trailers: res.trailers
          })
        })
      })
      req.on('error', reject)
    })
  } finally {
    await app.close()
  }
}

test('trailer option sends generated etag as a trailer', async (t) => {
  const app = Fastify()
  await app.register(Etag, { trailer: true })
  app.get('/', async () => 'hello')

  const res = await injectRaw(app, '/')
  const expected = '"' + createHash('sha1').update('hello').digest('base64') + '"'

  t.assert.strictEqual(res.statusCode, 200)
  t.assert.strictEqual(res.body, 'hello')
  t.assert.strictEqual(res.headers.etag, undefined)
  t.assert.strictEqual(res.trailers.etag, expected)
})

test('trailer option does not overwrite an existing etag trailer', async (t) => {
  const app = Fastify()
  await app.register(Etag, { trailer: true })
  app.get('/', async (_req, reply) => {
    reply.trailer('etag', (_reply, _payload, done) => done(null, '"custom"'))
    return 'hello'
  })

  const res = await injectRaw(app, '/')

  t.assert.strictEqual(res.statusCode, 200)
  t.assert.strictEqual(res.body, 'hello')
  t.assert.strictEqual(res.trailers.etag, '"custom"')
})

test('trailer option sends a header instead of a trailer for a matching 304 response', async (t) => {
  const app = Fastify()
  await app.register(Etag, { trailer: true })
  app.get('/', async () => 'hello')

  const etag = '"' + createHash('sha1').update('hello').digest('base64') + '"'
  const res = await injectRaw(app, '/', { 'if-none-match': etag })

  t.assert.strictEqual(res.statusCode, 304)
  t.assert.strictEqual(res.body, '')
  t.assert.strictEqual(res.headers.etag, etag)
  t.assert.strictEqual(res.trailers.etag, undefined)
})

test('trailer option hashes streaming responses', async (t) => {
  const app = Fastify()
  await app.register(Etag, { trailer: true })
  app.get('/', async () => Readable.from(['hello', ' ', 'world']))

  const res = await injectRaw(app, '/')
  const expected = '"' + createHash('sha1').update('hello world').digest('base64') + '"'

  t.assert.strictEqual(res.statusCode, 200)
  t.assert.strictEqual(res.body, 'hello world')
  t.assert.strictEqual(res.headers.etag, undefined)
  t.assert.strictEqual(res.trailers.etag, expected)
})

test('trailer option supports a custom hash function for streaming responses', async (t) => {
  const app = Fastify()
  await app.register(Etag, { hashFn: Etag.fnv1a, trailer: true })
  app.get('/', async () => Readable.from(['hello', ' ', 'world']))

  const res = await injectRaw(app, '/')
  const expected = '"' + fnv1a('hello world').toString(36) + '"'

  t.assert.strictEqual(res.statusCode, 200)
  t.assert.strictEqual(res.body, 'hello world')
  t.assert.strictEqual(res.trailers.etag, expected)
})

test('trailer option forwards streaming response errors', async (t) => {
  const app = Fastify()
  await app.register(Etag, { trailer: true })
  app.get('/', async () => new Readable({
    read () {
      this.push('hello')
      setImmediate(() => this.destroy(new Error('boom')))
    }
  }))

  await app.listen({ port: 0 })
  const { port } = app.server.address()

  try {
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => finish({ outcome: 'timeout' }), 1000)
      function finish (result) {
        clearTimeout(timer)
        resolve(result)
      }

      const req = http.get({ port, path: '/' }, (res) => {
        res.resume()
        res.on('aborted', () => finish({ outcome: 'aborted', statusCode: res.statusCode }))
        res.on('error', () => finish({ outcome: 'response-error', statusCode: res.statusCode }))
        res.on('end', () => finish({ outcome: 'end', statusCode: res.statusCode }))
      })
      req.on('error', () => finish({ outcome: 'request-error' }))
    })

    t.assert.notStrictEqual(result.outcome, 'timeout')
    if (result.outcome === 'end') {
      t.assert.strictEqual(result.statusCode, 500)
    }
  } finally {
    await app.close()
  }
})
