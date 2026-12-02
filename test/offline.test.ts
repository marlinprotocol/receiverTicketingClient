// Offline tests for the pending transaction, epoch and gas paths of Ticketing.
// The chain, subgraph and databases are replaced by in-memory fakes, nothing is sent anywhere.
// Run with `npm test`. Set RTC_TEST_PG_PORT (and optionally RTC_TEST_PG_HOST, RTC_TEST_PG_USER,
// RTC_TEST_PG_PASSWORD, RTC_TEST_PG_DATABASE) to also run the DB test against a disposable Postgres.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { type AddressInfo } from 'node:net'
import { FeeData, Network, Transaction, Wallet, type TransactionRequest } from 'ethers'

import { Ticketing } from '../src'
import { DB } from '../src/db'
import { feeOverrides, fetchData, gasLimitWithMargin, increaseGasForTx, normalizeTicketData } from '../src/helper'
import { type Epoch, type Operation } from '../src/types'
import fixtures from './fixtures-ethers-v5.json'

// well-known hardhat test key, never funded on Arbitrum One
const TEST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const CLUSTER_REWARDS = '0x' + '11'.repeat(20)
const RECEIVER = '0x' + '22'.repeat(20)
const NETWORK_ID = '0x' + 'ab'.repeat(32)
const CLUSTERS = ['0x' + 'a1'.repeat(20), '0x' + 'a2'.repeat(20), '0x' + 'a3'.repeat(20)]
const EPOCH_LENGTH = 900
const TRANSACTION_WAIT_TIME = 1200000
const BATCH_TIME = 4 * 60 * 60 * 1000
const BASE_FEE = 20_000_000n // 0.02 gwei

class FakeProvider {
  receipts: Record<string, { status: number } | null> = {}
  sent: string[] = []
  nonce = 7
  estimate: bigint | Error = 3_240_000n
  feeData = new FeeData(BASE_FEE, 2n * BASE_FEE, 0n)

  async getNetwork (): Promise<Network> { return new Network('arbitrum', 42161n) }
  async getFeeData (): Promise<FeeData> { return this.feeData }
  async getTransactionCount (): Promise<number> { return this.nonce }
  async estimateGas (): Promise<bigint> {
    if (this.estimate instanceof Error) throw this.estimate
    return this.estimate
  }

  async getTransactionReceipt (hash: string): Promise<{ status: number } | null> { return this.receipts[hash] ?? null }
  async broadcastTransaction (raw: string): Promise<void> { this.sent.push(raw) }
}

class FakeDB {
  operations: Operation[] = []
  lastEpoch = 0
  firstTicketTs = 0
  async getLastOperationNumber (): Promise<number> {
    return this.operations.reduce((max, o) => Math.max(max, o.operation), 0)
  }

  async getLastOperationData (): Promise<Operation[]> {
    const last = await this.getLastOperationNumber()
    return this.operations.filter((o) => o.operation === last).sort((a, b) => b.epoch - a.epoch)
  }

  async deleteOperation (operation: number): Promise<void> {
    this.operations = this.operations.filter((o) => o.operation !== operation)
  }

  async savePendingTransaction (operation: number, epoch: number, rawTx: string): Promise<void> {
    this.operations.push({ operation, epoch, hash: Transaction.from(rawTx).hash.toLowerCase(), data: rawTx })
  }

  async updateLatestEpoch (epoch: number): Promise<void> { this.lastEpoch = epoch }
  async getLastProcessedEpoch (): Promise<number> { return this.lastEpoch }
  async getTimeOfFirstTicketAfter (): Promise<number> { return this.firstTicketTs }
  async fetchTicketsForEpochs (networkId: string, epochs: string[]): Promise<Epoch[]> {
    return epochs.map((epoch) => ({ networkId, epoch, clusters: CLUSTERS, tickets: ['10', '20', '30'] }))
  }
}

class FakeContractCache {
  receiver = RECEIVER
  issued = new Set<number>()
  issuedError: Error | null = null
  latestEpoch = 1200
  checked: number[] = []
  getEpoch (time: number): number { return Math.floor(time / EPOCH_LENGTH) + 1 }
  async getEpochTime (epoch: string | number): Promise<[number, number]> {
    return [(Number(epoch) - 1) * EPOCH_LENGTH, Number(epoch) * EPOCH_LENGTH]
  }

  async getLatestEpoch (): Promise<number> { return this.latestEpoch }
  async getSelectedClusters (): Promise<string[]> { return CLUSTERS }
  async checkIfTicketIsIssued (epoch: string): Promise<boolean> {
    if (this.issuedError) throw this.issuedError
    this.checked.push(Number(epoch))
    return this.issued.has(Number(epoch))
  }
}

