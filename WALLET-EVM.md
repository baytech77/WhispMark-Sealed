# MEC testnet wallet (connect + signing)

The sealed panel (`sealed.html`) has a **WALLET** card. An injected EIP-1193 EVM wallet (MetaMask,
Rabby, Trust, Coinbase…) is the primary path: it deploys the Solidity contract in a single
transaction and seals via `eth_sendTransaction`. The official Meta Earth Wallet extension is still
supported for the CosmWasm path through a dedicated secondary button. No private-key import is
required either way.

What connecting does:

- `eth_requestAccounts` (connect only)
- `eth_chainId` (read the current chain)
- `wallet_switchEthereumChain` -> `wallet_addEthereumChain` fallback when the wallet answers 4902
- `eth_blockNumber` once after connecting, as a read-only proof the RPC answers
- listens for `chainChanged` / `accountsChanged` / `disconnect` to keep the status pill honest

What the connected EVM wallet signs (EVM contract path):

- deploy -> `eth_sendTransaction` with the contract bytecode, then `eth_getTransactionReceipt`
- seal -> `eth_sendTransaction` to `seal(bytes32)` (`0xb07eeda8`)
- verify -> `eth_call` to `verify(bytes32)` (`0x75e36616`), decoded in the page

What the Meta Earth Wallet extension signs (CosmWasm path):

- deploy -> `requestTransaction` `ContractDeploy` with the wasm bytecode (store), then
  `ContractDeploy` with the resulting `codeId` + `initMsg` (instantiate)
- seal -> `requestTransaction` `ContractExecution` to the `me1…` contract, `msg` =
  `{"seal":{"hash":"0x…"}}`
- verify -> no signer; a `smart` read through the `/me-lcd` proxy

The app never asks for a private key or seed phrase: deploy/seal are signed only by the connected
wallet or extension. Connecting itself sends no transaction or signature.

### EVM wallet first, MEC wallet as the explicit CosmWasm option

The primary **Connect EVM wallet** button uses an injected EIP-1193 wallet when one is available, so
deploy is a single `eth_sendTransaction`. If no EVM wallet is present, it falls back to the official
Meta Earth Wallet extension (`window.meWallet`), reads the `me1…` account and derives the matching
`0x…` address from the same 20 bytes. When both are installed the EVM wallet wins; the secondary
**Use Meta Earth Wallet (CosmWasm)** button always connects the extension on demand.

The content script injects `window.meWallet` at document-idle, which can be after the page's load
event. The page therefore polls for it and the **Connect** button waits up to ~2s for a late wallet,
so detection does not require a reload. Extensions do not run on `file://` pages — serve the app from
`http://localhost:8080` or another `http(s)://` origin.

The extension bridge only forwards requests whose `paramsStr` is a JSON string, so the page calls
`connect(JSON.stringify({ appName }))` and `getAccount('{}')`; passing no argument makes the request
hang until the bridge timeout. Connecting opens the extension's approval window — unlock and
approve the site there. Rejections and popup closures are reported as cancelled, and the request times
out after three minutes instead of waiting for the bridge's five-minute limit.

The injected **EIP-1193** EVM wallet path is first-class:

- **EIP-6963** announcements are collected (MetaMask, Rabby, Trust, Coinbase, OKX and wallets that
  follow the standard).
- Legacy injected providers are also probed: `window.ethereum` (and
  `window.ethereum.providers` when several are installed).
- A wallet that identifies itself as Meta Earth/MEC is listed first and preselected. When more than
  one wallet is present a **Wallet to connect** picker appears; the last choice is saved in this
  browser. With a single wallet the picker stays hidden and the connect button uses it directly.
- If a wallet returns a Cosmos `me1…` account instead of an EVM `0x…` address, the page explains
  that and asks you to switch the wallet to its ETH/EVM account before connecting.
- Discovery is re-run when the tab regains focus, so a wallet installed after the page loaded is
  picked up without a manual reload.

### The Meta Earth Wallet extension signs Cosmos (CosmWasm)

The official **Meta Earth Wallet** extension (v3.5.x) injects `window.meWallet`, a **Cosmos** API
(`connect`/`getAccount`/`requestTransaction`/`estimateGasFee`). It does **not** inject
`window.ethereum` and does **not** implement EIP-6963. This was verified by unpacking the published
extension (v3.5.10). It cannot sign EVM `eth_*` transactions, so the page uses the MEC-native path
instead of asking for a separate EVM wallet.

