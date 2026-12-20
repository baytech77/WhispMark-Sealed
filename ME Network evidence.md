# ME Network Evidence

## 1. Project / Repository Evidence
- **Project:** Whispmark Sealed (`whispmark_sealed`) — PNG note sealing/verification dApp.
- **Repository:** https://github.com/baytech77/WhispMark-Sealed
- **Branch:** `main`
- **Final recorded commit:** `5b8672e` — `whispmark: deployment setup` (2026-12-18, Author: baytech77 <adesakinadebayo77@gmail.com>)
- **Live demo (Railway):** https://whispmark-sealed.up.railway.app/

## 2. ME Network Integration Scope
- **Integration type:** ME Network Hub/testnet dApp integration (EVM + CosmWasm signing/verification). 
- **RollApp deployment:** Not applicable. This repository contains a web dApp and smart contracts; it does not contain RollApp chain deployment/config artifacts.
- **Network target:** ME Network MEC testnet.

## 3. Network / Hub Integration Configuration (Code Evidence)
- **EVM chain (wallet config):** `Meta Earth Testnet`, chain ID `400` (`0x190`), native currency `MEC` (18 decimals). (`wallet-evm.js`, `WALLET-EVM.md`)
- **EVM RPC upstream used by app/proxy:** `https://beta-hub-8545.explorer-testnet.me` (default). (`server.js`, `wallet-evm.js`)
- **Explorer:** `https://www.explorer-testnet.me`. (`wallet-evm.js`)
- **LCD/REST upstream used by proxy:** `http://118.175.0.249:1317` (default). (`server.js`)
- **Same-origin proxies (Hub access from browser):**
  - `/evm-rpc` -> MEC EVM JSON-RPC (read/write RPC calls, with caching/fallback for selected read methods). (`server.js`)
  - `/me-lcd/` -> ME LCD/REST allowlisted read paths (`cosmwasm/`, `cosmos/`, `metaearth/`) for contract queries and ME ID/DID lookup. (`server.js`)
- **Wallet signing paths:**
  - EVM wallets (EIP-1193/MetaMask etc.): `eth_sendTransaction` / `eth_call` for Solidity contract deploy/seal/verify.
  - Meta Earth Wallet extension (`window.meWallet`, Cosmos/CosmWasm API): `ContractDeploy` (store/instantiate) and `ContractExecution` for CosmWasm seal; verify via LCD smart query.

## 4. Smart Contract Evidence

### 4.1 EVM (Solidity) Contract
- **Source:** `contracts/whispmark_sealed.sol`
- **Contract:** `whispmark_sealed`
- **Purpose:** Stores PNG SHA-256 digest -> `{sender, sealedAt, exists}`; first writer wins.
- **Methods:** `seal(bytes32)`, `verify(bytes32)`, `verifySender(bytes32,address)`.
- **Compiled artifacts:** `contracts/out/whispmark_sealed.abi`, `contracts/out/whispmark_sealed.bin`
- **ABI (from artifact):** includes `Sealed(bytes32 indexed pngHash, address indexed sender, uint256 sealedAt)`, `seal(bytes32)`, `verify(bytes32)`, `verifySender(bytes32,address)`.
- **Bytecode (from artifact):** `0x6080604052348015...` (see `contracts/out/whispmark_sealed.bin`).
- **Artifact SHA-256 (repo):**
  - `contracts/whispmark_sealed.sol`: `5573c465f9aad074307113cdd1b9703d84e22becf2f4134a79577a7b8a1489f9`
  - `contracts/out/whispmark_sealed.abi`: `a40d0b6a73e1e94de87e348ea60d1d6d355209d778615fcb9aba68e7bb506876`
  - `contracts/out/whispmark_sealed.bin`: `7d86ef4d1719cf03f277ebc5e7454c569db8f32d3ea927f0552d1a4f8d4514bd`

### 4.2 CosmWasm Contract
- **Source:** `contracts/cosmwasm/src/lib.rs`
- **Package:** `whispmark_sealed` (`contracts/cosmwasm/Cargo.toml`)
- **Purpose:** Same seal model on CosmWasm (first writer wins), verify query returns sender/timestamp/sealed.
- **Compiled WASM artifact:** `contracts/cosmwasm/artifacts/whispmark_sealed.wasm`
- **WASM SHA-256 (repo):** `77bf5e0363ecc3105e1103504a161545161c593b223bdb72b3a43dd427c8e780`
- **WASM size:** `168297` bytes
- **Known ME testnet code ID referenced by app:** `151` (`sealed-chain.js`, `KNOWN_CODE_IDS = ['151']`; app reuses matching code hash when possible).

## 5. Canonical On-Chain Registry Record (Configured)
- **Configured canonical CosmWasm contract address:** `me1my4633qmxlvrt9dcpqz324kg6l6mmwyzdvnmzjymwxru2909aphqmhacsp`
- **Source of record:** `sealed-contract.js` (`SEALED_CONTRACT_ADDRESS`)
- **Intended use:** shared verification link/registry reference so clients can verify against the same contract.

## 6. Transaction / Call Records (What This Repo Contains)
This repository contains **code-level transaction/call construction evidence** and configured contract records, but it does **not** store live mainnet/testnet transaction hashes from a user’s wallet execution.

