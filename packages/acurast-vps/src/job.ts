import { convertConfigToJob } from '@acurast/sdk/chain'
import {
  AssignmentStrategyVariant,
  DeploymentRuntime,
  RequiredModules,
  type AcurastProjectConfig,
} from '@acurast/sdk/types'
import { generateTunnelKeypair, computeClientId } from './keypair.js'
import { VPS_IMAGE_PRESETS } from './images.js'
import {
  VPS_DOMAIN_SUFFIX,
  VPS_LABEL_NETWORKS,
  normalizeDomainSuffix,
  normalizeLabel,
} from './domain.js'
import type { VpsRequest, VpsDeploymentPlan } from './types.js'
import { validateSshKey, validateVpsRequest } from './validate.js'

/**
 * IPFS CID of the tunnel bundle shipped in `../tunnel/` (start.sh + tunnel.py +
 * callback.sh + getifaddrs_override.c). The bundle expects the deploy agent to
 * inject `TUNNEL_KEY` (P-256 PKCS#8 base64) and `SSH_AUTHORIZED_KEY`, and
 * points the *primary* Acurast tunnel directly at dropbear on 2222 — so the
 * SSH domain (Let's Encrypt cert included) matches the clientId derived from
 * the TUNNEL_KEY we control, and can be precomputed off-chain.
 *
 * Populated by the release flow: tar `tunnel/` → pin → paste the CID here →
 * publish. The interface in this file and the script version are then locked
 * together per `@acurast/vps` release.
 */
export const TUNNEL_SCRIPT_IPFS = 'ipfs://Qma63vnDMqrdU5hHxxhGHtqr19vNQaphoHqZNQRjoSZnjJ'

/**
 * Build a VPS deployment plan from a `vps: {}` request body:
 * 1. Generates a P-256 keypair and precomputes the tunnel clientId
 * 2. Constructs the Acurast JobRegistration for the Shell/tunnel runtime
 * 3. Returns env vars to inject after the job is matched
 *
 * The request is validated first (see {@link validateVpsRequest}): `sshKey`
 * must be a single-line OpenSSH public key of a supported type, `httpPort` an
 * integer in 1024-65535, `callbackUrl` an `https://` URL, `scriptCid` an
 * `ipfs://Qm...` CIDv0, and `network` / `image` known values. Invalid input
 * throws before any key is generated.
 *
 * Usage:
 *   const plan = buildVpsJob({ sshKey: '...', reward: 48_686_320_000, image: 'ubuntu' })
 *   const txHash = await registerJob(api, signer, plan.job, callback)
 *   // after WaitingForMatch, inject plan.envVars via setEnvVars
 *   return { domain: `https://${plan.domain}`, txHash }
 */
export function buildVpsJob(options: VpsRequest): VpsDeploymentPlan {
  validateVpsRequest(options)

  const scriptCid = options.scriptCid ?? TUNNEL_SCRIPT_IPFS
  if (!scriptCid) {
    throw new Error(
      'No tunnel script IPFS CID configured. Pass scriptCid in the request or set VPS_TUNNEL_SCRIPT_CID in the environment.',
    )
  }

  const imageName = options.image ?? 'ubuntu'
  const image = VPS_IMAGE_PRESETS[imageName]

  const network = options.network ?? 'mainnet'
  const label = options.label !== undefined ? normalizeLabel(options.label) : undefined
  if (label && !VPS_LABEL_NETWORKS.includes(network)) {
    throw new Error(
      `Picked names (label) are not supported on ${network} yet: the relay would refuse the tunnel. Deploy without a label.`,
    )
  }
  const domainSuffix = options.domainSuffix?.trim()
    ? normalizeDomainSuffix(options.domainSuffix)
    : VPS_DOMAIN_SUFFIX[network]
  // tunnel.py reads the suffix from DOMAIN_SUFFIX_<NETWORK>.
  const domainSuffixEnv = `DOMAIN_SUFFIX_${network.toUpperCase()}`

  const tunnelKey = generateTunnelKeypair()
  const clientId = computeClientId(tunnelKey.publicKeyCompressed)
  const domain = `${label ?? clientId}.${domainSuffix}`

  const config: AcurastProjectConfig = {
    projectName: 'acurast-vps',
    fileUrl: scriptCid,
    entrypoint: 'start.sh',
    runtime: DeploymentRuntime.Shell,
    image,
    network,
    onlyAttestedDevices: true,
    // Relative (`msFromNow`) or absolute (`timestamp`) start. The 3-min default
    // lead time is enough for a processor to match and be assigned before the
    // execution window opens; the image is fetched after the job starts, so it
    // doesn't need to be pulled in advance. 30s startDelay still lets a slightly
    // slow processor qualify.
    startAt: options.startAt ?? { msFromNow: 3 * 60 * 1000 },
    assignmentStrategy: { type: AssignmentStrategyVariant.Single },
    execution: {
      type: 'onetime',
      maxExecutionTimeInMs: options.maxExecutionTimeInMs,
    },
    maxAllowedStartDelayInMs: options.maxStartDelayMs ?? 30 * 1000,
    usageLimit: { maxMemory: 0, maxNetworkRequests: 0, maxStorage: 0 },
    numberOfReplicas: 1,
    requiredModules: [RequiredModules.Shell],
    // 0 = no reputation filter (the on-chain config field is required, so an
    // unset VpsRequest.minProcessorReputation maps to the no-filter default).
    minProcessorReputation: options.minProcessorReputation ?? 0,
    maxCostPerExecution: options.reward,
    // buildNumber 128 = Android 1.26.0 (first version with secondaryLocalAddr
    // tunnel support). Passing the raw number avoids depending on the SDK's
    // bundled version map, which lags the on-chain release cadence.
    minProcessorVersions: { android: 128 },
    includeEnvironmentVariables: [
      'TUNNEL_KEY',
      'SSH_AUTHORIZED_KEY',
      'NETWORK',
      'CALLBACK_URL',
      'HTTP_PORT',
      'TUNNEL_LABEL',
      domainSuffixEnv,
    ],
    benchmarkFilters: {
      minRamTotalBytes: options.minMemory,
      minCpuSingleCoreScore: options.minCpuScore,
      minCpuMultiCoreScore: options.minCpuMultiScore,
      minStorageAvailBytes: options.minStorage,
    },
  }

  const job = convertConfigToJob(config)

  const envVars = [
    { key: 'TUNNEL_KEY', value: tunnelKey.privateKeyPkcs8.toString('base64') },
    { key: 'SSH_AUTHORIZED_KEY', value: validateSshKey(options.sshKey) },
    // tunnel.py picks the relay set from NETWORK; without this it exits 1
    { key: 'NETWORK', value: network },
    // Always sent, so the bundle serves the domain returned here even if its
    // own default suffix differs.
    { key: domainSuffixEnv, value: domainSuffix },
  ]
  if (label) {
    envVars.push({ key: 'TUNNEL_LABEL', value: label })
  }
  if (options.callbackUrl) {
    envVars.push({ key: 'CALLBACK_URL', value: options.callbackUrl })
  }
  if (options.httpPort !== undefined) {
    envVars.push({ key: 'HTTP_PORT', value: String(options.httpPort) })
  }

  return { config, job, tunnelKey, clientId, domain, envVars }
}
