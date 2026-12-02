import { type BytesLike, type FeeData, type Transaction, type TransactionRequest } from 'ethers'

import { type Epoch } from './types'

const twoE16 = 2n ** 16n - 1n
const tenE36 = 10n ** 36n

export async function fetchData (requestData: any): Promise<any> {
  // time in ms after which a http request (subgraph, telemetry) is given up, it covers the response body as well
  // without it a hung connection blocks the caller forever
  const timeout = parseInt(process.env.HTTP_TIMEOUT || '30000')
  const data = await fetch(requestData.url, {
    headers: requestData.headers,
    method: requestData.method,
    body: requestData.body,
    signal: AbortSignal.timeout(timeout)
  })
  return data
}

function filterClusterAndTickets (
  networkId: string,
  epoch: string,
  allClusters: string[],
  allTickets: string[],
  selectedClusters: string[]
): Epoch {
  const tickets: string[] = []

  selectedClusters = selectedClusters.map((a) => a.toLowerCase())

  for (let index = 0; index < selectedClusters.length; index++) {
    const cluster = selectedClusters[index]
    const selectedClusterIndex = allClusters.indexOf(cluster)

    let selectedClusterTickets = '0'
    if (selectedClusterIndex !== -1) {
      selectedClusterTickets = allTickets[selectedClusterIndex]
    }

    tickets.push(selectedClusterTickets)
  }

  return {
    networkId,
    epoch,
    clusters: selectedClusters,
    tickets
  }
}

export function filterTicketData (epochs: Epoch[], clustersToSelect: string[][]): Epoch[] {
  if (epochs.length !== clustersToSelect.length) {
    throw new Error('Arity mismatch')
  }

  const toReturn: Epoch[] = []
  for (let index = 0; index < epochs.length; index++) {
    const epoch = epochs[index]
    const selectedClusters = clustersToSelect[index]

    toReturn.push(filterClusterAndTickets(epoch.networkId, epoch.epoch, epoch.clusters, epoch.tickets, selectedClusters))
  }

  return toReturn
}

// Fee fields for a new transaction. Arbitrum One charges the base fee and, since ArbOS 61, the priority fee as well.
// The priority fee is 0, as was the tip of the legacy gas price used before. maxFeePerGas from the provider is
// twice the current base fee, so the transaction stays valid if the base fee rises before it is included.
// A gas price in the overrides is used as is, in a legacy transaction.
export function feeOverrides (feeData: FeeData, gasPrice?: bigint | null): TransactionRequest {
  if (gasPrice != null) {
    return { type: 0, gasPrice }
  }
  if (feeData.maxFeePerGas == null) {
    if (feeData.gasPrice == null) throw new Error('No fee data from provider')
    return { type: 0, gasPrice: feeData.gasPrice }
  }
  return { type: 2, maxFeePerGas: feeData.maxFeePerGas, maxPriorityFeePerGas: 0n }
}

// Gas limit for a transaction: the estimate plus GAS_LIMIT_MARGIN percent, at most maxGasLimit.
// On Arbitrum the estimate includes the L1 data fee as L2 gas, which changes with the L1 price, so the
// margin keeps the transaction from running out of gas when it is sent later. Only gas used is charged.
export function gasLimitWithMargin (estimate: bigint, maxGasLimit: bigint, marginPercent: bigint): bigint {
  if (estimate > maxGasLimit) {
    throw new Error(`${(new Date()).toJSON()} Gas limit provided (${maxGasLimit}) is less than expected (${estimate})`)
  }
  const withMargin = (estimate * (100n + marginPercent)) / 100n
  return withMargin < maxGasLimit ? withMargin : maxGasLimit
}

// Transaction to send again in place of a stored transaction that is not mined. The fees are the current fees,
// or the fees of the stored transaction increased by gasPriceIncrement percent, whichever is higher. Stored
// transactions are legacy (gasPrice) or EIP-1559 (maxFeePerGas), both are read. The new transaction is
// EIP-1559 unless the provider has no EIP-1559 fee data.
export function increaseGasForTx (
  tx: Transaction,
  feeData: FeeData,
  gasPriceIncrement: bigint,
  gasLimit: bigint
): TransactionRequest {
  const max = (a: bigint, b: bigint): bigint => (a > b ? a : b)
  const oldMaxFee = tx.maxFeePerGas ?? tx.gasPrice ?? 0n
  const bumpedMaxFee = (oldMaxFee * gasPriceIncrement) / 100n
  const fees = feeOverrides(feeData)
  const newTx: TransactionRequest = {
    nonce: tx.nonce,
    gasLimit,
    to: tx.to,
    value: tx.value,
    data: tx.data
  }
  if (fees.type === 0) {
    return { ...newTx, type: 0, gasPrice: max(fees.gasPrice as bigint, bumpedMaxFee) }
  }
  const oldPriorityFee = tx.maxPriorityFeePerGas ?? 0n
  return {
    ...newTx,
    type: 2,
    maxFeePerGas: max(fees.maxFeePerGas as bigint, bumpedMaxFee),
    maxPriorityFeePerGas: (oldPriorityFee * gasPriceIncrement) / 100n
  }
}

