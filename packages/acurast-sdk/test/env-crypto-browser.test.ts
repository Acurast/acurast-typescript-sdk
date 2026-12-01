// Simulate a browser bundle where `crypto` is aliased to crypto-browserify,
// which has no `subtle`: HKDF must come from `globalThis.crypto.subtle`.
jest.mock('crypto', () => ({
  ...jest.requireActual('crypto'),
  subtle: undefined,
  webcrypto: undefined,
}))

import * as nodeCrypto from 'crypto'

import { JobEnvironmentCrypto } from '../src/chain/env-crypto.js'

test('the mocked crypto module has no subtle', () => {
  expect((nodeCrypto as { subtle?: unknown }).subtle).toBeUndefined()
})

test('hkdf works without the crypto module providing subtle (RFC 5869 test case 1)', async () => {
  const spy = jest.spyOn(globalThis.crypto.subtle, 'deriveBits')
  try {
    const okm = await new JobEnvironmentCrypto().hkdf(
      Buffer.from('0b'.repeat(22), 'hex'),
      Buffer.from('000102030405060708090a0b0c', 'hex'),
      Buffer.from('f0f1f2f3f4f5f6f7f8f9', 'hex'),
      42,
    )
    expect(Buffer.from(okm).toString('hex')).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    )
    expect(spy).toHaveBeenCalledTimes(1)
  } finally {
    spy.mockRestore()
  }
})

test('encrypt/decrypt still work with the mocked crypto module', async () => {
  const envCrypto = new JobEnvironmentCrypto()
  const key = Buffer.alloc(32, 7)
  expect(envCrypto.decrypt(envCrypto.encrypt('hello', key), key)).toBe('hello')
})
