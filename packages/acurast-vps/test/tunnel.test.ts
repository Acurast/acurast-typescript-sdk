import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const STARTING = 0
const RUNNING = 1
const STOPPED = 2
const FAILED = 3

interface CallbackEvent {
  event: 'log' | 'started' | 'error'
  message?: string
  connect?: string
  webUrl?: string
  at: number
}
interface Outcome {
  events: CallbackEvent[]
  spec: { label?: string; domainSuffix: string }
  error: string | null
}

/** Runs tunnel.py with a fake processor (see tunnel_harness.py). Needs python3. */
const run = (
  scenario: { url: string; statuses: (number | null)[] },
  env: Record<string, string> = { TUNNEL_LABEL: 'myapp' },
): Outcome =>
  JSON.parse(
    // -B: a __pycache__ folder in tunnel/ would change the bundle and its CID.
    execFileSync(
      'python3',
      ['-B', join(process.cwd(), 'test/tunnel_harness.py'), JSON.stringify(scenario)],
      {
        env: {
          PATH: process.env.PATH,
          NETWORK: 'canary',
          BRIDGE_SOCKET: 'unused',
          TUNNEL_KEY: 'AAAA',
          ...env,
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ),
  )

const LABEL_URL = 'https://myapp.canary.acu.run'
const CLIENT_URL = 'https://0123456789abcdef.canary.acu.run'
const ofType = (outcome: Outcome, type: CallbackEvent['event']) =>
  outcome.events.filter(({ event }) => event === type)

describe('tunnel.py', () => {
  it('reports started once the tunnel is running', () => {
    const outcome = run({ url: LABEL_URL, statuses: [STARTING, null, STARTING, RUNNING] })
    expect(outcome.spec.label).toBe('myapp')
    expect(ofType(outcome, 'error')).toEqual([])
    const [started] = ofType(outcome, 'started')
    expect(started.at).toBeGreaterThan(0)
    expect(started.webUrl).toBe(LABEL_URL)
    expect(started.connect).toContain('-connect myapp.canary.acu.run:443')
  })

  it('works without a label', () => {
    const outcome = run({ url: CLIENT_URL, statuses: [RUNNING] }, {})
    expect(outcome.spec).not.toHaveProperty('label')
    expect(ofType(outcome, 'error')).toEqual([])
    expect(ofType(outcome, 'started')[0].connect).toContain('root@0123456789abcdef.canary.acu.run')
  })

  it('reports one error, and never started, while the relays refuse the tunnel', () => {
    const outcome = run({ url: LABEL_URL, statuses: [STARTING] })
    expect(ofType(outcome, 'started')).toEqual([])
    const errors = ofType(outcome, 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].message).toMatch(/myapp\.canary\.acu\.run.*not up after 300s.*owns the label/)
    expect(errors[0].at).toBe(300)
  })

  it('still reports started when the tunnel comes up after the error', () => {
    const outcome = run({
      url: LABEL_URL,
      statuses: [...Array<number>(200).fill(STARTING), RUNNING],
    })
    expect(outcome.events.map(({ event }) => event).filter((e) => e !== 'log')).toEqual([
      'error',
      'started',
    ])
  })

  it.each([
    ['failed', FAILED],
    ['stopped', STOPPED],
  ])('exits with an error when the tunnel has %s', (name, status) => {
    const outcome = run({ url: LABEL_URL, statuses: [STARTING, status] })
    expect(ofType(outcome, 'started')).toEqual([])
    expect(outcome.error).toMatch(new RegExp(`tunnel ${name}`, 'i'))
  })

  it('reports the domain really served when the processor ignores the label', () => {
    const outcome = run({ url: CLIENT_URL, statuses: [RUNNING] })
    expect(ofType(outcome, 'error')[0].message).toMatch(
      /0123456789abcdef\.canary\.acu\.run instead of myapp\.canary\.acu\.run/,
    )
    expect(ofType(outcome, 'started')[0].connect).toContain('root@0123456789abcdef.canary.acu.run')
  })
})