interface Harness {
  ticketing: Ticketing
  provider: FakeProvider
  db: FakeDB
  cache: FakeContractCache
  subgraph: { last: number | Error }
  wallet: Wallet
}

const setup = (): Harness => {
  const provider = new FakeProvider()
  const wallet = new Wallet(TEST_KEY, provider as any)
  const ticketing = new Ticketing({ subgraphUrl: 'http://127.0.0.1:1', ticketConfig: {}, receiverConfig: {} }, wallet)
  const db = new FakeDB()
  const cache = new FakeContractCache()
  const subgraph = { last: 0 as number | Error }
  const t = ticketing as any
  t.db = db
  t.contractCache = cache
  t.ticketConfig = { contractAddresses: { ClusterRewards: CLUSTER_REWARDS } }
  t.initialized = true
  t.getLastSubmittedEpochAsPerSubgraph = async () => {
    if (subgraph.last instanceof Error) throw subgraph.last
    return subgraph.last
  }
  return { ticketing, provider, db, cache, subgraph, wallet }
}

// a signed EIP-1559 transaction as stored by this version of the client
const signedTx = async (wallet: Wallet, overrides: TransactionRequest = {}): Promise<string> => {
  return await wallet.signTransaction({
    type: 2,
    chainId: 42161n,
    to: CLUSTER_REWARDS,
    data: '0x1234',
    nonce: 7,
    gasLimit: 4_000_000n,
    maxFeePerGas: 2n * BASE_FEE,
    maxPriorityFeePerGas: 0n,
    ...overrides
  })
}

const storeOperation = async (h: Harness, raw: string, epochs: number[], operation = 1): Promise<void> => {
  for (const epoch of epochs) await h.db.savePendingTransaction(operation, epoch, raw)
}

const checkPending = async (h: Harness): Promise<number> => await (h.ticketing as any).checkForPendingTransaction()

// pending transaction paths

test('no stored operation: nothing pending', async () => {
  const h = setup()
  assert.equal(await checkPending(h), 0)
  assert.equal(h.provider.sent.length, 0)
})

test('mined and successful: operation deleted, last epoch moved to its highest epoch', async () => {
  const h = setup()
  const raw = await signedTx(h.wallet)
  await storeOperation(h, raw, [101, 102, 103])
  h.provider.receipts[Transaction.from(raw).hash] = { status: 1 }
  assert.equal(await checkPending(h), 0)
  assert.equal(h.db.operations.length, 0)
  assert.equal(h.db.lastEpoch, 103)
  assert.equal(h.provider.sent.length, 0)
})

test('not mined but all epochs issued elsewhere: dropped without resending', async () => {
  const h = setup()
  await storeOperation(h, await signedTx(h.wallet), [101, 102])
  h.cache.issued = new Set([101, 102])
  assert.equal(await checkPending(h), 0)
  assert.equal(h.db.operations.length, 0)
  assert.equal(h.db.lastEpoch, 102)
  assert.equal(h.provider.sent.length, 0)
})

test('some epochs issued: dropped, last epoch moved to the issued epochs before the first pending one', async () => {
  const h = setup()
  h.db.lastEpoch = 100
  await storeOperation(h, await signedTx(h.wallet), [101, 102, 103, 104])
  h.cache.issued = new Set([101, 102, 104])
  assert.equal(await checkPending(h), 0)
  assert.equal(h.db.operations.length, 0)
  assert.equal(h.db.lastEpoch, 102)
  assert.equal(h.provider.sent.length, 0)
})

test('mined and reverted, nothing issued: dropped so tickets are generated again', async () => {
  const h = setup()
  h.db.lastEpoch = 100
  const raw = await signedTx(h.wallet)
  await storeOperation(h, raw, [101, 102])
  h.provider.receipts[Transaction.from(raw).hash] = { status: 0 }
  assert.equal(await checkPending(h), 0)
  assert.equal(h.db.operations.length, 0)
  assert.equal(h.db.lastEpoch, 100)
  assert.equal(h.provider.sent.length, 0)
})

test('contract check fails: error is raised, nothing dropped or sent', async () => {
  const h = setup()
  await storeOperation(h, await signedTx(h.wallet), [101, 102])
  h.cache.issuedError = Object.assign(new Error('rpc down'), { code: 'SERVER_ERROR' })
  await assert.rejects(checkPending(h), /rpc down/)
  assert.equal(h.db.operations.length, 2)
  assert.equal(h.provider.sent.length, 0)
})

