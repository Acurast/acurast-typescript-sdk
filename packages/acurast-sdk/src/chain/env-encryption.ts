import { getProcessorEncryptionKey } from './env-utils.js'
import type {
  EncKeyCurve,
  EncryptedValue,
  EnvVar,
  JobAssignmentInfo,
  JobEnvironmentEncrypted,
  JobEnvironmentsEncrypted,
} from '../types/env.js'
import { AcurastService } from './acurast-service.js'
import type { AcurastSigner } from './signer.js'
import type { KeyStore } from './key-store.js'
import { JobEnvironmentCrypto } from './env-crypto.js'

/**
 * Encrypts job environment variables and submits them on chain. The
 * encryption itself lives in `JobEnvironmentCrypto`, which needs no chain
 * connection; use it directly when transactions are signed elsewhere.
 */
export class JobEnvironmentService {
  private readonly acurastService: AcurastService
  public readonly crypto: JobEnvironmentCrypto

  constructor(options: { acurastService: AcurastService; keyStore?: KeyStore }) {
    this.acurastService = options.acurastService
    this.crypto = new JobEnvironmentCrypto({ keyStore: options.keyStore })
  }

  public getPublicKey(curve: EncKeyCurve): string | undefined {
    return this.crypto.getPublicKey(curve)
  }

  public setPublicKey(key: string, curve: EncKeyCurve) {
    this.crypto.setPublicKey(key, curve)
  }

  public getPrivateKey(curve: EncKeyCurve): string | undefined {
    return this.crypto.getPrivateKey(curve)
  }

  public setPrivateKey(key: string, curve: EncKeyCurve) {
    this.crypto.setPrivateKey(key, curve)
  }

  public generateSharedSecret(processorPublicKeyHex: string, curve: EncKeyCurve): Promise<string> {
    return this.crypto.generateSharedSecret(processorPublicKeyHex, curve)
  }

  public generateSharedKey(processorPublicKeyHex: string, curve: EncKeyCurve): Promise<Buffer> {
    return this.crypto.generateSharedKey(processorPublicKeyHex, curve)
  }

  public hkdf(
    keyMaterial: Buffer,
    salt: Uint8Array,
    info: Uint8Array,
    length: number,
  ): Promise<ArrayBuffer> {
    return this.crypto.hkdf(keyMaterial, salt, info, length)
  }

  public encrypt(data: string, key: Buffer): EncryptedValue {
    return this.crypto.encrypt(data, key)
  }

  public processEncryptedHex(hex: string): EncryptedValue {
    return this.crypto.processEncryptedHex(hex)
  }

  public decrypt(data: EncryptedValue, key: Buffer): string {
    return this.crypto.decrypt(data, key)
  }

  public async setEnvironmentVariables(
    keyring: AcurastSigner,
    assignment: JobAssignmentInfo,
    jobId: number,
    jobEnvironmentVariables: EnvVar[],
  ) {
    const processorEncryptionKey = getProcessorEncryptionKey(assignment)
    if (processorEncryptionKey === undefined) {
      return undefined
    }
    const jobEnvironment = await this.crypto.encryptEnvironment(
      jobEnvironmentVariables,
      processorEncryptionKey,
    )
    return this.setEnvironment(keyring, jobId, jobEnvironment)
  }

  private async setEnvironment(
    keyring: AcurastSigner,
    jobId: number,
    jobEnvironment: JobEnvironmentEncrypted,
  ): Promise<{ hash: string }> {
    const hash = await this.acurastService.setEnvironment(keyring, jobId, jobEnvironment)
    return { hash: hash.toString() }
  }

  public async setEnvironmentVariablesMulti(
    keyring: AcurastSigner,
    assignments: JobAssignmentInfo[],
    jobId: number,
    jobEnvironmentVariables: EnvVar[],
  ) {
    const jobEnvironments: JobEnvironmentsEncrypted = []

    for (const assignment of assignments) {
      const processorEncryptionKey = getProcessorEncryptionKey(assignment)
      if (processorEncryptionKey !== undefined) {
        jobEnvironments.push({
          processor: assignment.processor,
          jobEnvironment: await this.crypto.encryptEnvironment(
            jobEnvironmentVariables,
            processorEncryptionKey,
          ),
        })
      }
    }

    // Submitting an empty setEnvironments extrinsic would report success while
    // no processor receives the variables.
    if (jobEnvironments.length === 0) {
      throw new Error(
        'No assigned processor has a usable encryption key; the environment variables were not submitted.',
      )
    }

    return this.setEnvironments(keyring, jobId, jobEnvironments)
  }

  private async setEnvironments(
    keyring: AcurastSigner,
    jobId: number,
    jobEnvironments: JobEnvironmentsEncrypted,
  ): Promise<{ hash: string }> {
    const hash = await this.acurastService.setEnvironments(keyring, jobId, jobEnvironments)
    return { hash: hash.toString() }
  }
}
