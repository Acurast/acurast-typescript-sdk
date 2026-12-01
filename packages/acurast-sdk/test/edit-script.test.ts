import type { ApiPromise } from '@polkadot/api'
import { editScript } from '../src/chain/edit-script.js'
import { transferEditor } from '../src/chain/transfer-editor.js'
import type { TransactionQueue } from '../src/chain/tx-queue.js'
import { MultiOrigin } from '../src/types/project.js'

const deploymentId: [MultiOrigin, string, number] = [MultiOrigin.Acurast, '5FakeAddr', 7]
// An injected (browser wallet) signer, not a KeyringPair.
const signer = { address: '5FakeAddr', signer: {} as never }

const setup = () => {
  const calls: { method: string; args: unknown[] }[] = []
  const api = {
    tx: {
      acurastMarketplace: {
        editScript: (...args: unknown[]) => (calls.push({ method: 'editScript', args }), 'tx'),
        transferEditor: (...args: unknown[]) => (
          calls.push({ method: 'transferEditor', args }),
          'tx'
        ),
      },
    },
  } as unknown as ApiPromise
  const queue = { enqueue: async () => '0xhash' } as unknown as TransactionQueue
  return { api, queue, calls }
}

describe('editScript', () => {
  test('sends the full ipfs:// URL, as registerJob does', async () => {
    const { api, queue, calls } = setup()
    const hash = await editScript(api, signer, deploymentId, 'ipfs://QmNew', queue)
    expect(hash).toBe('0xhash')
    expect(calls[0].args).toEqual([
      [{ acurast: '5FakeAddr' }, 7],
      `0x${Buffer.from('ipfs://QmNew', 'utf8').toString('hex')}`,
    ])
  })

  test('rejects a script without the ipfs:// prefix', async () => {
    const { api, queue } = setup()
    await expect(editScript(api, signer, deploymentId, 'QmNew', queue)).rejects.toThrow('ipfs://')
  })
})

describe('transferEditor', () => {
  test('accepts an injected signer and passes the editor (or null) as the Option value', async () => {
    const { api, queue, calls } = setup()
    await transferEditor(api, signer, deploymentId, '5NewEditor', queue)
    await transferEditor(api, signer, deploymentId, null, queue)
    expect(calls.map((c) => c.args[1])).toEqual(['5NewEditor', null])
  })
})