test('not mined, nothing issued: sent again at the current nonce with current fees', async () => {
  const h = setup()
  const raw = await signedTx(h.wallet, { maxFeePerGas: 30_000_000n })
  await storeOperation(h, raw, [101, 102], 3)
  // base fee rose above the stored maxFeePerGas
  h.provider.feeData = new FeeData(100_000_000n, 200_000_000n, 0n)
  h.provider.nonce = 9
  assert.equal(await checkPending(h), TRANSACTION_WAIT_TIME)
  assert.equal(h.provider.sent.length, 1)
  const resent = Transaction.from(h.provider.sent[0])
  assert.equal(resent.type, 2)
  assert.equal(resent.chainId, 42161n)
  assert.equal(resent.nonce, 9)
  assert.equal(resent.maxFeePerGas, 200_000_000n)
  assert.equal(resent.maxPriorityFeePerGas, 0n)
  assert.equal(resent.data, '0x1234')
  assert.equal(resent.from, h.wallet.address)
  // stored operation replaced by the new transaction, same operation number and epochs
  assert.deepEqual(h.db.operations.map((o) => [o.operation, o.epoch, o.data]).sort(), [[3, 101, h.provider.sent[0]], [3, 102, h.provider.sent[0]]])
})

test('not mined, fees unchanged: max fee raised by GAS_PRICE_INCREMENT over the stored one', async () => {
  const h = setup()
  await storeOperation(h, await signedTx(h.wallet), [101])
  assert.equal(await checkPending(h), TRANSACTION_WAIT_TIME)
  const resent = Transaction.from(h.provider.sent[0])
  assert.equal(resent.maxFeePerGas, (2n * BASE_FEE * 110n) / 100n)
})

test('not mined: gas limit raised when the new estimate with margin is higher', async () => {
  const h = setup()
  await storeOperation(h, await signedTx(h.wallet, { gasLimit: 3_000_000n }), [101])
  h.provider.estimate = 3_500_000n
  await checkPending(h)
  assert.equal(Transaction.from(h.provider.sent[0]).gasLimit, 4_550_000n)
})

test('not mined, estimate fails: sent again with its stored gas limit', async () => {
  const h = setup()
  await storeOperation(h, await signedTx(h.wallet, { gasLimit: 3_000_000n }), [101])
  h.provider.estimate = Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' })
  await checkPending(h)
  assert.equal(Transaction.from(h.provider.sent[0]).gasLimit, 3_000_000n)
})

test('legacy transaction stored by the ethers v5 client: read, checked and sent again as EIP-1559', async () => {
  const h = setup()
  const parsed = Transaction.from(fixtures.legacyRawTx)
  assert.equal(parsed.hash, fixtures.hash)
  assert.equal(parsed.from, fixtures.from)
  assert.equal(parsed.type, 0)
  assert.equal(parsed.gasPrice, BigInt(fixtures.gasPrice))
  // the row as the v5 client stored it
  h.db.operations.push({ operation: 5, epoch: 101, hash: fixtures.hash, data: fixtures.legacyRawTx })
  h.provider.receipts[fixtures.hash] = null
  h.provider.feeData = new FeeData(BASE_FEE, 2n * BASE_FEE, 0n)
  h.provider.estimate = 3_240_000n
  assert.equal(await checkPending(h), TRANSACTION_WAIT_TIME)
  const resent = Transaction.from(h.provider.sent[0])
  assert.equal(resent.type, 2)
  // the current max fee, which is above the stored gas price plus 10%
  assert.equal(resent.maxFeePerGas, 2n * BASE_FEE)
  assert.equal(resent.maxPriorityFeePerGas, 0n)
  assert.equal(resent.chainId, 42161n)
  // stored gas limit of 10M is kept, it is higher than the estimate with margin
  assert.equal(resent.gasLimit, BigInt(fixtures.gasLimit))
  assert.equal(resent.data, fixtures.data)
  assert.equal(resent.to, fixtures.to)
})

test('legacy transaction stored by the ethers v5 client: success receipt found by its hash', async () => {
  const h = setup()
  h.db.operations.push({ operation: 5, epoch: 101, hash: fixtures.hash, data: fixtures.legacyRawTx })
  h.provider.receipts[fixtures.hash] = { status: 1 }
  assert.equal(await checkPending(h), 0)
  assert.equal(h.db.lastEpoch, 101)
})

// epoch paths

