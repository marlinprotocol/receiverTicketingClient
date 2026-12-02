import { type ClusterRewards } from './generated/ClusterRewards'
import { ClusterRewards__factory } from './generated/factories/ClusterRewards__factory'

import type { BytesLike, ContractTransactionResponse, Overrides, Signer, TransactionRequest } from 'ethers'

import { type Epoch } from './types'
import { generateTicketBytesForEpochs } from './helper'

// throws if the estimate is higher than the gas limit in the overrides
const checkGasLimit = async (expectedGasLimit: bigint, overrides?: Overrides): Promise<void> => {
  if (overrides?.gasLimit != null) {
    const gasLimit = BigInt(await overrides.gasLimit)
    if (expectedGasLimit > gasLimit) {
      throw new Error(`${(new Date()).toJSON()} Gas limit provided (${gasLimit}) is less than expected (${expectedGasLimit})`)
    }
  }
}

export const submitTicketForEpochs = async (
  signer: Signer,
  contractAddress: string,
  ticketBytes: BytesLike,
  overrides?: Overrides
): Promise<ContractTransactionResponse> => {
  const clusterRewards: ClusterRewards = ClusterRewards__factory.connect(contractAddress, signer)
  const expectedGasLimit = await clusterRewards['issueTickets(bytes)'].estimateGas(ticketBytes)
  await checkGasLimit(expectedGasLimit, overrides)
  return await clusterRewards['issueTickets(bytes)'](ticketBytes, { ...overrides })
}

export const createUnsignedTransaction = {
  submitTicketForEpochs: async (
    signer: Signer,
    contractAddress: string,
    ticketData: Epoch[],
    maxClustersToSelect: number,
    overrides?: Overrides
  ): Promise<TransactionRequest> => {
    const ticketBytes = generateTicketBytesForEpochs(ticketData, maxClustersToSelect)
    const clusterRewards: ClusterRewards = ClusterRewards__factory.connect(contractAddress, signer)
    const expectedGasLimit = await clusterRewards['issueTickets(bytes)'].estimateGas(ticketBytes)
    await checkGasLimit(expectedGasLimit, overrides)
    const tx = await clusterRewards['issueTickets(bytes)'].populateTransaction(ticketBytes, { ...overrides })
    // fills chain id and transaction type for signing
    return await signer.populateTransaction(tx)
  },
  submitTicketForAdhocEpochs: async (
    signer: Signer,
    contractAddress: string,
    ticketData: Epoch[],
    overrides?: Overrides
  ): Promise<TransactionRequest> => {
    const networkId = ticketData[0].networkId;
    const epochs = ticketData.map(e => e.epoch);
    const tickets = ticketData.map(e => e.tickets);
    const clusterRewards: ClusterRewards = ClusterRewards__factory.connect(contractAddress, signer)
    const expectedGasLimit = await clusterRewards['issueTickets(bytes32,uint24[],uint16[][])'].estimateGas(networkId, epochs, tickets)
    await checkGasLimit(expectedGasLimit, overrides)
    const tx = await clusterRewards['issueTickets(bytes32,uint24[],uint16[][])'].populateTransaction(networkId, epochs, tickets, {
      ...overrides
    })
    // fills chain id and transaction type for signing
    return await signer.populateTransaction(tx)
  }
}
