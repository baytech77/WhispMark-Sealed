# Whispmark Sealed (`whispmark_sealed`) — Project Overview

## Summary
Whispmark Sealed is a web application for hiding encrypted notes inside PNG images and proving an image’s origin on ME Network. It combines local, password-based steganography with on-chain attestation: the note stays inside the PNG, while only the PNG’s SHA-256 digest and the sealer’s address are recorded on-chain.

## Who the Project Is For
- **Creators and senders** who need to share a private note or proof-bearing image and later show who sealed it.
- **Recipients and reviewers** who need to verify that a received PNG is the original sealed file and identify the sender’s wallet identity.
- **ME Network users and builders** who want a practical EVM + CosmWasm dApp flow for signing, deploying, and verifying records on MEC testnet.
- **Teams needing lightweight provenance** for image-based handoff without uploading note contents to a server or blockchain.

## Problem It Solves
- **Private message delivery:** ordinary image sharing exposes text separately; Whispmark embeds the note in the PNG and encrypts it with a user password.
- **Tampering detection:** screenshots, resizing, recompression, or edits change the PNG bytes and therefore change its SHA-256 digest, making altered files fail verification.
- **Sender attribution:** a digest alone does not prove who published it; sealing records the sender address on ME Network.
- **Trust without content disclosure:** verification proves the exact PNG digest was sealed by an address without storing the note, password, or decryption key on-chain.
- **Cross-wallet usability:** users can work with common EVM wallets (MetaMask, Rabby, etc.) or Meta Earth Wallet’s Cosmos signing flow.

## Main Features
- **Encrypt and hide notes in PNGs:** users enter a note and password, then encode the encrypted payload into a PNG image.
- **Decode with password:** recipients open the PNG in the app and provide the password to decrypt the hidden note; the app validates that the file was encoded by Whispmark before prompting/decoding.
- **PNG digest fingerprinting:** the app computes a SHA-256 hash of the selected PNG as the seal/verification identifier.
- **One-time seal (first writer wins):** a PNG digest can be sealed only once per registry; existing seals block redeploy/reseal and show the original sealer.
- **Dual contract support:**
  - **EVM/Solidity (`contracts/whispmark_sealed.sol`)** for injected EIP-1193 wallets, using `seal(bytes32)`, `verify(bytes32)`, and `verifySender(bytes32,address)`.
  - **CosmWasm (`contracts/cosmwasm/`)** for Meta Earth Wallet, storing the same digest/sender/timestamp model and exposing verify queries.
- **Wallet connection options:** injected EVM wallet connect/switch/add-network flow, Meta Earth Wallet CosmWasm connect, and WalletConnect/Reown support for mobile EVM wallets.
- **Deploy and seal workflow:** deploy a registry contract (when needed), seal the PNG digest with a wallet signature/transaction, and receive confirmation.
- **Verification workflow:** verify a PNG against a contract by comparing the computed digest to the on-chain record; no signer is required for read verification.
- **Recipient verification links:** deploy/seal produces links like `sealed.html?contract=...&hash=...` (including dual EVM/CW contract params where used) so recipients can verify with prefilled contract details.
- **Sender identity display:** shows wallet address forms (`0x…` / `me1…` where applicable) and attempts ME ID (DID) lookup for human-readable sender identity.
- **Safety/UX checks:** verification-link mode disables sealing, hash mismatch warns about altered/resized/recompressed PNGs, and explicit RPC-repair guidance is provided for MetaMask RPC issues.
- **Static, zero-dependency runtime:** served by a small Node static server (`server.js`); no build-time app framework is required.

## How It Uses ME Network
- **Target network:** ME Network MEC testnet (EVM chain ID `400` / `0x190`, symbol `MEC`, decimals `18`), with official explorer links for transaction visibility.
- **EVM contract path:** the app deploys/calls the Solidity `whispmark_sealed` contract on MEC testnet. Wallets sign `eth_sendTransaction` requests locally; the app never receives private keys or seed phrases.
- **CosmWasm contract path:** for Meta Earth Wallet (`window.meWallet`, Cosmos-style API), the app stores/instantiates the compiled `whispmark_sealed.wasm` contract and executes `{"seal":{"hash":"0x..."}}`, then reads records via LCD queries.
- **On-chain data model:** only the PNG SHA-256 digest, sealer address, and seal timestamp/existence are stored. The encrypted note, password, and plaintext never go on-chain.
- **RPC access:** `server.js` exposes a same-origin `/evm-rpc` proxy to the MEC testnet EVM RPC, with caching/fallback handling for common read calls (e.g., chain ID, block, and fee methods) to improve browser wallet stability.
- **LCD/REST access:** `server.js` exposes a same-origin `/me-lcd/` proxy to ME LCD/REST endpoints (`cosmwasm/`, `cosmos/`, `metaearth/` allowlist) so browser verification and ME ID lookups avoid mixed-content/CORS issues.
- **Identity mapping:** the app derives/displays corresponding ME/EVM address forms for the same account bytes and can query ME Network for registered ME ID (DID) metadata through the LCD proxy.
- **Verification trust model:** anyone with the PNG and contract reference can recompute the digest locally and confirm the matching on-chain seal on ME Network; a mismatch indicates the file is not the sealed original.