test('local epoch ahead of subgraph, not issued per contract: waits for the transaction', async () => {
  const h = setup()
  h.db.lastEpoch = 1000
  h.subgraph.last = 990
  assert.equal(await h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000), TRANSACTION_WAIT_TIME)
  assert.deepEqual(h.cache.checked, [1000])
  assert.equal(h.provider.sent.length, 0)
})

test('local epoch ahead of subgraph, issued per contract: continues from the local epoch', async () => {
  const h = setup()
  h.db.lastEpoch = 1000
  h.subgraph.last = 990
  h.cache.issued = new Set([1000])
  h.cache.latestEpoch = 1050 // fewer than a batch of epochs since 1000
  h.db.firstTicketTs = 1000 * EPOCH_LENGTH + 1
  assert.equal(await h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000), BATCH_TIME)
  assert.equal(h.provider.sent.length, 0)
})

test('subgraph unreachable and no local epoch: error is raised', async () => {
  const h = setup()
  h.subgraph.last = new Error('subgraph down')
  await assert.rejects(h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000), /subgraph down/)
})

test('subgraph unreachable with a local epoch: checked with the contract', async () => {
  const h = setup()
  h.db.lastEpoch = 1000
  h.subgraph.last = new Error('subgraph down')
  assert.equal(await h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000), TRANSACTION_WAIT_TIME)
  assert.deepEqual(h.cache.checked, [1000])
})

test('manual submission, no missing epochs: local epoch moved to the subgraph epoch', async () => {
  const h = setup()
  h.db.lastEpoch = 1000
  h.subgraph.last = 1005
  h.cache.issued = new Set([1001, 1002, 1003, 1004, 1005])
  assert.equal(await h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000), 0)
  assert.equal(h.db.lastEpoch, 1005)
  assert.equal(h.provider.sent.length, 0)
})

test('manual submission, missing epochs: EIP-1559 transaction with nonce and estimated gas limit', async () => {
  const h = setup()
  h.db.lastEpoch = 1000
  h.subgraph.last = 1005
  h.cache.issued = new Set([1001, 1004, 1005])
  assert.equal(await h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000), TRANSACTION_WAIT_TIME)
  assert.equal(h.provider.sent.length, 1)
  const tx = Transaction.from(h.provider.sent[0])
  assert.equal(tx.type, 2)
  assert.equal(tx.nonce, 7)
  assert.equal(tx.chainId, 42161n)
  assert.equal(tx.gasLimit, (3_240_000n * 130n) / 100n)
  assert.equal(tx.maxFeePerGas, 2n * BASE_FEE)
  assert.equal(tx.maxPriorityFeePerGas, 0n)
  assert.equal(tx.to, CLUSTER_REWARDS)
  assert.deepEqual(h.db.operations.map((o) => o.epoch).sort(), [1002, 1003])
})

test('full batch: one EIP-1559 transaction for 96 epochs, stored before it is sent', async () => {
  const h = setup()
  h.db.lastEpoch = 1000
  h.subgraph.last = 1000
  h.db.firstTicketTs = 1000 * EPOCH_LENGTH + 1
  assert.equal(await h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000), TRANSACTION_WAIT_TIME)
  assert.equal(h.provider.sent.length, 1)
  const raw = h.provider.sent[0]
  const tx = Transaction.from(raw)
  assert.equal(tx.type, 2)
  assert.equal(tx.gasLimit, 4_212_000n)
  assert.equal(tx.maxFeePerGas, 2n * BASE_FEE)
  assert.equal(tx.maxPriorityFeePerGas, 0n)
  assert.equal(h.db.operations.length, 96)
  assert.ok(h.db.operations.every((o) => o.data === raw && o.hash === tx.hash))
  assert.deepEqual([h.db.operations[0].epoch, h.db.operations[95].epoch], [1001, 1096])
})

test('full batch, estimate above MAX_GAS_LIMIT: nothing stored or sent', async () => {
  const h = setup()
  h.db.lastEpoch = 1000
  h.subgraph.last = 1000
  h.db.firstTicketTs = 1000 * EPOCH_LENGTH + 1
  h.provider.estimate = 10_000_001n
  await assert.rejects(h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000), /less than expected/)
  assert.equal(h.db.operations.length, 0)
  assert.equal(h.provider.sent.length, 0)
})

test('full batch with a gas price override: legacy transaction at that price', async () => {
  const h = setup()
  h.db.lastEpoch = 1000
  h.subgraph.last = 1000
  h.db.firstTicketTs = 1000 * EPOCH_LENGTH + 1
  await h.ticketing.submitTicketForEpochs(NETWORK_ID, 60000, { gasPrice: 50_000_000n })
  const tx = Transaction.from(h.provider.sent[0])
  assert.equal(tx.type, 0)
  assert.equal(tx.gasPrice, 50_000_000n)
  assert.equal(tx.chainId, 42161n)
})

