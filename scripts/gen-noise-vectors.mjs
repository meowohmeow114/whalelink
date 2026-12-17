// Generates deterministic Noise XX vectors using the exact noise-handshake
// and noise-curve-ed packages used by @hyperswarm/secret-stream.
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const nhDir = 'D:/d2/whalelink/node_modules/.pnpm/noise-handshake@4.2.1_bare-_3b556fc336a590da80ab60cdad55fe19/node_modules/noise-handshake'
const ceDir = 'D:/d2/whalelink/node_modules/.pnpm/noise-curve-ed@2.1.0_bare-b_518277bdfc84be96f4590792bdec3af2/node_modules/noise-curve-ed'
const Noise = require(nhDir + '/noise.js')
const baseCurve = require(ceDir)
const b4a = require(ceDir + '/../b4a')

function seed(n) { return b4a.alloc(32, n) }
function hex(buf) { return Buffer.from(buf).toString('hex') }

function makeCurve(ephemeralSeed) {
  let used = false
  return {
    ...baseCurve,
    generateKeyPair () {
      if (used) throw new Error('unexpected second ephemeral generation')
      used = true
      return baseCurve.generateKeyPair(ephemeralSeed)
    }
  }
}

const initStatic = baseCurve.generateKeyPair(seed(0x11))
const respStatic = baseCurve.generateKeyPair(seed(0x22))
const initCurve = makeCurve(seed(0x33))
const respCurve = makeCurve(seed(0x44))

const init = new Noise('XX', true, initStatic, { curve: initCurve })
const resp = new Noise('XX', false, respStatic, { curve: respCurve })
init.initialise(b4a.alloc(0), respStatic.publicKey)
resp.initialise(b4a.alloc(0), initStatic.publicKey)

const m1 = init.send()
const m1Hex = hex(m1)
const initEphemeralPublic = hex(init.e.publicKey)
resp.recv(m1)
const m2 = resp.send()
const m2Hex = hex(m2)
const respEphemeralPublic = hex(resp.e.publicKey)
init.recv(m2)
const m3 = init.send()
const m3Hex = hex(m3)
resp.recv(m3)

if (!init.complete || !resp.complete) throw new Error('handshake did not complete')

const vector = {
  initiatorStaticSeed: hex(seed(0x11)),
  responderStaticSeed: hex(seed(0x22)),
  initiatorEphemeralSeed: hex(seed(0x33)),
  responderEphemeralSeed: hex(seed(0x44)),
  initiatorStaticPublic: hex(initStatic.publicKey),
  responderStaticPublic: hex(respStatic.publicKey),
  initiatorEphemeralPublic: initEphemeralPublic,
  responderEphemeralPublic: respEphemeralPublic,
  message1: m1Hex,
  message2: m2Hex,
  message3: m3Hex,
  handshakeHash: hex(init.hash),
  initiatorTx: hex(init.tx),
  initiatorRx: hex(init.rx),
  responderTx: hex(resp.tx),
  responderRx: hex(resp.rx)
}
writeFileSync(process.argv[2] || 'native/tests/noise_vectors.json', JSON.stringify(vector, null, 2) + '\n')
console.log(JSON.stringify(vector, null, 2))
