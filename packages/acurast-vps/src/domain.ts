/**
 * Default tunnel domain suffix per network. Mirrors the `NETWORKS` table of the
 * pinned tunnel bundle (`tunnel/tunnel.py`): each suffix resolves to the relays
 * the bundle connects to.
 */
export const VPS_DOMAIN_SUFFIX = {
  mainnet: 'acu.run',
  canary: 'canary.acu.run',
} as const

export type VpsNetwork = keyof typeof VPS_DOMAIN_SUFFIX

/**
 * Zones of the on-chain name registry where a picked name (`label`) can be
 * used, per network. An empty list means the network does not support labels:
 * the default suffix of mainnet, `acu.run`, is not a registry zone, so the relay
 * would refuse a label there.
 *
 * Only zones whose DNS points at the relays the tunnel bundle connects to
 * belong here; being registered on chain is not enough.
 */
export const VPS_LABEL_ZONES: Readonly<Record<VpsNetwork, readonly string[]>> = {
  mainnet: [],
  canary: ['canary.acu.run', 'acurast.test.acu.run'],
}

const LABEL_CHARS = /^[a-z0-9-]+$/
const CLIENT_ID = /^[0-9a-f]{16}$/

/**
 * Lowercase a label and check it against the rules of the on-chain name
 * registry: 3–63 chars of `[a-z0-9-]`, no leading or trailing `-`, no `xn--`
 * prefix, and not exactly 16 hex chars (that form is a tunnel client id).
 *
 * Whether the label is claimed, reserved or banned is only known on chain;
 * the relay refuses the tunnel if the deploying account does not own it.
 *
 * @returns the lowercased label
 * @throws if the label breaks a rule
 */
export function normalizeLabel(label: string): string {
  if (typeof label !== 'string') throw new Error('Invalid label: it must be a string')
  const value = label.trim().toLowerCase()
  const fail = (reason: string): never => {
    throw new Error(`Invalid label "${label}": ${reason}`)
  }
  if (value.length < 3 || value.length > 63) fail('it must be 3 to 63 characters long')
  if (!LABEL_CHARS.test(value)) fail('only letters, digits and "-" are allowed')
  if (value.startsWith('-') || value.endsWith('-')) fail('it must not start or end with "-"')
  if (value.startsWith('xn--')) fail('it must not start with "xn--"')
  if (CLIENT_ID.test(value)) fail('16 hex characters are reserved for tunnel client ids')
  return value
}

const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * Normalize a tunnel domain suffix: trim, lowercase and drop one trailing dot,
 * then check it is a valid hostname of at least two labels (`example.com`).
 *
 * Use it before comparing or hashing a suffix: the `_acu.<suffix>` TXT value
 * ({@link suffixTxtValue}) hashes the suffix byte for byte, so `Example.COM.`
 * and `example.com` would otherwise expect different records.
 *
 * @returns the normalized suffix
 * @throws if the suffix is not a valid hostname
 */
export function normalizeDomainSuffix(suffix: string): string {
  if (typeof suffix !== 'string') throw new Error('Invalid domain suffix: it must be a string')
  const value = suffix.trim().toLowerCase().replace(/\.$/, '')
  const fail = (reason: string): never => {
    throw new Error(`Invalid domain suffix "${suffix}": ${reason}`)
  }
  if (value.length === 0 || value.length > 253) fail('it must be 1 to 253 characters long')
  const labels = value.split('.')
  if (labels.length < 2) fail('it needs at least two labels, e.g. "example.com"')
  for (const part of labels) {
    if (!HOST_LABEL.test(part)) {
      fail(
        `"${part}" is not a valid hostname label (1 to 63 of a-z, 0-9 and "-", not starting or ending with "-")`,
      )
    }
  }
  return value
}

/** The normalized parts of a VPS domain. */
export interface VpsDomainParts {
  network: VpsNetwork
  label?: string
  domainSuffix: string
}

/**
 * Normalize the label and domain suffix of a request and check that the relays
 * of its network can serve the combination. An empty suffix means the default
 * one of the network.
 *
 * @throws if the label or the suffix is malformed, or if the tunnel could not
 * be reached: a label outside the label zones of the network
 * ({@link VPS_LABEL_ZONES}), or a suffix that belongs to another network, whose
 * DNS points at relays the job does not use
 */
export function resolveVpsDomain(request: {
  network?: VpsNetwork
  label?: string
  domainSuffix?: string
}): VpsDomainParts {
  const network = request.network ?? 'mainnet'
  const zones = VPS_LABEL_ZONES[network]

  const label = request.label === undefined ? undefined : normalizeLabel(request.label)
  const isUnset =
    request.domainSuffix == null ||
    (typeof request.domainSuffix === 'string' && request.domainSuffix.trim() === '')
  const domainSuffix = isUnset
    ? VPS_DOMAIN_SUFFIX[network]
    : normalizeDomainSuffix(request.domainSuffix as string)

  if (label !== undefined && zones.length === 0) {
    throw new Error(
      `Picked names (label) are not supported on ${network} yet: the relay would refuse the tunnel. Deploy without a label.`,
    )
  }
  for (const other of Object.keys(VPS_DOMAIN_SUFFIX) as VpsNetwork[]) {
    if (other === network) continue
    if (
      domainSuffix === VPS_DOMAIN_SUFFIX[other] ||
      VPS_LABEL_ZONES[other].includes(domainSuffix)
    ) {
      throw new Error(
        `Invalid domain suffix: ${domainSuffix} belongs to ${other}, whose relays a ${network} deployment does not connect to.`,
      )
    }
  }
  if (label !== undefined && !zones.includes(domainSuffix)) {
    throw new Error(
      `Invalid domain suffix for a label: "${domainSuffix}" is not a known label zone on ${network}, so the relay would refuse the tunnel. Use one of: ${zones.join(', ')}.`,
    )
  }
  return { network, label, domainSuffix }
}
