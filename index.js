'use strict'

const fp = require('fastify-plugin')
const { Transform } = require('node:stream')

let fnv1aHash
function lazyLoadFnv1a () {
  if (typeof fnv1aHash === 'function') return
  fnv1aHash = require('./fnv1a')
}
let createHash
function lazyLoadCreateHash () {
  if (typeof createHash === 'function') return
  createHash = require('node:crypto').createHash
}

// TODO: remove in next major
function emitDeprecationWarning () {
  if (!emitDeprecationWarning.warned) {
    emitDeprecationWarning.warned = true
    const { emitWarning } = require('node:process')
    emitWarning('Support for passing "fnv1a" in `algorithm` is deprecated and will be removed in the next major version. Please use `hashFn` to provide a custom hash function.', 'DeprecationWarning', 'FSTETAGDEP001')
  }
}

function fnv1a (payload) {
  lazyLoadFnv1a()
  return fnv1aHash(payload).toString(36)
}

function validateAlgorithm (algorithm) {
  // validate that the algorithm is supported by the node runtime
  try {
    createHash(algorithm)
  } catch {
    throw new TypeError(`Algorithm ${algorithm} not supported.`)
  }
}

function buildHashFn (algorithm = 'sha1', weak = false, hash) {
  const prefix = weak ? 'W/"' : '"'
  let createStreamHash

  if (typeof hash !== 'function') {
    if (algorithm === 'fnv1a') {
      // TODO: remove in next major
      emitDeprecationWarning()
      hash = fnv1a
    } else {
      lazyLoadCreateHash()
      validateAlgorithm(algorithm)
      hash = (payload) => createHash(algorithm).update(payload).digest('base64')
      createStreamHash = () => {
        const hashStream = createHash(algorithm)
        const stream = new Transform({
          transform (chunk, encoding, callback) {
            hashStream.update(chunk)
            callback(null, chunk)
          }
        })

        return {
          stream,
          digest: () => hashStream.digest('base64')
        }
      }
    }
  }

  if (!createStreamHash) {
    createStreamHash = () => {
      const chunks = []
      const stream = new Transform({
        transform (chunk, encoding, callback) {
          chunks.push(Buffer.from(chunk))
          callback(null, chunk)
        }
      })

      return {
        stream,
        digest: () => hash(Buffer.concat(chunks))
      }
    }
  }

  return {
    hash: (payload) => prefix + hash(payload) + '"',
    createStreamHash: () => {
      const streamHash = createStreamHash()
      return {
        stream: streamHash.stream,
        digest: () => prefix + streamHash.digest() + '"'
      }
    }
  }
}

async function fastifyEtag (app, { algorithm, hashFn, weak, replyWith304 = true, trailer = false }) {
  const { hash, createStreamHash } = buildHashFn(algorithm, weak, hashFn)

  app.addHook('onSend', function (req, reply, payload, done) {
    if (reply.hasTrailer('etag')) {
      done(null, payload)
      return
    }

    let etag = reply.getHeader('etag')
    let newPayload

    // we do not generate with an already existing etag
    if (!etag) {
      if (trailer && typeof payload?.pipe === 'function') {
        const streamHash = createStreamHash()
        payload.once('error', (err) => {
          streamHash.stream.destroy(err)
        })
        reply.trailer('etag', (_reply, _payload, done) => {
          done(null, streamHash.digest())
        })
        done(null, payload.pipe(streamHash.stream))
        return
      }

      // we do not generate etags for anything but strings and buffers
      if (!(typeof payload === 'string' || payload instanceof Buffer)) {
        done(null, newPayload)
        return
      }

      etag = hash(payload)
      if (trailer) {
        reply.trailer('etag', (_reply, _payload, done) => {
          done(null, etag)
        })
      } else {
        reply.header('etag', etag)
      }
    }

    if (replyWith304 && (req.headers['if-none-match'] === etag || req.headers['if-none-match'] === 'W/' + etag || 'W/' + req.headers['if-none-match'] === etag)) {
      if (trailer) {
        reply.removeTrailer('etag')
        reply.header('etag', etag)
      }
      reply.code(304)
      newPayload = null
    }
    done(null, newPayload)
  })
}

module.exports = fp(fastifyEtag, {
  fastify: '5.x',
  name: '@fastify/etag'
})
module.exports.default = fastifyEtag
module.exports.fastifyEtag = fastifyEtag
module.exports.fnv1a = fnv1a