export const induceDelay = async (ms: number = 1000): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// Telemetry data is generated again on every retry, which is a lot of db queries and rpc calls,
// so wait at least a minute after a failure and double the wait on every failure after that.
// Retries are never more frequent than the telemetry interval itself and at most one hour apart.
export const telemetryRetryDelay = (failures: number, intervalMs: number): number => {
  const minDelay = Math.max(60 * 1000, intervalMs)
  const maxDelay = Math.max(60 * 60 * 1000, intervalMs)
  const delay = minDelay * Math.pow(2, Math.min(Math.max(failures, 1) - 1, 16))
  return Math.min(delay, maxDelay)
}

export const normalizeTicketData = (epoch: Epoch): Epoch => {
  let total = epoch.tickets.reduce((total, current) => total + BigInt(current), 0n)

  if(total === 0n) {
    epoch.tickets = epoch.tickets.map(() => "1");
    total = BigInt(epoch.tickets.length);
  }

  // multiplely the scale by large number and divide at end to reduce the precision loss
  const scale = (twoE16 * tenE36) / total

  const tickets: bigint[] = epoch.tickets.map((a) => scale * BigInt(a)).map((a) => a / tenE36)
  const sum = tickets.reduce((prev, current) => prev + current, 0n)
  const diff = twoE16 - sum

  tickets[0] = tickets[0] + diff

  const updatedSum = tickets.reduce((prev, current) => prev + current, 0n)

  if (updatedSum !== twoE16) {
    throw new Error('Failed ticker normalisation')
  }

  return {
    ...epoch,
    tickets: tickets.map((a) => a.toString())
  }
}

// assumes that the ticket data is already sorted in asc order of epochs
export const sortAndselectOnlyConsecutiveEpoch = (ticketData: Epoch[]): Epoch[] => {
  if (ticketData.length <= 1) {
    return ticketData
  }
  ticketData = ticketData.sort((a, b) => parseInt(a.epoch) - parseInt(b.epoch)) // sort the ticket data in ascending order of epochs

  const startEpoch = ticketData[0]

  const toReturn: Epoch[] = []
  toReturn.push(startEpoch)

  for (let index = 1; index < ticketData.length; index++) {
    const element = ticketData[index]
    const currentEpoch = element.epoch
    const lastEpoch = toReturn[toReturn.length - 1].epoch

    if (parseInt(lastEpoch) + 1 === parseInt(currentEpoch)) {
      toReturn.push(element)
    } else {
      break
    }
  }

  return toReturn
}

export const generateTicketBytesForEpochs = (ticketData: Epoch[], maxClustersToSelect: number): BytesLike => {
  // Ticket Structure
  // |--NetworkId(256 bits)--|--FromEpoch(32 bits)--|--N*Ticket(16 bits)--|
  const networkId = ticketData[0].networkId
  const startEpoch = parseInt(ticketData[0].epoch)

  let toBytes = networkId + startEpoch.toString(16).padStart(8, '0')

  for(let epochIndex = 0; epochIndex < ticketData.length; epochIndex++) {
    for(let clusterIndex=0; clusterIndex < maxClustersToSelect-1; clusterIndex++) {
      let clusterTicketForEpoch: number = 0;
      if(ticketData[epochIndex].tickets.length > clusterIndex) clusterTicketForEpoch = parseInt(ticketData[epochIndex].tickets[clusterIndex]);
      if(clusterTicketForEpoch >= (2**16)) throw new Error("Panic, ticket generation invalid");
      toBytes = toBytes+clusterTicketForEpoch.toString(16).padStart(4, '0');
    }
  }
  console.log(`${(new Date()).toJSON()} Ticket submission data generated is ${toBytes}`)
  return toBytes
}
