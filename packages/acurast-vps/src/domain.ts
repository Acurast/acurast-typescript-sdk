/**
 * Default tunnel domain suffix per network. Mirrors the `NETWORKS` table of the
 * pinned tunnel bundle (`tunnel/tunnel.py`): each suffix resolves to exactly
 * the relays the bundle connects to. These are also the zones of the on-chain
 * name registry, so a label claimed there is served as `<label>.<suffix>`.
 */
export const VPS_DOMAIN_SUFFIX = {
  mainnet: 'mainnet.acu.run',
  canary: 'canary.acu.run',
} as const

export type VpsNetwork = keyof typeof VPS_DOMAIN_SUFFIX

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
