import pkg from 'elliptic'
const { ec } = pkg

// Only `createCipheriv`, `createDecipheriv` and `randomBytes` are used from this
// module, so it works with `crypto-browserify` in browser bundles.
import * as crypto from 'crypto'

// HKDF uses @noble/hashes and not Web Crypto: `crypto-browserify` has no `subtle`,
// `globalThis.crypto` is missing in Node 18, and `crypto.subtle` is missing on
// browser pages served over plain http.
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha2'

import type {
  EncKeyCurve,
  EncryptedValue,
  EnvVar,
  JobEnvironmentEncrypted,
  ProcessorEncryptionKey,
} from '../types/env.js'
import type { KeyStore } from './key-store.js'
import { InMemoryKeyStore } from './key-store.js'

type KeyPair = ReturnType<InstanceType<typeof ec>['genKeyPair']>

/**
 * Encryption of job environment variables, independent of any chain connection.
 *
 * Holds the consumer's ECDH key pair per curve in a `KeyStore` and derives the
 * AES-256-GCM key shared with a processor. Usable in Node and in browsers whose
 * bundler aliases `crypto` to a polyfill such as `crypto-browserify`.
 *
 * Storage ids: `privateKey_<curve>` / `publicKey_<curve>`. For `p256`, the
 * legacy ids `privateKey` / `publicKey` are used when they already exist.
 */
export class JobEnvironmentCrypto {
  private readonly keyStore: KeyStore

  constructor(options: { keyStore?: KeyStore } = {}) {
    this.keyStore = options.keyStore ?? new InMemoryKeyStore()
  }

  private keyStorageId(type: 'publicKey' | 'privateKey', curve: EncKeyCurve): string {
    return curve === 'p256' && this.keyStore.getItem(type)
      ? type // backwards compatibility
      : `${type}_${curve}`
  }

  public getPublicKey(curve: EncKeyCurve): string | undefined {
    return this.keyStore.getItem(this.keyStorageId('publicKey', curve)) ?? undefined
  }

  public setPublicKey(key: string, curve: EncKeyCurve): void {
    this.keyStore.setItem(this.keyStorageId('publicKey', curve), key)
  }

  public getPrivateKey(curve: EncKeyCurve): string | undefined {
    return this.keyStore.getItem(this.keyStorageId('privateKey', curve)) ?? undefined
  }

  public setPrivateKey(key: string, curve: EncKeyCurve): void {
    this.keyStore.setItem(this.keyStorageId('privateKey', curve), key)
  }

  /** Loads the stored key pair for `curve`, or generates and stores a new one. */
  private getOrCreateKeyPair(curve: EncKeyCurve): KeyPair {
    const EC = new ec(curve)
    const storedPrivateKeyHex = this.getPrivateKey(curve)
    if (storedPrivateKeyHex) {
      return EC.keyFromPrivate(storedPrivateKeyHex, 'hex')
    }
    const keyPair = EC.genKeyPair()
    this.setPrivateKey(keyPair.getPrivate('hex'), curve)
    this.setPublicKey(keyPair.getPublic(true, 'hex'), curve)
    return keyPair
  }

  /**
   * Returns the compressed consumer public key (hex) for `curve`, generating and
   * storing a key pair first if none exists.
   *
   * Always derived from the private key: the stored public key can belong to
   * another private key (e.g. after `setPrivateKey` alone), and the processor
   * could then not decrypt the values.
   */
  public getOrCreatePublicKey(curve: EncKeyCurve): string {
    return this.getOrCreateKeyPair(curve).getPublic(true, 'hex')
  }

  /** ECDH shared secret (32 bytes, hex) between the consumer key and `processorPublicKeyHex`. */
  public async generateSharedSecret(
    processorPublicKeyHex: string,
    curve: EncKeyCurve,
  ): Promise<string> {
    return this.sharedSecret(this.getOrCreateKeyPair(curve), processorPublicKeyHex, curve).toString(
      'hex',
    )
  }

