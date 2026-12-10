import { sdk } from './sdk';

export { MetaEarthSDK, sdk } from './sdk';
export type { SDKConfig, SDKOptions, Environment, Network, Layer, ContractLayer, WalletAddressType, WalletInfo, TransferParams, BindSubAccountParams, MeIdInfo, MeIdLookupResult, FlexibleStakingParams, FixedDepositParams, WithdrawFixedDepositParams, FixedDepositState, FixedDepositConfigStatus, FixedDepositConfig, FixedDepositConfigResult, FixedDepositRecord, ProposalParams, VoteParams, DeployContractParams, ExecuteContractParams, BalanceInfo, EvmTransactionOptions, DeployEvmContractParams, ExecuteEvmContractParams, QueryEvmContractParams, EvmDeploymentResult, EvmExecutionResult, EvmContractInfo, } from './types';
export { detectEnvironment, isBrowser, isNode } from './utils/environment';
export { Logger } from './utils/logger';
export { createMeWallet } from './modules/wallet/service';
export type { CreateMeWalletParams, MeWalletAccount } from './modules/wallet/service';
export * from './api';
export default sdk;
//# sourceMappingURL=index.d.ts.map