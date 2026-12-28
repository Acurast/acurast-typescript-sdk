import * as crypto from 'crypto'

import { JobEnvironmentCrypto } from '../src/chain/env-crypto.js'
import { JobEnvironmentService } from '../src/chain/env-encryption.js'
import { InMemoryKeyStore } from '../src/chain/key-store.js'
import type { AcurastService } from '../src/chain/acurast-service.js'
import type { AcurastSigner } from '../src/chain/signer.js'
import type { EncKeyCurve, JobAssignmentInfo, JobEnvironmentsEncrypted } from '../src/types/env.js'

const CURVES: { curve: EncKeyCurve; nodeCurve: string; label: string }[] = [
  { curve: 'p256', nodeCurve: 'prime256v1', label: 'secp256r1' },
  { curve: 'secp256k1', nodeCurve: 'secp256k1', label: 'secp256k1' },
]

function processorKeyPair(nodeCurve: string) {
  const processor = crypto.createECDH(nodeCurve)
  processor.generateKeys()
  return { processor, publicKey: processor.getPublicKey('hex', 'compressed') }
}

/** Key the processor derives, computed only with Node's crypto (incl. `hkdfSync`). */
function processorSideKey(
  processor: crypto.ECDH,
  consumerPublicKeyHex: string,
  processorPublicKeyHex: string,
  label: string,
): Buffer {
  const consumerPublicKey = Buffer.from(consumerPublicKeyHex, 'hex')
  const secret = processor.computeSecret(consumerPublicKey)
  const publicKeys = [consumerPublicKey, Buffer.from(processorPublicKeyHex, 'hex')].sort((a, b) =>
    a.length !== b.length ? a.length - b.length : Buffer.compare(a, b),
  )
  const info = Buffer.concat([Buffer.from(`ECDH ${label} AES-256-GCM-SIV`, 'utf-8'), ...publicKeys])
  return Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(16), info, 32))
}

