import { generateKeyPairSync } from 'node:crypto'
import { VPS_DOMAIN_SUFFIX, VPS_LABEL_ZONES } from '../src/index.js'
import { buildVpsJob } from '../src/job.js'
import { isVpsDomain } from '../src/probe.js'
import { validateVpsRequest } from '../src/validate.js'
import type { VpsRequest } from '../src/types.js'

const sshString = (b: Buffer): Buffer => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(b.length)
  return Buffer.concat([len, b])
}
const rawKey = generateKeyPairSync('ed25519')
  .publicKey.export({ format: 'der', type: 'spki' })
  .subarray(-32)
const SSH_KEY = `ssh-ed25519 ${Buffer.concat([
  sshString(Buffer.from('ssh-ed25519')),
  sshString(rawKey),
]).toString('base64')}`

const request = (overrides: Record<string, unknown> = {}): VpsRequest =>
  ({
    sshKey: SSH_KEY,
    reward: 1_000_000,
    maxExecutionTimeInMs: 3_600_000,
    ...overrides,
  }) as VpsRequest

const env = (plan: ReturnType<typeof buildVpsJob>, key: string) =>
  plan.envVars.find((e) => e.key === key)?.value

describe('buildVpsJob domain', () => {
  it.each([
    ['mainnet', 'acu.run', 'DOMAIN_SUFFIX_MAINNET'],
    ['canary', 'canary.acu.run', 'DOMAIN_SUFFIX_CANARY'],
  ])('serves the clientId under the default suffix on %s', (network, suffix, key) => {
    const plan = buildVpsJob(request({ network }))
    expect(plan.domain).toBe(`${plan.clientId}.${suffix}`)
    expect(plan.domainSuffix).toBe(suffix)
    expect(env(plan, key)).toBe(suffix)
    expect(env(plan, 'TUNNEL_LABEL')).toBeUndefined()
  })

  it('serves a label on canary and passes it to the bundle', () => {
    const plan = buildVpsJob(request({ network: 'canary', label: 'MyApp' }))
    expect(plan.domain).toBe('myapp.canary.acu.run')
    expect(env(plan, 'TUNNEL_LABEL')).toBe('myapp')
    expect(plan.config.includeEnvironmentVariables).toContain('TUNNEL_LABEL')
  })

  it('serves a label in another zone of the network', () => {
    const plan = buildVpsJob(
      request({ network: 'canary', label: 'myapp', domainSuffix: 'Acurast.test.acu.run.' }),
    )
    expect(plan.domain).toBe('myapp.acurast.test.acu.run')
    expect(plan.domainSuffix).toBe('acurast.test.acu.run')
    expect(env(plan, 'DOMAIN_SUFFIX_CANARY')).toBe('acurast.test.acu.run')
    expect(env(plan, 'TUNNEL_LABEL')).toBe('myapp')
  })

  it('serves the clientId in another zone of the network', () => {
    const plan = buildVpsJob(request({ network: 'canary', domainSuffix: 'acurast.test.acu.run' }))
    expect(plan.domain).toBe(`${plan.clientId}.acurast.test.acu.run`)
  })

  it('normalizes a custom suffix', () => {
    const plan = buildVpsJob(request({ domainSuffix: ' VPS.Example.com. ' }))
    expect(plan.domainSuffix).toBe('vps.example.com')
    expect(plan.domain).toBe(`${plan.clientId}.vps.example.com`)
  })

  it.each([
    ['a default domain', { network: 'canary' }],
    ['a label', { network: 'canary', label: 'myapp' }],
    [
      'a label in another zone',
      { network: 'canary', label: 'myapp', domainSuffix: 'acurast.test.acu.run' },
    ],
    ['a custom suffix', { domainSuffix: 'vps.example.com' }],
  ])('returns a suffix the probe accepts for %s', (_name, overrides) => {
    const plan = buildVpsJob(request(overrides))
    expect(isVpsDomain(plan.domain, plan.domainSuffix)).toBe(true)
  })

  it('requires a processor that supports labels only when one is set', () => {
    const withLabel = buildVpsJob(request({ network: 'canary', label: 'myapp' }))
    const without = buildVpsJob(request({ network: 'canary' }))
    expect(withLabel.config.minProcessorVersions).toEqual({ android: 146 })
    expect(without.config.minProcessorVersions).toEqual({ android: 128 })
  })
})

describe('VPS_LABEL_ZONES', () => {
  it('lists the label zones per network', () => {
    expect(VPS_LABEL_ZONES).toEqual({
      mainnet: [],
      canary: ['canary.acu.run', 'acurast.test.acu.run'],
    })
  })

  it('contains the default suffix of every network that supports labels', () => {
    for (const network of ['mainnet', 'canary'] as const) {
      const zones = VPS_LABEL_ZONES[network]
      if (zones.length > 0) expect(zones).toContain(VPS_DOMAIN_SUFFIX[network])
    }
  })
})

describe('label and domainSuffix validation', () => {
  it.each([
    ['a label on mainnet', { network: 'mainnet', label: 'myapp' }, /not supported on mainnet/],
    [
      'a label with a suffix of your own',
      { network: 'canary', label: 'myapp', domainSuffix: 'example.com' },
      /"example\.com" is not a known label zone on canary.*canary\.acu\.run, acurast\.test\.acu\.run/,
    ],
    [
      'the mainnet suffix on canary',
      { network: 'canary', domainSuffix: 'acu.run' },
      /acu\.run belongs to mainnet/,
    ],
    [
      'the canary suffix on mainnet',
      { network: 'mainnet', domainSuffix: 'Canary.acu.run.' },
      /canary\.acu\.run belongs to canary/,
    ],
    [
      'the canary suffix on the default network',
      { domainSuffix: 'canary.acu.run' },
      /canary\.acu\.run belongs to canary/,
    ],
    [
      'another canary zone on mainnet',
      { network: 'mainnet', domainSuffix: 'acurast.test.acu.run' },
      /acurast\.test\.acu\.run belongs to canary/,
    ],
    [
      'a label with a name below a zone',
      { network: 'canary', label: 'myapp', domainSuffix: 'sub.acurast.test.acu.run' },
      /not a known label zone/,
    ],
    ['a malformed label', { network: 'canary', label: 'a b c' }, /Invalid label/],
    ['a null label', { network: 'canary', label: null }, /Invalid label: it must be a string/],
    ['a numeric label', { network: 'canary', label: 123 }, /Invalid label: it must be a string/],
    ['a malformed suffix', { domainSuffix: 'nope' }, /Invalid domain suffix/],
    ['a numeric suffix', { domainSuffix: 5 }, /Invalid domain suffix: it must be a string/],
  ])('rejects %s in validateVpsRequest and buildVpsJob', (_name, overrides, message) => {
    expect(() => validateVpsRequest(request(overrides))).toThrow(message)
    expect(() => buildVpsJob(request(overrides))).toThrow(message)
  })

  it.each([
    ['the default suffix, spelled out', { network: 'canary', domainSuffix: 'canary.acu.run' }],
    [
      'a label with the default suffix',
      { network: 'canary', label: 'myapp', domainSuffix: 'canary.acu.run' },
    ],
    ['an empty suffix', { domainSuffix: '' }],
    ['a null suffix', { domainSuffix: null }],
  ])('accepts %s', (_name, overrides) => {
    expect(() => validateVpsRequest(request(overrides))).not.toThrow()
    expect(() => buildVpsJob(request(overrides))).not.toThrow()
  })
})
