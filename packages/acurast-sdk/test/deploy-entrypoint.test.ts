import fs from 'fs'
import os from 'os'
import path from 'path'
import { deployProject } from '../src/deploy/deploy-project.js'
import { uploadScript } from '../src/ipfs/upload.js'
import { DeploymentRuntime } from '../src/types/index.js'

// No test opens a socket or uploads anything; the bundling itself is real.
jest.mock('@polkadot/api', () => ({
  ...jest.requireActual('@polkadot/api'),
  WsProvider: jest.fn().mockImplementation((endpoint: string) => ({ endpoint })),
  ApiPromise: { create: jest.fn().mockResolvedValue({}) },
}))
jest.mock('../src/ipfs/upload.js', () => ({
  uploadScript: jest.fn().mockResolvedValue('ipfs://QmUploaded'),
}))
jest.mock('../src/chain/tx-queue.js', () => ({
  ...jest.requireActual('../src/chain/tx-queue.js'),
  getDefaultQueue: jest.fn().mockReturnValue({ enqueue: jest.fn() }),
}))

const uploadScriptMock = uploadScript as unknown as jest.Mock

describe('deployProject checks that the entrypoint is in the bundle', () => {
  let tmp: string
  let input: string

  beforeEach(() => {
    jest.clearAllMocks()
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acurast-entrypoint-test-'))
    input = path.join(tmp, 'project')
    for (const rel of ['dist/index.js', '.output/server/index.mjs', '.env']) {
      const full = path.join(input, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, 'x')
    }
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const deploy = (entrypoint: string, config: object = {}, options: object = {}) =>
    deployProject(
      { projectName: 'test', fileUrl: input, entrypoint, numberOfReplicas: 1, ...config } as any,
      { schedule: { startTime: Date.now() + 60 * 60 * 1000 } } as any,
      {
        wallet: {} as any,
        rpcEndpoint: 'wss://rpc.example.com',
        ipfs: { endpoint: 'https://pin.example.com', apiKey: 'k' },
        bundleFolder: path.join(tmp, 'out'),
        onlyUpload: true,
        statusCallback: jest.fn(),
        ...options,
      },
    )

  test.each(['dist/index.js', './dist/index.js', 'dist\\index.js', 'dist/index'])(
    'accepts %s',
    async (entrypoint) => {
      await deploy(entrypoint)
      expect(uploadScriptMock).toHaveBeenCalledTimes(1)
    },
  )

  test('rejects an entrypoint that the dotfile filter removed, before uploading', async () => {
    const transformBundle = jest.fn()
    await expect(deploy('.output/server/index.mjs', {}, { transformBundle })).rejects.toThrow(
      /Entrypoint "\.output\/server\/index\.mjs" was left out of the bundle/,
    )
    expect(transformBundle).not.toHaveBeenCalled()
    expect(uploadScriptMock).not.toHaveBeenCalled()
  })

  test('accepts that entrypoint with includeDotfiles', async () => {
    await deploy('.output/server/index.mjs', {}, { bundle: { includeDotfiles: true } })
    expect(uploadScriptMock).toHaveBeenCalledTimes(1)
  })

  test('rejects an entrypoint that does not exist', async () => {
    await expect(deploy('nope.js')).rejects.toThrow(/Entrypoint "nope\.js" does not exist/)
    fs.writeFileSync(path.join(input, 'nope.js.map'), '{}')
    await expect(deploy('nope.js')).rejects.toThrow(/does not exist/)
    expect(uploadScriptMock).not.toHaveBeenCalled()
  })

  test('Shell: allows a binary from the image, but not a script the filter removed', async () => {
    const warn = jest.fn()
    const logger = { debug: jest.fn(), log: jest.fn(), error: jest.fn(), warn }
    const shell = { runtime: DeploymentRuntime.Shell }

    await deploy('/usr/bin/python3', shell, { logger })
    expect(uploadScriptMock).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('/usr/bin/python3'))

    await expect(deploy('.output/server/index.mjs', shell)).rejects.toThrow(/was left out/)
    expect(uploadScriptMock).toHaveBeenCalledTimes(1)
  })
})