describe('JobEnvironmentCrypto', () => {
  test('hkdf matches Node hkdfSync', async () => {
    const ikm = crypto.randomBytes(32)
    const info = crypto.randomBytes(40)
    const okm = await new JobEnvironmentCrypto().hkdf(ikm, Buffer.alloc(16), info, 32)
    expect(Buffer.from(okm)).toEqual(
      Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(16), info, 32)),
    )
  })

  describe.each(CURVES)('$curve', ({ curve, nodeCurve, label }) => {
    test('works with only a KeyStore and creates the key pair once', async () => {
      const keyStore = new InMemoryKeyStore()
      const envCrypto = new JobEnvironmentCrypto({ keyStore })

      expect(envCrypto.getPublicKey(curve)).toBeUndefined()
      const publicKey = envCrypto.getOrCreatePublicKey(curve)
      expect(publicKey).toMatch(/^0[23][0-9a-f]{64}$/)
      expect(keyStore.getItem(`publicKey_${curve}`)).toBe(publicKey)
      expect(keyStore.getItem(`privateKey_${curve}`)).toMatch(/^[0-9a-f]+$/)

      // Same store, new instance: the stored key pair is reused.
      expect(new JobEnvironmentCrypto({ keyStore }).getOrCreatePublicKey(curve)).toBe(publicKey)
    })

    test('encryptEnvironment round-trips with the processor-derived key', async () => {
      const envCrypto = new JobEnvironmentCrypto({ keyStore: new InMemoryKeyStore() })
      const { processor, publicKey: processorPublicKey } = processorKeyPair(nodeCurve)

      const env = await envCrypto.encryptEnvironment(
        [
          { key: 'A', value: 'first' },
          { key: 'B', value: 'üñíçødé ✓' },
        ],
        { publicKey: processorPublicKey, curve },
      )

      expect(env.publicKey).toBe(envCrypto.getPublicKey(curve))
      const key = processorSideKey(processor, env.publicKey, processorPublicKey, label)
      expect(env.variables.map((v) => [v.key, envCrypto.decrypt(v.encryptedValue, key)])).toEqual([
        ['A', 'first'],
        ['B', 'üñíçødé ✓'],
      ])

      // processEncryptedHex parses the on-chain `iv || ciphertext || authTag` layout.
      const { iv, ciphertext, authTag } = env.variables[0]!.encryptedValue
      const parsed = envCrypto.processEncryptedHex(`0x${iv}${ciphertext}${authTag}`)
      expect(parsed).toEqual({ iv, ciphertext, authTag })
      expect(envCrypto.decrypt(parsed, key)).toBe('first')
    })

    test('generateSharedSecret matches Node ECDH', async () => {
      const envCrypto = new JobEnvironmentCrypto()
      const { processor, publicKey: processorPublicKey } = processorKeyPair(nodeCurve)
      const secret = await envCrypto.generateSharedSecret(processorPublicKey, curve)
      const consumerPublicKey = Buffer.from(envCrypto.getPublicKey(curve)!, 'hex')
      expect(secret).toBe(processor.computeSecret(consumerPublicKey).toString('hex'))
    })
  })

  test('honors legacy p256 storage ids (privateKey / publicKey)', async () => {
    const legacy = crypto.createECDH('prime256v1')
    legacy.generateKeys()
    const legacyPublicKey = legacy.getPublicKey('hex', 'compressed')

    const keyStore = new InMemoryKeyStore()
    keyStore.setItem('privateKey', legacy.getPrivateKey('hex'))
    keyStore.setItem('publicKey', legacyPublicKey)

    const envCrypto = new JobEnvironmentCrypto({ keyStore })
    expect(envCrypto.getPrivateKey('p256')).toBe(legacy.getPrivateKey('hex'))
    expect(envCrypto.getOrCreatePublicKey('p256')).toBe(legacyPublicKey)

    const { processor, publicKey: processorPublicKey } = processorKeyPair('prime256v1')
    const env = await envCrypto.encryptEnvironment([{ key: 'K', value: 'v' }], {
      publicKey: processorPublicKey,
      curve: 'p256',
    })
    expect(env.publicKey).toBe(legacyPublicKey)
    const key = processorSideKey(processor, legacyPublicKey, processorPublicKey, 'secp256r1')
    expect(envCrypto.decrypt(env.variables[0]!.encryptedValue, key)).toBe('v')

    // No new keys were written next to the legacy ones.
    expect(keyStore.getItem('privateKey_p256')).toBeNull()
    expect(keyStore.getItem('publicKey_p256')).toBeNull()
  })

  // Node 18 has no `globalThis.crypto`, and browser pages served over plain
  // http have no `crypto.subtle`.
  describe('without Web Crypto', () => {
    const webCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!

    beforeEach(() => {
      Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true })
    })

    afterEach(() => {
      Object.defineProperty(globalThis, 'crypto', webCrypto)
    })

    test.each(CURVES)('the processor can decrypt ($curve)', async ({ curve, nodeCurve, label }) => {
      expect(globalThis.crypto).toBeUndefined()
      const envCrypto = new JobEnvironmentCrypto()
      const { processor, publicKey: processorPublicKey } = processorKeyPair(nodeCurve)

      const env = await envCrypto.encryptEnvironment([{ key: 'K', value: 'v' }], {
        publicKey: processorPublicKey,
        curve,
      })

      const key = processorSideKey(processor, env.publicKey, processorPublicKey, label)
      expect(envCrypto.decrypt(env.variables[0]!.encryptedValue, key)).toBe('v')
    })
  })

  // The processor derives its key from the public key that is sent along, so it
  // must belong to the private key used for encrypting, whatever is stored.
  describe('stored public key does not match the private key', () => {
    const p256KeyPair = () => {
      const ecdh = crypto.createECDH('prime256v1')
      ecdh.generateKeys()
      return {
        privateKey: ecdh.getPrivateKey('hex').padStart(64, '0'),
        publicKey: ecdh.getPublicKey('hex', 'compressed'),
        uncompressedPublicKey: ecdh.getPublicKey('hex'),
      }
    }
    const used = p256KeyPair()
    const other = p256KeyPair()

    test.each<[string, Record<string, string>]>([
      ['no public key stored', { privateKey_p256: used.privateKey }],
      [
        'public key of another private key',
        { privateKey_p256: used.privateKey, publicKey_p256: other.publicKey },
      ],
      [
        'legacy private key next to a newer key pair',
        {
          privateKey: used.privateKey,
          privateKey_p256: other.privateKey,
          publicKey_p256: other.publicKey,
        },
      ],
      [
        'uncompressed public key',
        { privateKey_p256: used.privateKey, publicKey_p256: used.uncompressedPublicKey },
      ],
    ])('%s: the processor can decrypt', async (_name, stored) => {
      const keyStore = new InMemoryKeyStore()
      Object.entries(stored).forEach(([id, value]) => keyStore.setItem(id, value))
      const { processor, publicKey: processorPublicKey } = processorKeyPair('prime256v1')

      let submitted: JobEnvironmentsEncrypted = []
      const service = new JobEnvironmentService({
        acurastService: {
          setEnvironments: async (
            _signer: AcurastSigner,
            _jobId: number,
            environments: JobEnvironmentsEncrypted,
          ) => {
            submitted = environments
            return '0xhash'
          },
        } as unknown as AcurastService,
        keyStore,
      })
      await service.setEnvironmentVariablesMulti(
        {} as AcurastSigner,
        [
          {
            id: [{ acurast: 'owner' }, 1],
            processor: 'processor',
            assignment: { pubKeys: [{ SECP256r1Encryption: `0x${processorPublicKey}` }] },
          } as unknown as JobAssignmentInfo,
        ],
        1,
        [{ key: 'K', value: 'v' }],
      )

      const env = submitted[0]!.jobEnvironment
      expect(env.publicKey).toBe(used.publicKey)
      const key = processorSideKey(processor, env.publicKey, processorPublicKey, 'secp256r1')
      expect(service.decrypt(env.variables[0]!.encryptedValue, key)).toBe('v')
    })
  })

  test('JobEnvironmentService delegates to the same key store', async () => {
    const keyStore = new InMemoryKeyStore()
    const service = new JobEnvironmentService({ acurastService: {} as AcurastService, keyStore })
    const { publicKey: processorPublicKey } = processorKeyPair('secp256k1')

    const serviceKey = await service.generateSharedKey(processorPublicKey, 'secp256k1')
    const cryptoKey = await new JobEnvironmentCrypto({ keyStore }).generateSharedKey(
      processorPublicKey,
      'secp256k1',
    )
    expect(serviceKey).toEqual(cryptoKey)
    expect(service.getPublicKey('secp256k1')).toBe(keyStore.getItem('publicKey_secp256k1'))
  })
})
