import * as crypto from 'crypto'

import { JobEnvironmentService } from '../src/chain/env-encryption.js'
import { InMemoryKeyStore } from '../src/chain/key-store.js'
import type { AcurastService } from '../src/chain/acurast-service.js'
import type { EncKeyCurve, JobAssignmentInfo } from '../src/types/env.js'
import type { AcurastSigner } from '../src/chain/signer.js'

/**
 * Key pairs chosen so that the ECDH shared secret starts with 0x00.
 * Before the fix, the SDK dropped that leading byte, hashed a 31-byte secret,
 * and produced env values the processor could not decrypt (~1 in 256 pairs).
 */
const CONSUMER_PRIVATE_KEY = '11'.repeat(32)

const VECTORS: {
  curve: EncKeyCurve
  nodeCurve: string
  label: string
  processorPrivateKey: string
  processorPublicKey: string
  sharedSecret: string
}[] = [
  {
    curve: 'p256',
    nodeCurve: 'prime256v1',
    label: 'secp256r1',
    processorPrivateKey: '220000000000000000000000000000000000000000000000000000000000010f',
    processorPublicKey: '035f08e2152c7ff378e23e3de55910b43e041098a8defbedac0d371cf43f5e5b91',
    sharedSecret: '00f517947aea482cfa45d794bd6dc5271b1cecd008885d2dd4b9b04b5593a98f',
  },
  {
    curve: 'secp256k1',
    nodeCurve: 'secp256k1',
    label: 'secp256k1',
    processorPrivateKey: '2200000000000000000000000000000000000000000000000000000000000071',
    processorPublicKey: '02f6d434608014e0cffdf42c8bbc468d54b3c2120dc2b34907642d692455dfd1f9',
    sharedSecret: '00572ee3c227a9271adc8d59a26645812d6635c9e0353d88a9ed4e1300d90f93',
  },
]

function serviceWithConsumerKey(curve: EncKeyCurve): JobEnvironmentService {
  const service = new JobEnvironmentService({
    acurastService: {} as AcurastService,
    keyStore: new InMemoryKeyStore(),
  })
  service.setPrivateKey(CONSUMER_PRIVATE_KEY, curve)
  return service
}

/** Processor-side key derivation, written independently of the SDK using Node's OpenSSL ECDH. */
function processorSideKey(v: (typeof VECTORS)[number]): Buffer {
  const processor = crypto.createECDH(v.nodeCurve)
  processor.setPrivateKey(Buffer.from(v.processorPrivateKey, 'hex'))

  const consumer = crypto.createECDH(v.nodeCurve)
  consumer.setPrivateKey(Buffer.from(CONSUMER_PRIVATE_KEY, 'hex'))
  const consumerPublicKey = consumer.getPublicKey(undefined, 'compressed')

  const secret = processor.computeSecret(consumerPublicKey)
  const publicKeys = [consumerPublicKey, Buffer.from(v.processorPublicKey, 'hex')].sort((a, b) =>
    a.length !== b.length ? a.length - b.length : Buffer.compare(a, b),
  )
  const info = Buffer.concat([
    Buffer.from(`ECDH ${v.label} AES-256-GCM-SIV`, 'utf-8'),
    ...publicKeys,
  ])

  return Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(16), info, 32))
}

describe.each(VECTORS)('env encryption with a leading-zero ECDH secret ($curve)', (v) => {
  test('vector secret really starts with 0x00', () => {
    const processor = crypto.createECDH(v.nodeCurve)
    processor.setPrivateKey(Buffer.from(v.processorPrivateKey, 'hex'))
    const consumer = crypto.createECDH(v.nodeCurve)
    consumer.setPrivateKey(Buffer.from(CONSUMER_PRIVATE_KEY, 'hex'))

    expect(processor.computeSecret(consumer.getPublicKey()).toString('hex')).toBe(v.sharedSecret)
  })

  test('generateSharedSecret keeps all 32 bytes', async () => {
    const service = serviceWithConsumerKey(v.curve)
    const secret = await service.generateSharedSecret(v.processorPublicKey, v.curve)

    expect(secret).toBe(v.sharedSecret)
    expect(Buffer.from(secret, 'hex')).toHaveLength(32)
  })

  test('processor can decrypt a value the SDK encrypted', async () => {
    const service = serviceWithConsumerKey(v.curve)
    const sdkKey = await service.generateSharedKey(v.processorPublicKey, v.curve)
    const encrypted = service.encrypt('secret value', sdkKey)

    expect(service.decrypt(encrypted, processorSideKey(v))).toBe('secret value')
  })
})

const assignment = (pubKeys: unknown[]): JobAssignmentInfo =>
  ({
    id: [{ acurast: 'owner' }, 1],
    processor: '5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY',
    assignment: { pubKeys },
  }) as unknown as JobAssignmentInfo

describe('JobEnvironmentService.setEnvironmentVariablesMulti', () => {
  it('does not submit an empty setEnvironments extrinsic when no processor has an encryption key', async () => {
    const setEnvironments = jest.fn(async () => '0xhash')
    const service = new JobEnvironmentService({
      acurastService: { setEnvironments } as unknown as AcurastService,
    })

    await expect(
      service.setEnvironmentVariablesMulti(
        {} as AcurastSigner,
        // A processor that only published a non-encryption key.
        [assignment([{ SECP256k1: '0x02abcdef' }]), assignment([])],
        1,
        [{ key: 'API_KEY', value: 'secret' }],
      ),
    ).rejects.toThrow('No assigned processor has a usable encryption key')
    expect(setEnvironments).not.toHaveBeenCalled()
  })
})