`contracts/cosmwasm/` is a small CosmWasm contract that stores `{sender, timestamp}` per SHA-256
digest (first-writer-wins) and answers `verify`/`verify_sender` queries. The page loads the compiled
`contracts/cosmwasm/artifacts/whispmark_sealed.wasm`, then drives the extension with:

- `ContractDeploy` + `wasmByteCode` -> returns `codeId`
- `ContractDeploy` + `codeId`, `label`, `initMsg:'{}'` -> returns `contractAddress` (`me1…`)
- `ContractExecution` + `contractAddress`, `msg:'{"seal":{"hash":"0x…"}}'` -> returns `txHash`

Bridge requests must pass their params as a JSON string (see above), and every request opens the
extension's approval window. Deploy needs two approvals (store, then instantiate); seal needs one.
Verify is a read-only `smart` query through the same-origin `/me-lcd` proxy, so no signer is needed.
The extension never exports its private key, so there is nothing to import.

Prefixes aside, `me1…` and `0x…` are the same key: the contract records the signer as the canonical
`me1…` bech32 address.

Official Meta Earth Wallet extension:
`https://chromewebstore.google.com/detail/meta-earth-wallet/baokghoddjopfpobfonciijjedpfbnfc`

### WalletConnect (optional)

The card has an optional **WalletConnect** flow: paste a Reown/WalletConnect Project ID (saved in
this browser), scan the QR with a MEC testnet wallet, and the same EVM signing path is used. The
WalletConnect bundle is loaded on demand from a CDN only when you press that button, so the default
page stays dependency-free; the direct MEC connection does not need it.

WalletConnect validates the network's RPC and rejects any non-HTTPS URL. The project default is the
HTTPS Hub testnet EVM RPC, so it can initialise without extra setup. If a custom HTTP endpoint is
pasted into **Custom EVM RPC**, pressing Connect with WalletConnect shows a clear message and focuses
that field instead of surfacing WalletConnect's raw `rpcUrls` error.


## Sender ME ID and recipient flow

The sealed result shows the sender's ME identity as a bech32 `me1…` address next to the `0x…`
address, e.g. `0xabc… (ME ID me1…)`. Meta Earth accounts are ethsecp256k1 (Keccak256) accounts, so
both encodings are the same 20 bytes and the `me1…` form is derived offline.

On top of that derived identity, the page performs a real **ME ID lookup** against the network:
`/metaearth/did/did?address=me1…` for a main account and
`/metaearth/kyc/QuerySubAccountDidResponse?sub_account=0x…` for an EVM sub-account (the same queries
the official SDK exposes as `identity.getMeIdByAddress`/`getMeIdBySubAccount`). The lookup is
relayed through the same-origin `/me-lcd` proxy, so it works over HTTPS, and it is best-effort with
a short timeout: when the account has no registered ME ID (a common testnet case) or the network is
unreachable, the derived `me1…` identity is still shown. (The explorer's account-detail API requires
signed requests and returns 403/404 to third-party calls, so the app does not depend on it.)

The **Account address** field accepts either form: paste a `me1…` ME address and the page derives
its `0x…` account, or paste a `0x…` address and it shows the matching ME ID. A pasted address is
**read-only** — it can be used for identity display and recipient verification, but deploy/seal need
a connected signer (Meta Earth Wallet for CosmWasm or an EVM wallet for the EVM contract), because an
address alone cannot produce a signature.

After deploying or sealing, the page shows a recipient verification link of the form
`sealed.html?contract=me1…&hash=0x…` (CosmWasm) or `sealed.html?contract=0x…&hash=0x…` (EVM).
Opening it prefills the contract (the recipient never has to deploy), and selecting the received PNG
compares its SHA-256 to the link before the on-chain check: a match is confirmed, while a resized or
recompressed copy is flagged immediately.

The embed page also has **Seal this PNG on ME**, which hands the freshly encoded PNG to the seal
page through IndexedDB so the sender does not re-pick the file. Both pages warn that only the
original PNG works, because resizing, screenshots or recompression change the hash and break the
seal and the hidden note.

