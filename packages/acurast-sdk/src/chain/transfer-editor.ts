import '@polkadot/api-augment'
import type { ApiPromise } from '@polkadot/api'
import type { MultiOrigin } from '../types/project.js'
import type { AcurastSigner } from './signer.js'
import { type TransactionQueue, getDefaultQueue } from './tx-queue.js'

/**
 * Transfers editor permissions for a mutable deployment.
 *
 * @param api Connected ApiPromise
 * @param injector Signer: a keypair or an injected wallet signer
 * @param deploymentId Tuple [origin, address, deploymentNumber]
 * @param newEditor AccountId32 address of the new editor (or null to clear)
 * @param queue Submission authority; defaults to the shared per-account queue.
 * @returns Transaction hash (in-block)
 */
export const transferEditor = async (
  api: ApiPromise,
  injector: AcurastSigner,
  deploymentId: [MultiOrigin, string, number],
  newEditor: string | null,
  queue?: TransactionQueue,
): Promise<string> => {
  const jobId = [{ acurast: deploymentId[1] }, deploymentId[2]]

  // polkadot.js encodes an Option from the plain value (or null for None);
  // `{ Some: address }` fails with "Unknown type passed to AccountId constructor".
  const tx = api.tx.acurastMarketplace.transferEditor(jobId, newEditor)
  const hash = await (queue ?? getDefaultQueue(api, injector)).enqueue(tx)

  return hash.toString()
}
