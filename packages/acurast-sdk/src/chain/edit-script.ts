import '@polkadot/api-augment'
import type { ApiPromise } from '@polkadot/api'
import type { MultiOrigin } from '../types/project.js'
import type { AcurastSigner } from './signer.js'
import { type TransactionQueue, getDefaultQueue } from './tx-queue.js'

/**
 * Updates the script of a mutable deployment.
 *
 * @param api Connected ApiPromise
 * @param injector Signer: a keypair or an injected wallet signer
 * @param deploymentId Tuple [origin, address, deploymentNumber]
 * @param script IPFS URI of the new script (must start with "ipfs://")
 * @param queue Submission authority; defaults to the shared per-account queue.
 * @returns Transaction hash (in-block)
 */
export const editScript = async (
  api: ApiPromise,
  injector: AcurastSigner,
  deploymentId: [MultiOrigin, string, number],
  script: string,
  queue?: TransactionQueue,
): Promise<string> => {
  if (!script.startsWith('ipfs://')) {
    throw new Error('Script must be an IPFS hash starting with "ipfs://"')
  }

  const jobId = [{ acurast: deploymentId[1] }, deploymentId[2]]

  // The chain stores the full `ipfs://` URL (as registerJob sends it) and
  // rejects a bare hash with `InvalidScriptValue`.
  const scriptBytes = `0x${Buffer.from(script, 'utf8').toString('hex')}`

  const tx = api.tx.acurastMarketplace.editScript(jobId, scriptBytes)
  const hash = await (queue ?? getDefaultQueue(api, injector)).enqueue(tx)

  return hash.toString()
}