### A digest can be sealed once (first writer wins)

Both contracts enforce first-writer-wins: `whispmark_sealed.seal` reverts with `already sealed`, and
the CosmWasm `seal` returns an `already sealed` error, so a second wallet can never replace the
original sender attestation. The page enforces the same rule before signing: if the digest is
already sealed by the connected wallet it says so and sends no transaction; if it is sealed by a
different wallet it names that sender and refuses to sign. The same check runs before **Deploy**, so
a wallet cannot spin up a fresh registry to re-seal an image already sealed by another wallet (e.g.
when a verification link has prefilled the contract). After signing it re-reads the record and only
reports success when the recorded sender is the connected wallet, which also covers the race where
another wallet seals the same digest first.

## Network metadata

| Field | Value |
| --- | --- |
| Network name | `Meta Earth Testnet` |
| Chain ID | `400` (`0x190`) |
| Native currency | `MEC`, 18 decimals |
| EVM RPC | same-origin `/evm-rpc` proxy to `https://beta-hub-8545.explorer-testnet.me` |
| Block explorer | `https://www.explorer-testnet.me` |

Source: Meta Earth developer docs (connect to test network) and the Hub testnet EVM RPC endpoint
supplied for this project. The expected chain ID is `0x190` (400).

### Custom EVM RPC

The wallet is configured with the app's same-origin `/evm-rpc` proxy. The proxy relays to the HTTPS
Hub RPC and caches `eth_getBlockByNumber`/`eth_blockNumber` briefly, preventing MetaMask's repeated
block polls from rate-limiting the upstream endpoint. If the upstream returns an error, the proxy
serves the last good block (or a safe placeholder) instead of an error response, so MetaMask does not
enter its "RPC endpoint returned too many errors" retry loop. Use **Fix MetaMask RPC** after connecting
to re-approve the network with the proxy URL. The **Custom EVM RPC** field remains available for an
alternate chain-400 JSON-RPC endpoint; when set, the add/switch, deploy, seal, verify and read-only
calls all use it instead. The Cosmos RPC `https://beta-hub-26657.explorer-testnet.me` is Tendermint
RPC, not EVM JSON-RPC, so it will not work in that field. Read-only EVM verification uses a direct
`eth_call` and does not start the SDK's block poller, so a rate-limited endpoint cannot cause
`eth_getBlockByNumber` retry loops.

## Tests

`node tests/wallet-evm.test.cjs` (needs Playwright; it starts `server.js` on :8080 if nothing is
listening). Coverage: no wallet installed, wrong chain + 4902 add path, already on 400, rejected
connect, rejected switch, add that does not move the active chain, later `chainChanged` /
`accountsChanged`, MEC-direct connect with string params, late-injected extension detection, the
CosmWasm deploy → seal → verify flow against a mocked `meWallet` + mocked `/me-lcd`, and one live
check that reads chain 400's real block height through the browser. The CosmWasm deploy/seal
assertions check the exact `ContractDeploy`/`ContractExecution` payloads (including the string
`paramsStr` requirement), while verify is exercised through the masked LCD route.

These are **mock-provider tests**: a fake `window.ethereum` is installed before page scripts run, so
the app's requests, payloads and UI states are exercised for real, but no real MetaMask dialog or
real wallet signature was involved. The live part proves the shipped chain ID + RPC pair against the
actual testnet. Case 18 also proves a second wallet cannot seal a digest that another address
already sealed (EVM and CosmWasm), and that no second seal transaction is sent.

## Live end-to-end probe

`tests/live-seal-probe.cjs` (or `npm run probe -- ./note.png`) drives a **real headed browser** and
waits for you to approve each transaction in your own wallet — it never asks for a private key or
seed phrase. It starts `server.js` if needed, logs every chain request/response, and gives a small
command prompt (`file`, `deploy`, `seal`, `verify`, `status`, `link`, `quit`). Load a wallet
extension with `EXTENSIONS=<unpacked dir>`, keep a persistent profile with `PROFILE_DIR=<dir>` (so
the wallet stays unlocked), and use `CHROME_PATH` to point at Chromium/Chrome. Run `seal` a second
time after a successful seal to watch first-writer-wins refuse it.