  private sharedSecret(
    keyPair: KeyPair,
    processorPublicKeyHex: string,
    curve: EncKeyCurve,
  ): Buffer {
    const processorKey = new ec(curve).keyFromPublic(processorPublicKeyHex, 'hex')
    const sharedSecret = keyPair.derive(processorKey.getPublic())
    // Pad to 32 bytes: without a length, toArray() drops leading zero bytes and
    // the derived key no longer matches the processor's (~1 in 256 key pairs).
    return Buffer.from(sharedSecret.toArray('be', 32))
  }

  /** AES-256 key shared with the processor: HKDF-SHA256 over the ECDH secret. */
  public async generateSharedKey(
    processorPublicKeyHex: string,
    curve: EncKeyCurve,
  ): Promise<Buffer> {
    const keyPair = this.getOrCreateKeyPair(curve)
    const sharedSecret = this.sharedSecret(keyPair, processorPublicKeyHex, curve)
    const sharedSecretSalt = Buffer.alloc(16)

    const publicKey = Buffer.from(keyPair.getPublic(true, 'hex'), 'hex')
    const processorPublicKey = Buffer.from(processorPublicKeyHex, 'hex')

    const publicKeys = [publicKey, processorPublicKey].sort((a, b) => {
      if (a.length !== b.length) {
        return a.length - b.length
      } else {
        for (let i = 0; i < a.length; i++) {
          if (a[i] !== b[i]) {
            return a[i] - b[i]
          }
        }
        return 0
      }
    })

    const sharedCurveName =
      curve === 'p256' ? 'secp256r1' : curve === 'secp256k1' ? 'secp256k1' : ''

    const info = Buffer.concat([
      Buffer.from(`ECDH ${sharedCurveName} AES-256-GCM-SIV`, 'utf-8'),
      ...publicKeys,
    ])

    const derivedKey = await this.hkdf(sharedSecret, sharedSecretSalt, info, 32)
    return Buffer.from(derivedKey)
  }

  public async hkdf(
    keyMaterial: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    length: number,
  ): Promise<ArrayBuffer> {
    const okm = hkdf(
      sha256,
      new Uint8Array(keyMaterial),
      new Uint8Array(salt),
      new Uint8Array(info),
      length,
    )
    return new Uint8Array(okm).buffer
  }

  public encrypt(data: string, key: Buffer): EncryptedValue {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)

    let encrypted = cipher.update(data, 'utf8', 'hex')
    encrypted += cipher.final('hex')

    return {
      ciphertext: encrypted,
      iv: iv.toString('hex'),
      authTag: cipher.getAuthTag().toString('hex'),
    }
  }

  /** Splits `iv (12 bytes) || ciphertext || authTag (16 bytes)` hex into its parts. */
  public processEncryptedHex(hex: string): EncryptedValue {
    hex = hex.replace('0x', '')
    const iv: string = hex.substring(0, 24)
    const ciphertext: string = hex.substring(24, hex.length - 32)
    const authTag: string = hex.substring(hex.length - 32)
    return { ciphertext, iv, authTag }
  }

  public decrypt(data: EncryptedValue, key: Buffer): string {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(data.iv, 'hex'))
    decipher.setAuthTag(Buffer.from(data.authTag, 'hex'))

    let decrypted = decipher.update(data.ciphertext, 'hex', 'utf8')
    decrypted += decipher.final('utf8')
    return decrypted
  }

  /**
   * Encrypts `variables` for the processor owning `processorKey`. The result
   * carries the consumer public key the processor needs to derive the same key.
   */
  public async encryptEnvironment(
    variables: EnvVar[],
    processorKey: ProcessorEncryptionKey,
  ): Promise<JobEnvironmentEncrypted> {
    const sharedKey = await this.generateSharedKey(processorKey.publicKey, processorKey.curve)
    return {
      publicKey: this.getOrCreatePublicKey(processorKey.curve),
      variables: variables.map((envVar) => ({
        key: envVar.key,
        encryptedValue: this.encrypt(envVar.value, sharedKey),
      })),
    }
  }
}