// helpers

test('ticket normalisation gives the same values as the ethers v5 client', () => {
  for (const c of fixtures.normalize) {
    const epoch: Epoch = { networkId: NETWORK_ID, epoch: '1', clusters: [], tickets: [...c.tickets] }
    assert.deepEqual(normalizeTicketData(epoch).tickets, c.expected)
  }
})

test('gas limit: estimate plus margin, capped, error above the cap', () => {
  assert.equal(gasLimitWithMargin(1_000_000n, 10_000_000n, 30n), 1_300_000n)
  assert.equal(gasLimitWithMargin(9_000_000n, 10_000_000n, 30n), 10_000_000n)
  assert.throws(() => gasLimitWithMargin(10_000_001n, 10_000_000n, 30n), /less than expected/)
})

test('fees: EIP-1559 with zero priority fee, legacy when asked for or without EIP-1559 data', () => {
  assert.deepEqual(feeOverrides(new FeeData(1n, 4n, 2n)), { type: 2, maxFeePerGas: 4n, maxPriorityFeePerGas: 0n })
  assert.deepEqual(feeOverrides(new FeeData(1n, 4n, 2n), 9n), { type: 0, gasPrice: 9n })
  assert.deepEqual(feeOverrides(new FeeData(3n, null, null)), { type: 0, gasPrice: 3n })
  const legacy = Transaction.from(fixtures.legacyRawTx)
  assert.deepEqual(increaseGasForTx(legacy, new FeeData(3n, null, null), 110n, 5n).gasPrice, (BigInt(fixtures.gasPrice) * 110n) / 100n)
})

test('HTTP requests time out after HTTP_TIMEOUT, including a stalled body', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write('{"data":') // never finished
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const previous = process.env.HTTP_TIMEOUT
  process.env.HTTP_TIMEOUT = '300'
  const start = Date.now()
  try {
    await assert.rejects(async () => await (await fetchData({ url: `http://127.0.0.1:${port}`, method: 'post', body: '{}' })).json(), { name: 'TimeoutError' })
    assert.ok(Date.now() - start < 3000)
  } finally {
    if (previous === undefined) delete process.env.HTTP_TIMEOUT
    else process.env.HTTP_TIMEOUT = previous
    server.closeAllConnections()
    server.close()
  }
})

// Postgres: rows written by the v5 client and by this client are read back the same way
test('stored transactions in Postgres: v5 legacy row and new EIP-1559 row', { skip: !process.env.RTC_TEST_PG_PORT }, async () => {
  const pg = {
    host: process.env.RTC_TEST_PG_HOST || '127.0.0.1',
    port: Number(process.env.RTC_TEST_PG_PORT),
    user: process.env.RTC_TEST_PG_USER || 'postgres',
    password: process.env.RTC_TEST_PG_PASSWORD || 'postgres',
    database: process.env.RTC_TEST_PG_DATABASE || 'postgres',
    max: 2
  }
  const db = new DB(pg, pg, { epochLengthInSeconds: EPOCH_LENGTH })
  const receiver = '0x' + Date.now().toString(16).padStart(40, '0')
  await db.init(receiver)
  await db.createRequiredTables()
  const pool = (db as any).receiverPool
  try {
    // the row exactly as the v5 client inserted it
    await pool.query(`INSERT INTO public.operations_${receiver}(operation, epoch, hash, data) VALUES (1, 101, '${fixtures.hash}', '${fixtures.legacyRawTx}')`)
    const v5Rows = await db.getLastOperationData()
    assert.equal(Transaction.from(v5Rows[0].data).hash, v5Rows[0].hash)

    const raw = await signedTx(new Wallet(TEST_KEY))
    await db.savePendingTransaction(2, 102, raw)
    await db.savePendingTransaction(2, 103, raw)
    const rows = await db.getLastOperationData()
    assert.deepEqual(rows.map((r) => r.epoch), [103, 102])
    assert.equal(rows[0].data, raw)
    assert.equal(rows[0].hash, Transaction.from(raw).hash)
    await db.updateLatestEpoch(103)
    assert.equal(await db.getLastProcessedEpoch(), 103)
  } finally {
    await pool.query(`DROP TABLE public.operations_${receiver}; DROP TABLE public.lastSubmitted_${receiver};`)
    await (db as any).ticketPool.end()
    await pool.end()
  }
})
