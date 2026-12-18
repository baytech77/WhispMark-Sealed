# whispmark_sealed
whispmark_sealed hides encrypted notes inside PNG images, then uses ME Network to verify the sender and detect image tampering without putting the note or password on-chain

## Run locally

It is a plain static site. `npm start` serves it on http://localhost:8080 (zero dependencies).

The UI uses precompiled Tailwind CSS (`tailwind.css`), so the site stays dependency-free at runtime.
To rebuild it after editing markup or `src/tailwind.input.css`:
`npx tailwindcss@3.4.17 -i src/tailwind.input.css -o tailwind.css --minify` (tokens live in `tailwind.config.js`).

## MEC testnet wallet

The primary **Connect EVM wallet** button uses any injected EIP-1193/EIP-6963 wallet (MetaMask,
Rabby, Trust, Coinbase…) and puts it on chain 400 so deploy and seal are a single
`eth_sendTransaction`. The official **Meta Earth Wallet** extension is still supported for CosmWasm
signing through the separate **Use Meta Earth Wallet (CosmWasm)** button; connecting it reads the
MEC account (`me1…`) and derives its EVM `0x…` address from the same key. WalletConnect/Reown
remains available for mobile.

The extension injects its API shortly after the page loads, so the page keeps polling for it and the
**Connect** button waits briefly when no other EVM wallet is present — no manual refresh needed. Open
the app over `http://localhost:8080` (or another `http(s)://` origin); extensions do not inject into
`file://` pages.

Pressing **Connect** opens the wallet's approval window. Unlock Meta Earth Wallet if asked and approve
the site; the page waits up to three minutes for that approval. If you close or reject the window, the
page shows that the request was cancelled and you can try again.

An injected **EIP-1193/EIP-6963** EVM wallet is the primary signing path: the page deploys the
Solidity `whispmark_sealed` contract in one transaction and signs `seal(bytes32)` with
`eth_sendTransaction`. The **Meta Earth Wallet** extension injects `window.meWallet` (a Cosmos-only
API, not an EVM provider), so its path runs against the small **CosmWasm** contract
(`contracts/cosmwasm/`) that records the same digest and sender. Verifying a shared file needs no
signer at all. Neither path asks for a private key or seed phrase.

Details, network metadata, the Hub testnet EVM RPC and the test harness: see `WALLET-EVM.md`.

## CosmWasm contract (MEC-native)

`contracts/cosmwasm/` is a minimal CosmWasm contract: `seal` is first-writer-wins and rejects an
already-sealed digest (same as `whispmark_sealed.sol`), while `verify`/`verify_sender` read the record
back. The compiled bytecode ships at
`contracts/cosmwasm/artifacts/whispmark_sealed.wasm`, and the page loads it, stores it with
`ContractDeploy`, instantiates it, then signs `ContractExecution` `{"seal":{"hash":"0x…"}}`. Reads
(verify) go through the same-origin `/me-lcd` REST proxy in `server.js`, so they work from an HTTPS
page without mixed-content problems. Rebuild with:

```sh
cd contracts/cosmwasm
cargo build --release --target wasm32-unknown-unknown
cp target/wasm32-unknown-unknown/release/whispmark_sealed.wasm artifacts/
```

## Sender identity and recipient flow

Sealing records the SHA-256 digest with the sender's address. The result shows the sender's `me1…`
identity next to the `0x…` address (both are the same 20 bytes, derived offline), and then performs
a real **ME ID lookup**: the page queries ME Network for the account's registered ME ID (DID) and
shows the DID, status and region when one exists. The lookup goes through the same-origin `/me-lcd`
proxy, so it also works from an HTTPS page; if the account has no registered ME ID or the network
is unreachable, the derived `me1…` identity is still shown.

The account field accepts either a `me1…` or `0x…` address and shows the other form. An address
pasted on its own is read-only: it is enough to display identity and verify a shared file, but
deploy/seal need a connected signer — Meta Earth Wallet for the CosmWasm contract or an EVM wallet
for the EVM contract.

The seal page has two tabs — **Deploy & seal PNG** and **Verify a seal** — so senders and recipients
see only the controls they need (the shared PNG picker and hash stay visible in both). Opening a
verification link starts on the Verify tab.

After deploy or seal, the page shows a **recipient verification link**
(`sealed.html?contract=me1…&hash=0x…` for CosmWasm, or `contract=0x…` for EVM). It prefills the
contract so the recipient does not need to deploy; selecting the received PNG checks its hash
against the link and flags a resized or recompressed copy before the on-chain check. The embed
result also has **Seal this PNG on ME**, which passes the encoded PNG straight to the seal page.
Both pages warn that only the original PNG works: resizing, screenshots and recompression change the
hash and break the seal and hidden note.

For global cross-browser recognition, set one canonical contract address in
`sealed-contract.js` (`SEALED_CONTRACT_ADDRESS`) after a one-time deploy and ship that value.
When a canonical address is set, the app prefers it over per-browser `localStorage` (shared
verification links still override). The contract is first-seal-wins per hash, so any wallet/client
checking the same canonical contract will see an already-sealed image.

## Tests and live probe

`npm test` runs the mock-wallet suite (`tests/wallet-evm.test.cjs`) through a real browser, including
the first-writer-wins checks that a second wallet can neither seal nor deploy a fresh registry for a
PNG another wallet already sealed. For a real
end-to-end deploy → seal → verify, run `npm run probe -- ./note.png`: it opens a headed browser and
waits for you to approve each transaction in your own wallet, logging every chain request/response.
See `WALLET-EVM.md` for the `EXTENSIONS` / `PROFILE_DIR` options.

## Deploy on Railway

The repo ships with `server.js`, `package.json`, `railway.json` and `.railwayignore` for Railway.
Connect `baytech77/whispmark_sealed` in Railway (New Project -> Deploy from GitHub repo), or run
`railway init && railway up` from the repo root, then generate a domain. Healthcheck: `/healthz`.
Full steps, cost notes and post-deploy checks: see `DEPLOY-RAILWAY.md`.
No environment variables or secrets are needed; the ME Network SDK is vendored and runs client-side.
