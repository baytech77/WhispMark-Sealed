# Code and how to try the project

## Repository
- **Repository link:** https://github.com/baytech77/WhispMark-Sealed
- **Branch:** `main`
- **Final commit:** `5b8672e` (`whispmark: deployment setup`)

> If this repository is private, grant reviewers access to the GitHub repository before review.

## Live demo
- **Railway demo:** https://whispmark-sealed.up.railway.app/

## Local instructions (run the code)

### Prerequisites
- Node.js `>= 20`
- A modern browser (Chrome/Edge/Brave recommended for wallet testing)
- For wallet features: MetaMask (EVM) and/or Meta Earth Wallet extension
- MEC testnet gas tokens in your connected testnet wallet (claim from the faucet before deploying/sealing): https://www.mec.me/en-US/faucet

### Run locally
1. Clone the repository:
   ```bash
   git clone https://github.com/baytech77/WhispMark-Sealed.git
   cd WhispMark-Sealed
   ```
2. Start the static server (no npm dependencies required):
   ```bash
   npm start
   ```
   (or `node server.js`)
3. Open the app in a browser:
   - http://localhost:8080

### Try the project
1. **Hide/encrypt a note:** open `http://localhost:8080/app.html`, choose a PNG, enter a note and password, then encode/download the PNG.
2. **Claim testnet faucet tokens:** open https://www.mec.me/en-US/faucet and claim MEC testnet tokens to the same testnet wallet you will connect (needed for gas).
3. **Seal a PNG on ME Network (MEC testnet):** open `http://localhost:8080/sealed.html`, connect your testnet wallet, deploy/select a contract, and seal the PNG digest.
4. **Verify a seal:** use the Verify tab or a verification link (`sealed.html?contract=...&hash=...`) and select the same original PNG.

### Notes
- Serve over `http://localhost` (not `file://`) so ES modules, crypto, and wallet/LCD proxy routes work.
- The app uses ME Network MEC testnet settings (chain `400` / `0x190`) and same-origin proxies (`/evm-rpc`, `/me-lcd/`).
- No secrets or environment variables are required for local run.


