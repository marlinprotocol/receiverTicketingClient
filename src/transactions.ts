import { type ClusterRewards } from './generated/ClusterRewards'
import { ClusterRewards__factory } from './generated/factories/ClusterRewards__factory'

import type { BytesLike, ContractTransactionResponse, Overrides, Signer, TransactionRequest } from 'ethers'

import { type Epoch } from './types'
import { gasLimitWithMargin, generateTicketBytesForEpochs } from './helper'

// percent added to the gas estimate, see gasLimitWithMargin
export const GAS_LIMIT_MARGIN = BigInt(process.env.GAS_LIMIT_MARGIN || '30')

// overrides.gasLimit is the highest gas limit allowed, the gas limit set is the estimate with a margin
const withGasLimit = async (expectedGasLimit: bigint, overrides?: Overrides): Promise<Overrides> => {
  if (overrides?.gasLimit == null) {
    return { ...overrides }
  }
  const maxGasLimit = BigInt(await overrides.gasLimit)
  return { ...overrides, gasLimit: gasLimitWithMargin(expectedGasLimit, maxGasLimit, GAS_LIMIT_MARGIN) }
}

export const submitTicketForEpochs = async (
  signer: Signer,
  contractAddress: string,
  ticketBytes: BytesLike,
  overrides?: Overrides
): Promise<ContractTransactionResponse> => {
  const clusterRewards: ClusterRewards = ClusterRewards__factory.connect(contractAddress, signer)
  const expectedGasLimit = await clusterRewards['issueTickets(bytes)'].estimateGas(ticketBytes)
  return await clusterRewards['issueTickets(bytes)'](ticketBytes, await withGasLimit(expectedGasLimit, overrides))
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
    const tx = await clusterRewards['issueTickets(bytes)'].populateTransaction(ticketBytes, await withGasLimit(expectedGasLimit, overrides))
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
    const tx = await clusterRewards['issueTickets(bytes32,uint24[],uint16[][])'].populateTransaction(
      networkId,
      epochs,
      tickets,
      await withGasLimit(expectedGasLimit, overrides)
    )
    // fills chain id and transaction type for signing
    return await signer.populateTransaction(tx)
  }
}