### 6.1 EVM transaction/call types implemented
- **Deploy contract:** `eth_sendTransaction` with compiled `SEALED_BYTECODE` (contract creation). (`sealed.js`)
- **Seal digest:** `eth_sendTransaction` calling `seal(bytes32)` selector `0xb07eeda8` with PNG SHA-256 digest. (`sealed.js`, tests)
- **Read verify call:** `eth_call` to `verify(bytes32)` selector `0x75e36616` (no signature/gas tx). (`wallet-evm.js` / `sealed.js`)
- **Receipt/confirmation:** `eth_getTransactionReceipt` polling after tx submission.

### 6.2 CosmWasm transaction/call types implemented
- **Store code:** `ContractDeploy` with `wasmByteCode` (returns code ID/tx hash). (`sealed-chain.js`)
- **Instantiate:** `ContractDeploy` with `codeId`, `label`, `initMsg='{}'` (returns contract address/tx hash). (`sealed-chain.js`)
- **Execute seal:** `ContractExecution` with `msg={"seal":{"hash":"0x..."}}`. (`sealed-chain.js`)
- **Read verify query:** LCD smart query `GET /cosmwasm/wasm/v1/contract/<contract>/smart/<base64({"verify":{"hash":"0x..."}})>`. (`sealed-chain.js`)

### 6.3 Live transaction records to capture during demo/review
- ** EVM wallet Deploy&Sealed Conract results **:
- Wallet (EVM): 0x6e403cf96fbe110138f3c5a49300957a67342844
- Wallet (ME): me1deqre7t0hcgszw8nckjfxqy40fnng2zyspry5g
- PNG SHA-256: 0x31b6408c627be8ef1304a046b5ced723fd254f1f1d88490e98dd170ce092ffe6
- EVM deploy tx: 0x7c451a6a2cfa7f1fedc07163a52096345e47b9703110396f080fdfca6ec96d72 | 
- contract: 0xbe230182e88778b48f8d673f88e7b4b156bd1e73 
- explorer: https://www.explorer-testnet.me/en-US/transactions/796F535AAE612AAC079B52CC1A82D85380B398A9D78CEECDD8BC9D99F2629617?netType=hub | 
- EVM seal tx: 0x43f0bb10df5687430be706aa98fc588ebb180304de9f326904d5126e7b1c316b) 
- explorer: https://www.explorer-testnet.me/en-US/transactions/661CD9AEDA4C003B7EBD7C90E5E23789CF176D42936BD309394431938985AE55?netType=hub

- ** CosmWasm ME wallet Deployed&Sealed Contract rresults **:
- ME wallet ID: me1zh55th4h2xtxhjzta23wyykzezz2sh65amnjsf
- PNG SHA-256: 0xb723c236ed11dba223fc589585def9e59399a5dac5f0b2098d525d695711d9f6
- ME Wallet Contract: me1my4633qmxlvrt9dcpqz324kg6l6mmwyzdvnmzjymwxru2909aphqmhacsp
- ME Wallet Deploy Store tx: 44A0CDE4B5E06DFC238239B529DDCAE524DA69FB60FF9689D3B837D04A58DABD
- ME Wallet code_id: 151
- Explorer: https://www.explorer-testnet.me/en-US/transactions/CD738BA4E17F8CF4338FFE8EE75C34E9CE9EF777DA4D501518DC46F08739E632?netType=hub
- CW instantiate tx: 53F6EDF33A562E8C46D05469843CF84784858532D6D4F805809D00266540D9A7
- Contract: me10umx8fzzjtlha4exwvrsqaezx8qrudk4d0m9p0f77uwx2cgwnkuqqaz597
- CW execute seal tx: 53F6EDF33A562E8C46D05469843CF84784858532D6D4F805809D00266540D9A7
- Explorer: https://www.explorer-testnet.me/en-US/transactions/53F6EDF33A562E8C46D05469843CF84784858532D6D4F805809D00266540D9A7?netType=hub

## 7. Verification / Identity Lookup Evidence (ME Hub APIs)
- **ME ID (DID) lookup (best-effort):** app queries ME Network identity endpoints via `/me-lcd` proxy:
  - `/metaearth/did/did?address=me1…` (main account)
  - `/metaearth/kyc/QuerySubAccountDidResponse?sub_account=0x…` (EVM sub-account)
- **Purpose:** display sender ME identity/DID details alongside on-chain seal record.

## 8. Operational Evidence
- **Healthcheck endpoint:** `GET /healthz` returns `200 ok` (`server.js`, Railway config).
- **Deployment config:** `railway.json` (Nixpacks, `node server.js`, healthcheck `/healthz`).
- **Local run:** `npm start` -> `http://localhost:8080`.
- **Test evidence in repo:** mock Playwright suite `tests/wallet-evm.test.cjs` covers mocked EVM/CosmWasm deploy-seal-verify flows (not a live on-chain transaction log).

## 9. Evidence Limitations
- No private keys, seed phrases, or user-signed transaction payload secrets are stored in the repo.
- Live on-chain transaction hashes are produced only when a reviewer/user connects a real wallet and approves transactions; those hashes should be collected from the wallet/explorer during execution and added to submission records if required.
