import { createHash } from 'node:crypto'
import { promises as dns } from 'node:dns'
import { jest } from '@jest/globals'
import { checkSuffixDns, suffixTxtValue } from '../src/dns.js'

const SUFFIX = 'vps.example.com'
const ACCOUNT = new Uint8Array(32).fill(1)
const OPEN_MARKER = createHash('sha256').update(Buffer.alloc(64)).update(SUFFIX).digest('base64')

const mockRecords = (txt: string[]): void => {
  jest.spyOn(dns, 'resolve4').mockResolvedValue(['192.0.2.1'] as never)
  jest.spyOn(dns, 'resolve6').mockRejectedValue(new Error('ENODATA'))
  jest.spyOn(dns, 'resolveTxt').mockResolvedValue(txt.map((value) => [value]))
}

afterEach(() => jest.restoreAllMocks())

describe('checkSuffixDns', () => {
  it('accepts the record of the deploying account', async () => {
    mockRecords(['unrelated', suffixTxtValue(ACCOUNT, SUFFIX)])
    expect(await checkSuffixDns(SUFFIX, ACCOUNT)).toEqual({ ok: true, problems: [] })
  })

  it('accepts a suffix that is open to every account', async () => {
    mockRecords([OPEN_MARKER])
    expect(await checkSuffixDns(SUFFIX, ACCOUNT)).toEqual({ ok: true, problems: [] })
  })

  it('ignores the open marker next to another record, like the relay does', async () => {
    mockRecords([OPEN_MARKER, 'unrelated'])
    expect((await checkSuffixDns(SUFFIX, ACCOUNT)).ok).toBe(false)
  })

  it('rejects the record of another account', async () => {
    mockRecords([suffixTxtValue(new Uint8Array(32).fill(2), SUFFIX)])
    expect((await checkSuffixDns(SUFFIX, ACCOUNT)).ok).toBe(false)
  })
})
