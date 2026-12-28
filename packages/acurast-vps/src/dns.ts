import { createHash, randomBytes } from 'node:crypto'
import { promises as dns } from 'node:dns'

import { normalizeDomainSuffix } from './domain.js'

/**
 * Value the relay expects in the `_acu.<suffix>` TXT record of a suffix of
 * your own: `base64(sha256(accountId || suffix))`, where `accountId` is the
 * 32-byte account id of the deploying account. The suffix is normalized first
 * ({@link normalizeDomainSuffix}), so `Example.COM.` gives the same value as
 * `example.com`.
 */
export function suffixTxtValue(accountId: Uint8Array, suffix: string): string {
  return createHash('sha256')
    .update(accountId)
    .update(Buffer.from(normalizeDomainSuffix(suffix), 'utf8'))
    .digest('base64')
}

/**
 * TXT value that opens a suffix to every account: the relay accepts any
 * deployment if this is the only value at `_acu.<suffix>`. Same hash as
 * {@link suffixTxtValue}, over 64 zero bytes instead of an account id.
 */
const openSuffixTxtValue = (suffix: string): string => suffixTxtValue(new Uint8Array(64), suffix)

export interface SuffixDnsCheck {
  ok: boolean
  /** One line per problem found, empty when `ok`. */
  problems: string[]
}

/**
 * Check the DNS records the relay needs before it serves a suffix of your own
 * (not an `acu.run` zone):
 * - a wildcard `*.<suffix>` record, so `<clientId>.<suffix>` resolves;
 * - a `_acu.<suffix>` TXT record with {@link suffixTxtValue} for `accountId`, or
 *   as its only record the value that opens the suffix to every account.
 *
 * Without them the relay refuses the tunnel, and the deployment runs, and is
 * paid for, without being reachable.
 */
export async function checkSuffixDns(
  suffix: string,
  accountId: Uint8Array,
): Promise<SuffixDnsCheck> {
  suffix = normalizeDomainSuffix(suffix)
  const problems: string[] = []

  const probeHost = `${randomBytes(8).toString('hex')}.${suffix}`
  const [v4, v6] = await Promise.allSettled([dns.resolve4(probeHost), dns.resolve6(probeHost)])
  const resolves =
    (v4.status === 'fulfilled' && v4.value.length > 0) ||
    (v6.status === 'fulfilled' && v6.value.length > 0)
  if (!resolves) {
    problems.push(`*.${suffix} does not resolve: add a wildcard record pointing at the relays.`)
  }

  const expected = suffixTxtValue(accountId, suffix)
  let records: string[] = []
  try {
    records = (await dns.resolveTxt(`_acu.${suffix}`)).map((chunks) => chunks.join(''))
  } catch {
    // No record or no zone: reported below.
  }
  const isOpen = records.length === 1 && records[0] === openSuffixTxtValue(suffix)
  if (!isOpen && !records.includes(expected)) {
    problems.push(
      records.length === 0
        ? `_acu.${suffix} has no TXT record: add one with the value "${expected}".`
        : `No TXT record at _acu.${suffix} matches the deploying account: add one with the value "${expected}".`,
    )
  }

  return { ok: problems.length === 0, problems }
}
