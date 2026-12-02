import { ReceiverStaking__factory } from './generated/factories/ReceiverStaking__factory'
import { type ReceiverStaking } from './generated/ReceiverStaking'

import { IClusterSelector__factory } from './generated/factories/IClusterSelector__factory'

import { ClusterRewards__factory } from './generated/factories/ClusterRewards__factory'
import { type ClusterRewards } from './generated/ClusterRewards'

import { type BigNumberish, type Signer, ZeroAddress } from 'ethers'
import { type AllClusterSelectors, type ClusterSelector, type SelectedClustersListPerNetwork } from './types'

export class ContractCache {
  public START_TIME: number
  public EPOCH_LENGTH: number
  public receiver: string

  private initialized: boolean

  private readonly signer: Signer
  private readonly receiverStaking: ReceiverStaking
  private readonly clusterRewards: ClusterRewards
  private readonly allClusterSelectors: AllClusterSelectors = {}

  private selectedNodesPerNetwork: SelectedClustersListPerNetwork = {}

  constructor (receiverStakingAddress: string, clusterRewardAddress: string, clusterSelectors: ClusterSelector[], signer: Signer) {
    this.receiverStaking = ReceiverStaking__factory.connect(receiverStakingAddress, signer)
    this.clusterRewards = ClusterRewards__factory.connect(clusterRewardAddress, signer)
    this.signer = signer

    for (let index = 0; index < clusterSelectors.length; index++) {
      const element = clusterSelectors[index]
      this.allClusterSelectors[element.networkId] = IClusterSelector__factory.connect(element.contractAddress, signer)
    }
  }

  public async init (): Promise<void> {
    this.receiver = await this.receiverStaking.signerToStaker(await this.signer.getAddress())
    if(this.receiver == ZeroAddress) throw new Error("Signer not registered");
    this.START_TIME = Number(await this.receiverStaking.START_TIME.staticCall())
    this.EPOCH_LENGTH = Number(await this.receiverStaking.EPOCH_LENGTH.staticCall())
    this.initialized = true;
  }

  public if_init (): void {
    if (!this.initialized) throw new Error('Not initialized, call object.init(), before using')
  }

  public getEpoch(time: number):  number {
    return parseInt(((time - this.START_TIME)/(this.EPOCH_LENGTH)) +  "") + 1;
  }

  public async getEpochTime (epochNumber: BigNumberish): Promise<[number, number]> {
    this.if_init()    

    const epochStartTime = (Number(epochNumber) - 1) * this.EPOCH_LENGTH + this.START_TIME
    const epochEndTime = Number(epochNumber) * this.EPOCH_LENGTH + this.START_TIME

    return [epochStartTime, epochEndTime]
  }

  public async getSelectedClusters (networkId: string, epoch: BigNumberish): Promise<string[]> {
    this.if_init()

    const clusterSelector = this.allClusterSelectors[networkId]
    if (!clusterSelector) {
      throw new Error('epoch selector not available for given network')
    }

    if (!this.selectedNodesPerNetwork[networkId]) {
      this.selectedNodesPerNetwork[networkId] = {}
    }

    epoch = Number(epoch)

    if (this.selectedNodesPerNetwork[networkId][epoch]) {
      return this.selectedNodesPerNetwork[networkId][epoch]
    }

    let selectedNodes: string[]
    try {
      selectedNodes = await clusterSelector.getClusters.staticCall(epoch)
    } catch (ex) {
      const isCallException = (ex as { code?: string })?.code === 'CALL_EXCEPTION'
      const isPastEpoch = epoch < this.getEpoch(Math.floor(Date.now() / 1000))
 
      if (!isCallException || !isPastEpoch) {
        throw ex
      }

      console.warn(`${(new Date()).toJSON()} getClusters reverted for past epoch ${epoch} on network ${networkId}, treating as no clusters selected`)
      selectedNodes = []
    }
    this.selectedNodesPerNetwork[networkId][epoch] = selectedNodes
    return selectedNodes
  }

  // call this function if selected epochs are already known
  public updateSelectedClustersExternally (networkId: string, epochs: BigNumberish[], clusters: string[][]): void {
    if (epochs.length !== clusters.length) {
      throw new Error('epoch.length and clusters.length should be same')
    }
    if (!this.selectedNodesPerNetwork[networkId]) {
      this.selectedNodesPerNetwork[networkId] = {}
    }

    for (let index = 0; index < epochs.length; index++) {
      const epoch = Number(epochs[index])
      if (!this.selectedNodesPerNetwork[networkId][epoch]) {
        this.selectedNodesPerNetwork[networkId][epoch] = clusters[index].map((a) => a.toLowerCase())
      }
    }
  }

  public async checkIfTicketIsIssued (epoch: string): Promise<boolean> {
    this.if_init();

    // errors are not caught here, a failed call does not mean that tickets are not issued
    return await this.clusterRewards.isTicketsIssued.staticCall(this.receiver, epoch)
  }

  public async getLatestEpoch (): Promise<number> {
    // TODO: try to fetch info without contract
    const [, latestEpoch] = await this.receiverStaking.getEpochInfo.staticCall(1)

    return Number(latestEpoch)
  }
}
