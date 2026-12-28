import type { AcurastProjectConfig, JobRegistration } from '@acurast/sdk/types'
import type { VpsImageName } from './images.js'

export type { JobRegistration, AcurastProjectConfig }

export interface VpsKeypair {
  /** PKCS8 DER-encoded P-256 private key (passed to tunnel script as TUNNEL_KEY env var, base64-encoded) */
  privateKeyPkcs8: Buffer
  /** SEC1 compressed P-256 public key (33 bytes) — used to derive the tunnel clientId */
  publicKeyCompressed: Buffer
}

/** Parameters accepted in the `vps: {}` request body key */
export interface VpsRequest {
  /**
   * SSH public key installed into dropbear's authorized_keys: one OpenSSH
   * public key line (`<type> <base64> [comment]`). Multi-line values and
   * `authorized_keys` options are rejected.
   */
  sshKey: string
  /** Image preset (default: 'ubuntu') */
  image?: VpsImageName
  /** Minimum total RAM bytes (mapped to acurastCompute benchmark filter) */
  minMemory?: number
  /** Minimum CPU single-core benchmark score */
  minCpuScore?: number
  /** Minimum CPU multi-core benchmark score */
  minCpuMultiScore?: number
  /** Minimum available storage bytes (mapped to acurastCompute benchmark filter) */
  minStorage?: number
  /** Minimum processor reputation (0..1_000_000 scale; default: 0 = no filter) */
  minProcessorReputation?: number
  /**
   * Reward per execution in ACU micro-units. Required — there is no default,
   * since the right price is deployment- and market-specific and silently
   * defaulting risks over- or under-paying.
   */
  reward: number
  /** Target network (default: 'mainnet') */
  network?: 'mainnet' | 'canary'
  /**
   * Name claimed on chain (e.g. `myapp`) in the zone given by `domainSuffix`, by
   * default `canary.acu.run`. The VPS is then served at `<label>.<suffix>`
   * instead of `<clientId>.<suffix>`.
   * The deploying account must own the name, or the relay refuses the tunnel.
   * Checked against the registry's label rules and lowercased. Canary only for
   * now: `buildVpsJob` throws if it is set on mainnet, or together with a
   * `domainSuffix` that is not in `VPS_LABEL_ZONES` for the network.
   *
   * Every deployment orders a new Let's Encrypt certificate for the same name.
   * Let's Encrypt normally issues at most 5 per name in 7 days, so redeploying
   * one label more often than that can leave the VPS unreachable.
   */
  label?: string
  /**
   * Tunnel domain suffix (default: `acu.run` on mainnet,
   * `canary.acu.run` on canary). A suffix of your own needs the DNS records
   * described in the tunnel docs (wildcard to the relays + `_acu` TXT record).
   * The default suffix and the label zones of the other network are rejected.
   */
  domainSuffix?: string
  /** Override tunnel script IPFS CID (mainly for testing); must be `ipfs://Qm...` */
  scriptCid?: string
  /**
   * Optional webhook URL — receives `log`/`started`/`error` JSON events from
   * the tunnel bundle. Must be `https://`.
   */
  callbackUrl?: string
  /**
   * If set, install sslh in the bundle and expose an HTTP endpoint on the
   * same subdomain via protocol multiplexing. The VPS domain
   * then serves both SSH (via the ProxyCommand recipe) and plain HTTP on this
   * port. Small (~200ms) connect-time delay for SSH; no effect on HTTP.
   * Must be an integer in 1024-65535 (proot sandbox constraint).
   */
  httpPort?: number
  /**
   * When the execution window opens — either relative (`{ msFromNow }`) or
   * absolute (`{ timestamp }`, Unix epoch ms number or `new Date(...)` string).
   * Defaults to `{ msFromNow: 3 * 60_000 }`. Must leave enough lead time for a
   * processor to match (the SDK requires >= 2 min from now).
   */
  startAt?: AcurastProjectConfig['startAt']
  /** Max ms a processor may start after startAt and still qualify (default: 30_000) */
  maxStartDelayMs?: number
  /**
   * How long the VPS is allowed to run before the processor tears it down.
   * Setup time is part of running time. Required — there is no default, since
   * it bounds the total cost and the right window is deployment-specific.
   */
  maxExecutionTimeInMs: number
}

export interface VpsDeploymentPlan {
  /**
   * The `AcurastProjectConfig` used to build the job — pass alongside `job`
   * to `@acurast/sdk`'s `deployProjectCore`, which uses it for benchmark
   * min-metrics + env-var scheduling relative to `startTime`.
   */
  config: AcurastProjectConfig
  /** Ready to pass to @acurast/sdk registerJob() or deployProjectCore() */
  job: JobRegistration
  /** P-256 keypair for the primary Let's Encrypt tunnel connection */
  tunnelKey: VpsKeypair
  /** Precomputed tunnel clientId: hex(sha256(compressedPubkey)[0..8]) */
  clientId: string
  /**
   * Domain the VPS is served at: `<label>.<suffix>` when a label is set,
   * otherwise `<clientId>.<suffix>`.
   * SSH: ssh -o ProxyCommand='openssl s_client -quiet -servername <domain> -connect <domain>:443' root@<domain>
   */
  domain: string
  /** Suffix of `domain`: pass it to `probeVpsReady` as `domainSuffix` */
  domainSuffix: string
  /** Env vars to inject via @acurast/sdk setEnvVars after job is matched */
  envVars: { key: string; value: string }[]
}
