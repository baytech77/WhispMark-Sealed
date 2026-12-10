/**
 * Sealed workflow: SHA-256 a finished PNG and record the digest plus the
 * sender address on ME Network via the official Meta Earth JS SDK
 * (meta-earth-js-sdk). The note, password and key never touch the chain.
 * Separate module on purpose: app.js (embed/decode) is untouched.
 */
import { SEALED_ABI, SEALED_BYTECODE, SEALED_CONTRACT_ADDRESS } from './sealed-contract.js';
import { deploySealedContract, sealViaMe, verifySealViaLcd, waitForSealViaLcd, lookupMeId, ME_ADDRESS_RE } from './sealed-chain.js';
import { callContract, connectInjected, connectMeWallet, detectCosmosOnlyWallet, detectMeWallet, detectProvider, ensureMeTestnet, evmToMeAddress, getWalletOptions, isEvmAddress, isMeTestnet, meAddressToEvm, parseAccountAddress, probeRpc, requestProviderDiscovery, sendTransaction, shortAddress, startProviderDiscovery, waitForReceipt, watchWallet, WalletError } from './wallet-evm.js';

const $ = (id) => document.getElementById(id);
const ui = {
  file: $('sealed-file'), zone: $('sealed-dropzone'), chip: $('sealed-file-chip'),
  hashOut: $('sealed-hash'), account: $('sealed-account'),
  network: $('sealed-network'), contractAddr: $('sealed-contract-address'),
  deployButton: $('sealed-deploy-button'), sealButton: $('sealed-seal-button'),
  verifyButton: $('sealed-verify-button'), feedback: $('sealed-feedback'),
  result: $('sealed-result'), resultText: $('sealed-result-text'), resultNext: $('sealed-result-next'), resultActions: $('sealed-result-actions'),
  netDot: $('sealed-net-dot'), netStatus: $('sealed-net-status'),
  walletButton: $('sealed-wallet-button'), meWalletButton: $('sealed-me-wallet-button'), walletStatus: $('sealed-wallet-status'),
  walletDot: $('sealed-wallet-dot'), walletStatusText: $('sealed-wallet-status-text'),
  rpcOverride: $('sealed-rpc-override'), wcProject: $('sealed-wc-project'),
  wcButton: $('sealed-wc-button'), wcDetails: $('sealed-wc-details'),
  walletPicker: $('sealed-wallet-picker'), walletChoice: $('sealed-wallet-choice'),
  meAddress: $('sealed-me-address'), linkRow: $('sealed-link-row'), verifyLink: $('sealed-verify-link'), copyLink: $('sealed-copy-link'),
  tabs: Array.from(document.querySelectorAll('.mode-tab')), sealPanel: $('seal-panel'), verifyPanel: $('verify-panel'),
};
const state = { file: null, sender: null, hash: null, expectedHash: '', contractAddress: null, sdkReady: false, deploying: false, busy: false, probing: false, wallet: null, provider: null, signerType: null, connecting: false, lookingForMe: false, walletOptions: [], walletId: null, walletName: null, meWallet: null, meAddress: null, meAccountName: '', meSigning: false };
const CONTRACT_STORAGE_KEY = 'whispmark.sealed.contract';
const WC_PROJECT_KEY = 'whispmark.sealed.wcProjectId';
const WALLET_CHOICE_KEY = 'whispmark.sealed.wallet';

function normalizeContractAddress(value) {
  const trimmed = (value || '').trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return trimmed;
  if (ME_ADDRESS_RE.test(trimmed)) return trimmed.toLowerCase();
  return '';
}

function isCwContract(address) {
  return ME_ADDRESS_RE.test((address || '').trim());
}

function readStoredContractAddress() {
  try { return normalizeContractAddress(localStorage.getItem(CONTRACT_STORAGE_KEY)); }
  catch { return ''; }
}

function persistContractAddress(address) {
  try {
    if (address) localStorage.setItem(CONTRACT_STORAGE_KEY, address);
    else localStorage.removeItem(CONTRACT_STORAGE_KEY);
  } catch { /* storage can be unavailable in private modes */ }
}

function setContractAddress(address, { persist = true } = {}) {
  const normalized = normalizeContractAddress(address);
  state.contractAddress = normalized || null;
  if (ui.contractAddr) ui.contractAddr.value = normalized;
  if (persist) persistContractAddress(normalized);
  refreshVerifyLink();
  refreshButtons();
}

/* ---------- Mode switch: Deploy & seal vs Verify (mirrors app.html) ---------- */
function selectSealedMode(mode) {
  const target = mode === 'verify' ? 'verify' : 'seal';
  for (const tab of ui.tabs) {
    const active = tab.dataset.mode === target;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  if (ui.sealPanel) ui.sealPanel.hidden = target !== 'seal';
  if (ui.verifyPanel) ui.verifyPanel.hidden = target !== 'verify';
}

function sealedModeFromHash() {
  const hash = location.hash.replace(/^#/, '');
  if (hash === 'verify' || hash === 'verify-panel') return 'verify';
  if (hash === 'seal' || hash === 'seal-panel') return 'seal';
  return null;
}

for (const tab of ui.tabs) {
  tab.addEventListener('click', () => {
    const mode = tab.dataset.mode === 'verify' ? 'verify' : 'seal';
    selectSealedMode(mode);
    if (location.hash !== `#${mode}-panel`) history.replaceState(null, '', `#${mode}-panel`);
  });
}
window.addEventListener('hashchange', () => {
  const mode = sealedModeFromHash();
  if (mode) selectSealedMode(mode);
});

/* ---------- Recipient hand-off: ME address + shareable verification link ----------
 * The sender's ME ID is the same key as their 0x address, shown as a bech32
 * me1… address so a recipient can see the sender's ME identity without any
 * lookup service. The verification link carries the contract (and the expected
 * digest) so a recipient can verify without deploying or setting anything up.
 */
function formatMeIdSuffix(meId) {
  if (!meId?.did) return '';
  const bits = [];
  if (meId.status) bits.push(meId.status.replace(/^DID_STATUS_/i, '').toLowerCase());
  if (meId.regionId) bits.push(`region ${meId.regionId}`);
  const extra = bits.length ? ` (${bits.join(', ')})` : '';
  return ` · registered ME ID ${meId.did}${extra}`;
}

function senderLabel(sender, meId = null) {
  const value = String(sender || '');
  let label;
  if (/^me1/i.test(value)) {
    const evm = meAddressToEvm(value);
    label = evm ? `${value} (EVM ${evm})` : value;
  } else {
    const me = evmToMeAddress(value);
    label = me ? `${value} (ME ID ${me})` : value;
  }
  return `${label}${formatMeIdSuffix(meId)}`;
}

function buildVerifyLink() {
  if (!state.contractAddress) return '';
  const params = new URLSearchParams({ contract: state.contractAddress });
  if (state.hash) params.set('hash', state.hash);
  return `${location.origin}${location.pathname}?${params.toString()}`;
}

/* The me1… form is derived offline from the same key, but the network can also
 * resolve a registered ME ID (DID) for the account. We cache lookups per address
 * and render the DID/region when present, otherwise keep the derived identity. */
const meIdCache = new Map();
const meIdPending = new Set();
let meIdLookupSeq = 0;

function renderMeIdRow(parsed, typed, meId) {
  if (!ui.meAddress) return;
  if (!parsed.me && !parsed.evm) {
    ui.meAddress.textContent = typed
      ? 'Enter a valid ME address (me1…) or EVM address (0x…)'
      : 'Connect or enter an address to show its ME ID';
    return;
  }
  const me = parsed.me || evmToMeAddress(parsed.evm);
  const base = signerReady()
    ? `ME ID ${me}`
    : `ME ID ${me} · address recognized · connect a wallet to sign`;
  ui.meAddress.textContent = `${base}${formatMeIdSuffix(meId)}`;
}

function lookupForm(raw, parsed) {
  // me1… is a main account (query by address); 0x… is a bound sub-account.
  return /^me1/i.test(raw) ? parsed.me : (parsed.evm || parsed.me);
}

function refreshMeIdRow() {
  if (!ui.meAddress) return;
  const typed = (ui.account?.value || '').trim();
  const raw = (state.sender || typed).trim();
  const parsed = parseAccountAddress(raw);
  const lookupAddress = lookupForm(raw, parsed);
  const lookupKey = (lookupAddress || '').toLowerCase();
  const cached = lookupKey ? meIdCache.get(lookupKey) : undefined;
  renderMeIdRow(parsed, typed, cached || null);
  if (!lookupKey || cached !== undefined || meIdPending.has(lookupKey)) return;
  meIdPending.add(lookupKey);
  const seq = ++meIdLookupSeq;
  lookupMeId(lookupAddress)
    .then((info) => meIdCache.set(lookupKey, info || null))
    .catch(() => meIdCache.set(lookupKey, null))
    .finally(() => {
      meIdPending.delete(lookupKey);
      if (seq !== meIdLookupSeq) return;
      const nowTyped = (ui.account?.value || '').trim();
      const nowRaw = (state.sender || nowTyped).trim();
      const nowParsed = parseAccountAddress(nowRaw);
      if ((lookupForm(nowRaw, nowParsed) || '').toLowerCase() !== lookupKey) return;
      renderMeIdRow(nowParsed, nowTyped, meIdCache.get(lookupKey) || null);
    });
}

function cachedMeIdFor(address) {
  const value = String(address || '');
  const parsed = parseAccountAddress(value);
  for (const key of [value, parsed.evm, parsed.me]) {
    if (!key) continue;
    const hit = meIdCache.get(key.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

function refreshVerifyLink() {
  const link = buildVerifyLink();
  if (ui.verifyLink) {
    ui.verifyLink.textContent = link;
    ui.verifyLink.href = link || '#';
  }
  if (ui.linkRow) ui.linkRow.hidden = !link;
  refreshMeIdRow();
}

function readContractFromUrl() {
  try {
    const params = new URLSearchParams(location.search);
    const fromQuery = normalizeContractAddress(params.get('contract') || params.get('c') || '');
    if (fromQuery) return fromQuery;
    for (const segment of location.hash.replace(/^#/, '').split('&')) {
      const [key, value] = segment.split('=');
      if (key === 'contract' || key === 'c') {
        const fromHash = normalizeContractAddress(decodeURIComponent(value || ''));
        if (fromHash) return fromHash;
      }
    }
  } catch { /* ignore malformed URLs */ }
  return '';
}

function readExpectedHashFromUrl() {
  try {
    const params = new URLSearchParams(location.search);
    const value = (params.get('hash') || params.get('h') || '').trim();
    return /^0x[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : '';
  } catch { return ''; }
}

function setNetStatus(text, kind = 'pending') {
  if (ui.netStatus) ui.netStatus.textContent = text;
  if (ui.netDot) ui.netDot.className = `status-dot ${kind}`;
}

/* ---------- EVM wallet: connect, then put the wallet on ME testnet (chain 400) ----------
 * Deploy/seal are signed only by a connected EVM wallet; the Meta Earth extension is
 * used for identity/ME ID and signs Cosmos only. The SDK path is used for read-only
 * verification and network status.
 */
let unwatchWallet = null;

function setWalletStatus(text, kind = '') {
  if (ui.walletStatusText) ui.walletStatusText.textContent = text;
  if (ui.walletStatus) ui.walletStatus.className = `wallet-status${kind ? ` ${kind}` : ''}`;
  if (ui.walletDot) ui.walletDot.className = `wallet-status-dot${kind ? ` ${kind}` : ''}`;
}

function walletChainLabel(chainId) {
  return isMeTestnet(chainId) ? 'MEC testnet 400' : `chain ${chainId || 'unknown'}`;
}

/* ---------- Contract calls through the connected wallet (EIP-1193, no SDK key) ----------
 * Selectors are derived from SEALED_ABI (keccak-256 of the signatures):
 *   seal(bytes32)                 0xb07eeda8
 *   verify(bytes32)               0x75e36616
 *   verifySender(bytes32,address) 0xff20b47a
 */
const SEAL_SELECTOR = '0xb07eeda8';
const VERIFY_SELECTOR = '0x75e36616';

function bytes32Arg(hash) {
  return String(hash || '').trim().toLowerCase().replace(/^0x/, '').padStart(64, '0').slice(-64);
}

function buildSealData(hash) {
  return `${SEAL_SELECTOR}${bytes32Arg(hash)}`;
}

function buildVerifyData(hash) {
  return `${VERIFY_SELECTOR}${bytes32Arg(hash)}`;
}

function decodeVerifyResult(result) {
  const hex = String(result || '').replace(/^0x/, '');
  const word = (index) => (hex.slice(index * 64, (index + 1) * 64) || '').padEnd(64, '0');
  const senderWord = word(0);
  const sealedAtWord = word(1);
  const existsWord = word(2);
  return {
    sender: `0x${senderWord.slice(24)}`,
    sealedAt: BigInt(`0x${sealedAtWord || '0'}`),
    exists: BigInt(`0x${existsWord || '0'}`) !== 0n,
  };
}

function receiptFailed(receipt) {
  try { return receipt?.status !== undefined && BigInt(receipt.status) === 0n; }
  catch { return false; }
}

/* Compare two ME addresses in any form (0x… or me1…). Both encodings are the
 * same 20 bytes, so the EVM/bech32 forms of one account must match. */
function sameAccount(a, b) {
  const left = parseAccountAddress(a);
  const right = parseAccountAddress(b);
  const keysOf = (parsed) => [parsed.evm, parsed.me, parsed.input]
    .filter(Boolean)
    .map((value) => String(value).toLowerCase());
  const leftKeys = keysOf(left);
  const rightKeys = keysOf(right);
  if (!leftKeys.length || !rightKeys.length) return false;
  return leftKeys.some((key) => rightKeys.includes(key));
}

/* Read the current seal record with no signature: CosmWasm via the REST proxy,
 * the EVM contract via an eth_call on the connected provider. */
async function readSealRecord(contractAddress, hash) {
  if (!contractAddress || !hash) return null;
  if (isCwContract(contractAddress)) {
    return await verifySealViaLcd(contractAddress, hash);
  }
  if (usingWalletSigner()) {
    const result = await callContract(state.provider, { to: contractAddress, data: buildVerifyData(hash) });
    const { sender, sealedAt, exists } = decodeVerifyResult(result);
    return { sealed: exists, sender, timestamp: Number(sealedAt) };
  }
  return null;
}

function usingWalletSigner() {
  return state.signerType === 'wallet' && Boolean(state.provider) && Boolean(state.sender);
}

function usingMeSigner() {
  return state.meSigning && Boolean(state.meWallet) && Boolean(state.meAddress);
}

// Whether deploy/seal can actually sign. An address typed into the account field is
// read-only. Signing is either an injected EVM wallet (EVM contract) or the Meta Earth
// Wallet extension (CosmWasm contract).
function signerReady() {
  return usingWalletSigner() || usingMeSigner();
}

async function ensureWalletNetwork() {
  if (!state.provider || !state.wallet) throw new Error('Connect a MEC testnet wallet first.');
  if (isMeTestnet(state.wallet.chainId)) return;
  const rpcOverride = readRpcOverride();
  if (rpcOverride === null) throw new Error('That custom RPC is not a valid http(s) URL.');
  const result = await ensureMeTestnet(state.provider, {
    rpcOverride,
    onStep: (step) => setWalletStatus(
      step === 'adding' ? 'Adding MEC testnet (chain 400) to your wallet…' : 'Switching your wallet to MEC testnet…',
      'warn',
    ),
  });
  state.wallet.chainId = result.chainId;
}

function readWcProjectId() {
  try { return (ui.wcProject?.value || localStorage.getItem(WC_PROJECT_KEY) || '').trim(); }
  catch { return (ui.wcProject?.value || '').trim(); }
}

function persistWcProjectId(id) {
  try { localStorage.setItem(WC_PROJECT_KEY, id); } catch { /* ignore */ }
}

function clearWalletSigner() {
  if (state.signerType === 'wallet') {
    state.sender = null;
    if (ui.account) ui.account.value = '';
  }
  state.provider = null;
  state.signerType = null;
}

function resetWalletButton() {
  if (!ui.walletButton) return;
  ui.walletButton.textContent = 'Connect EVM wallet';
  ui.walletButton.classList.remove('connected');
}

function readStoredWalletId() {
  try { return localStorage.getItem(WALLET_CHOICE_KEY) || ''; }
  catch { return ''; }
}

function persistWalletId(id) {
  try { if (id) localStorage.setItem(WALLET_CHOICE_KEY, id); }
  catch { /* ignore */ }
}

function selectedWallet() {
  const id = ui.walletChoice?.value || state.walletId || readStoredWalletId();
  return state.walletOptions.find((option) => option.id === id) || state.walletOptions[0] || null;
}

/**
 * Rebuild the wallet picker from EIP-6963 announcements + legacy injected globals.
 * Puts a Meta Earth/MEC wallet first when one is present, and remembers the
 * user's last choice so the next visit preselects it.
 */
function refreshWalletOptions() {
  state.walletOptions = getWalletOptions();
  const stored = readStoredWalletId();
  if (ui.walletChoice) {
    const current = ui.walletChoice.value;
    ui.walletChoice.innerHTML = '';
    for (const option of state.walletOptions) {
      const item = document.createElement('option');
      item.value = option.id;
      item.textContent = option.name;
      ui.walletChoice.appendChild(item);
    }
    const preferred = state.walletOptions.find((option) => option.id === state.walletId)
      || state.walletOptions.find((option) => option.id === stored)
      || state.walletOptions.find((option) => option.meEarth)
      || state.walletOptions.find((option) => option.id === current)
      || state.walletOptions[0];
    if (preferred) ui.walletChoice.value = preferred.id;
  }
  if (ui.walletPicker) ui.walletPicker.hidden = state.walletOptions.length <= 1;
  if (!state.wallet && !state.meWallet && !state.connecting && !state.lookingForMe) {
    const me = detectMeWallet();
    const cosmos = detectCosmosOnlyWallet();
    const evmCount = state.walletOptions.length;
    if (evmCount === 0) {
      if (me) setWalletStatus('Meta Earth Wallet detected · press Connect to continue', '');
      else if (cosmos) setWalletStatus(`${cosmos.name} found · press Connect to continue`, 'warn');
      else setWalletStatus('No wallet connected', '');
    } else if (evmCount === 1) {
      setWalletStatus(`${state.walletOptions[0].name} detected · not connected`, '');
    } else {
      setWalletStatus(`${evmCount} wallets found · choose one, then connect`, '');
    }
  }
}

// The Meta Earth Wallet content script injects window.meWallet at document_idle,
// which can land after this module's first checks (and after the load event on a
// slow page). Poll briefly so the wallet is detected without needing a reload.
let meWatchTimer = null;
function watchForMeWallet(remaining = 80) {
  if (detectMeWallet()) { refreshWalletOptions(); return; }
  if (meWatchTimer || remaining <= 0) return;
  const tick = (left) => {
    if (detectMeWallet()) { meWatchTimer = null; refreshWalletOptions(); return; }
    if (left <= 0) { meWatchTimer = null; return; }
    meWatchTimer = setTimeout(() => tick(left - 1), 250);
  };
  meWatchTimer = setTimeout(() => tick(remaining), 250);
}

function parseRpcOverride() {
  const raw = (ui.rpcOverride?.value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return raw;
  } catch {
    return null;
  }
}

function isHttpsUrl(value) {
  try { return new URL(value).protocol === 'https:'; }
  catch { return false; }
}

// WalletConnect validates every rpcMap entry and refuses anything that is not HTTPS.
// The published Meta Earth testnet RPC is HTTP-only, so WC can only work when the user
// supplies an HTTPS endpoint via the Custom EVM RPC field.
function isWcRpcError(error) {
  return /HTTPS url ['"]?rpcUrls|rpcUrls.*HTTPS/i.test(error?.message || '');
}

function readRpcOverride() {
  const parsed = parseRpcOverride();
  if (parsed === null) {
    setFeedback('That custom RPC is not a valid http(s) URL. Clear it to use the official Meta Earth testnet RPC.', 'error');
  }
  return parsed;
}

// The wallet's add/switch uses this RPC, and so should the SDK that deploys, seals and
// verifies. Without this, an HTTPS deployment would keep calling the HTTP-only default
// EVM RPC (blocked as mixed content) even after the user pasted a working HTTPS endpoint.
function applyRpcOverride(sdk) {
  if ((ui.network?.value || 'testnet') !== 'testnet') return;
  const parsed = parseRpcOverride();
  if (parsed === null) return;
  const desired = parsed || undefined;
  if (desired === sdk.getConfig().evmRpcUrl) return;
  sdk.setConfig({ evmRpcUrl: desired, evmChainId: desired ? 400 : undefined });
}

function attachWalletWatchers(provider) {
  if (unwatchWallet) { unwatchWallet(); unwatchWallet = null; }
  unwatchWallet = watchWallet(provider, {
    chainChanged: (chainId) => {
      if (!state.wallet) return;
      state.wallet.chainId = chainId;
      const onMine = isMeTestnet(chainId);
      setWalletStatus(`${shortAddress(state.wallet.address)} · ${walletChainLabel(chainId)}${onMine ? ' · ready' : ' · wrong network, connect again'}`, onMine ? 'ok' : 'warn');
    },
    accountsChanged: (address) => {
      if (!address) {
        state.wallet = null;
        clearWalletSigner();
        setWalletStatus('Wallet disconnected', '');
        resetWalletButton();
        refreshButtons();
        return;
      }
      if (!state.wallet) return;
      state.wallet.address = address;
      if (state.signerType === 'wallet') {
        state.sender = address;
        ui.account.value = address;
      }
      setWalletStatus(`${shortAddress(address)} · ${walletChainLabel(state.wallet.chainId)}`, isMeTestnet(state.wallet.chainId) ? 'ok' : 'warn');
      refreshButtons();
    },
    disconnect: () => {
      state.wallet = null;
      clearWalletSigner();
      setWalletStatus('Wallet disconnected', '');
      resetWalletButton();
      refreshButtons();
    },
  });
}

function watchMeAccounts(me) {
  try {
    me.on?.('accountsChanged', (payload) => {
      const list = Array.isArray(payload) ? payload : (payload ? [payload] : []);
      const next = list
        .map((item) => (typeof item === 'string' ? item : item?.address))
        .find((address) => typeof address === 'string' && /^me1/i.test(address));
      if (!next) return;
      const evmAddress = meAddressToEvm(next);
      state.meAddress = next;
      if (state.meSigning) {
        state.sender = next;
        state.signerType = 'me';
        if (ui.account) ui.account.value = next;
      }
      const label = state.meAccountName ? `${state.meAccountName} · ` : '';
      setWalletStatus(`MEC wallet · ${label}${shortAddress(next)}${evmAddress ? ` · EVM ${shortAddress(evmAddress)}` : ''}`, 'ok');
      refreshButtons();
    });
  } catch { /* the extension may not implement events */ }
}

// The Meta Earth Wallet extension exposes a Cosmos connect/getAccount API, not the
// EVM eth_* one. Connect to it directly for the account/ME ID, and derive the 0x
// address from the same key. Deploy/seal still need a connected EVM wallet.
async function connectMeDirect(me = detectMeWallet()) {
  if (state.connecting) return;
  if (!me) { connectEvmWallet(); return; }
  state.connecting = true;
  ui.walletButton.disabled = true;
  clearFeedback();
  setWalletStatus('Connecting to Meta Earth Wallet…', 'warn');
  try {
    const result = await connectMeWallet(me);
    if (unwatchWallet) { unwatchWallet(); unwatchWallet = null; }
    state.meWallet = me;
    state.meAddress = result.address;
    state.meAccountName = result.accountName || '';
    state.wallet = null;
    state.provider = null;
    state.meSigning = true;
    state.signerType = 'me';
    state.sender = result.address;
    if (ui.account) ui.account.value = result.address;
    watchMeAccounts(me);
    const label = result.accountName ? `${result.accountName} · ` : '';
    const evmNote = result.evmAddress ? ` · EVM ${shortAddress(result.evmAddress)}` : '';
    setWalletStatus(`MEC wallet connected · ${label}${shortAddress(result.address)}${evmNote} · ready to sign on MEC`, 'ok');
    ui.walletButton.textContent = 'Reconnect wallet';
    ui.walletButton.classList.add('connected');
    const identity = `Meta Earth Wallet connected: ${result.address}${result.evmAddress ? ` (EVM ${result.evmAddress})` : ''}.`;
    const signing = ' Deploy and seal are signed by the extension as Cosmos/CosmWasm transactions on MEC testnet. The first deploy stores the contract code, then instantiates it — approve both requests. Verifying a shared file needs no signer.';
    setFeedback(`${identity}${signing}`, 'success');
  } catch (error) {
    const message = error instanceof WalletError ? error.message : (error instanceof Error ? error.message : 'Meta Earth Wallet connection failed.');
    setWalletStatus('MEC wallet connection failed', 'err');
    setFeedback(message, 'error');
  } finally {
    state.connecting = false;
    ui.walletButton.disabled = false;
    refreshButtons();
  }
}

// EVM-first: the primary button connects an injected EVM wallet (MetaMask, Rabby,
// Trust, Coinbase…) so deploy is a single eth_sendTransaction. When there is no EVM
// wallet, it connects the Meta Earth Wallet extension for CosmWasm signing. Both are
// always reachable: the secondary button connects the Meta Earth Wallet on demand.
async function connectPrimaryWallet() {
  if (usingWalletSigner()) return connectEvmWallet();
  refreshWalletOptions();
  const injected = detectProvider();
  const hasEvm = state.walletOptions.length > 0 || (injected && typeof injected.request === 'function');
  // EVM wins even when the Meta Earth extension is already connected; the secondary
  // button is the explicit way back to CosmWasm signing.
  if (hasEvm) return connectEvmWallet();
  if (usingMeSigner()) return connectMeDirect(state.meWallet);

  let me = detectMeWallet();
  if (me) return connectMeDirect(me);

  // Nothing is present yet: wallets inject after load, so wait briefly and re-check.
  state.lookingForMe = true;
  setWalletStatus('Looking for a wallet…', 'warn');
  try {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (getWalletOptions().length > 0) return connectEvmWallet();
      me = detectMeWallet();
      if (me) return connectMeDirect(me);
    }
  } finally {
    state.lookingForMe = false;
  }

  const cosmos = detectCosmosOnlyWallet();
  if (cosmos?.provider) return connectMeDirect(cosmos.provider);
  return connectEvmWallet();
}

// Explicit Meta Earth Wallet (CosmWasm) entry point, so an installed EVM wallet does
// not hide the extension path.
async function connectMeFromButton() {
  if (state.connecting) return;
  if (state.meWallet) return connectMeDirect(state.meWallet);
  const me = detectMeWallet() || detectCosmosOnlyWallet()?.provider || null;
  if (!me) {
    setWalletStatus('Meta Earth Wallet not found', 'err');
    setFeedback('Meta Earth Wallet is not installed. Install the extension and refresh, or connect an EVM wallet for a one-transaction deploy.', 'error');
    return;
  }
  return connectMeDirect(me);
}

async function connectEvmWallet() {
  if (state.connecting) return;
  refreshWalletOptions();
  let chosen = selectedWallet();
  let provider = chosen?.provider || detectProvider();
  let providerName = chosen?.name || 'Browser wallet';
  if (!provider) {
    // A wallet installed after this page loaded may not have announced yet.
    requestProviderDiscovery();
    await new Promise((resolve) => setTimeout(resolve, 80));
    refreshWalletOptions();
    chosen = selectedWallet() || getWalletOptions()[0] || null;
    provider = chosen?.provider || detectProvider();
    providerName = chosen?.name || 'Browser wallet';
  }
  if (!provider) {
    if (readWcProjectId()) { connectWalletConnect(); return; }
    const cosmos = detectCosmosOnlyWallet();
    if (cosmos) {
      setWalletStatus(`${cosmos.name} is Cosmos-only · no EVM signing`, 'err');
      setFeedback(`${cosmos.name} exposes a Cosmos API to web pages (no EVM eth_* provider), so it cannot sign MEC testnet EVM transactions. To deploy/seal on chain 400, install or enable an EVM wallet such as MetaMask or Trust, then press Connect. Verifying a shared file needs no signer.`, 'error');
    } else {
      setWalletStatus('No EVM wallet found in this browser', 'err');
      setFeedback('No EVM wallet was found. Install or enable MetaMask, Trust or another EIP-1193 EVM wallet, refresh this page, then press Connect to deploy and seal. The Meta Earth extension alone signs Cosmos transactions only.', 'error');
    }
    ui.wcDetails?.setAttribute('open', '');
    return;
  }
  const rpcOverride = readRpcOverride();
  if (rpcOverride === null) return;

  state.connecting = true;
  state.walletId = chosen?.id || null;
  state.walletName = providerName;
  if (chosen?.id) persistWalletId(chosen.id);
  ui.walletButton.disabled = true;
  clearFeedback();
  setWalletStatus(`Waiting for ${providerName} approval…`, 'warn');
  try {
    const { address, chainId } = await connectInjected(provider);
    if (!isEvmAddress(address)) {
      throw new WalletError(`${providerName} returned ${shortAddress(address) || 'a non-EVM account'}. Switch it to its ETH/EVM account (0x…) and connect again.`, 'failed');
    }
    state.wallet = { address, chainId };
    state.provider = provider;
    state.signerType = 'wallet';
    state.meSigning = false;
    state.sender = address;
    ui.account.value = address;
    attachWalletWatchers(provider);
    setWalletStatus(`${shortAddress(address)} connected · configuring network…`, 'warn');

    const result = await ensureMeTestnet(provider, {
      rpcOverride,
      onStep: (step) => setWalletStatus(
        step === 'adding'
          ? 'Adding MEC testnet (chain 400) to your wallet…'
          : 'Switching your wallet to MEC testnet…',
        'warn',
      ),
    });

    state.wallet.chainId = result.chainId;
    let blockNote = '';
    let rpcOk = true;
    try {
      const { block } = await probeRpc(provider);
      blockNote = ` · block ${block.toLocaleString('en-US')}`;
    } catch {
      rpcOk = false;
      blockNote = ' · RPC did not answer';
    }

    const stillOnChain = isMeTestnet(state.wallet.chainId);
    if (stillOnChain) {
      setWalletStatus(`${shortAddress(address)} · ${walletChainLabel(result.chainId)}${blockNote} · ${providerName}`, rpcOk ? 'ok' : 'warn');
    } else {
      // the wallet moved chains while the RPC probe was in flight
      setWalletStatus(`${shortAddress(state.wallet.address)} · ${walletChainLabel(state.wallet.chainId)} · ${state.walletName || 'wallet'} · wrong network, connect again`, 'warn');
    }
    ui.walletButton.textContent = 'Reconnect wallet';
    ui.walletButton.classList.add('connected');
    const networkLine = result.action === 'already'
      ? 'Your wallet was already on Meta Earth testnet.'
      : `Wallet is now on Meta Earth testnet (network ${result.action === 'switched' ? 'switched' : 'added and switched'}).`;
    setFeedback(
      `${networkLine} No signature and no transaction are made while connecting; deploy, seal and verify will use this connected wallet.${rpcOk ? '' : ' The RPC did not answer a read call, so check the endpoint before relying on it.'}`,
      rpcOk ? 'success' : 'error',
    );
  } catch (error) {
    const message = error instanceof WalletError ? error.message : (error instanceof Error ? error.message : 'Wallet connection failed.');
    const silentCancel = error instanceof WalletError && error.kind === 'rejected' && !state.wallet;
    if (state.wallet) {
      setWalletStatus(`${shortAddress(state.wallet.address)} · ${walletChainLabel(state.wallet.chainId)}${isMeTestnet(state.wallet.chainId) ? '' : ' · wrong network, connect again'}`, isMeTestnet(state.wallet.chainId) ? 'warn' : 'err');
    } else {
      setWalletStatus('Not connected', 'err');
    }
    if (silentCancel) clearFeedback();
    else setFeedback(message, 'error');
  } finally {
    state.connecting = false;
    ui.walletButton.disabled = false;
    refreshButtons();
  }
}

/* ---------- WalletConnect (mobile / QR) ----------
 * Loaded on demand only when the user supplies a Reown/WalletConnect Project ID,
 * so the default page stays dependency-free. Falls back with a clear message when
 * the CDN or the chain is unavailable; injected wallets above are unaffected.
 */
async function loadWalletConnectProvider() {
  const mod = await import('https://esm.sh/@walletconnect/ethereum-provider@2.17.2');
  const Ctor = mod.EthereumProvider || mod.default;
  if (!Ctor) throw new Error('WalletConnect failed to load.');
  return Ctor;
}

async function connectWalletConnect() {
  if (state.connecting) return;
  const projectId = readWcProjectId();
  if (!projectId) {
    ui.wcDetails?.setAttribute('open', '');
    setFeedback('Add your WalletConnect (Reown) Project ID first, then press Connect with WalletConnect.', 'error');
    return;
  }
  persistWcProjectId(projectId);
  const rpcOverride = readRpcOverride();
  if (rpcOverride === null) return;
  const rpc = rpcOverride || 'http://118.175.0.249:8545';
  if (!isHttpsUrl(rpc)) {
    ui.wcDetails?.setAttribute('open', '');
    ui.rpcOverride?.closest('details')?.setAttribute('open', '');
    requestAnimationFrame(() => {
      ui.rpcOverride?.focus();
      ui.rpcOverride?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    setWalletStatus('WalletConnect needs an HTTPS RPC', 'err');
    setFeedback('WalletConnect requires an HTTPS RPC endpoint for MEC testnet (chain 400), but the published RPC (' + rpc + ') is HTTP-only. Paste an HTTPS RPC in "Custom EVM RPC" and try again, or connect the Meta Earth Wallet extension directly (it adds chain 400).', 'error');
    return;
  }

  state.connecting = true;
  ui.walletButton.disabled = true;
  if (ui.wcButton) ui.wcButton.disabled = true;
  clearFeedback();
  setWalletStatus('Opening WalletConnect…', 'warn');
  try {
    const EthereumProvider = await loadWalletConnectProvider();
    const provider = await EthereumProvider.init({
      projectId,
      chains: [400],
      rpcMap: { 400: rpc },
      showQrModal: true,
      metadata: {
        name: 'Whispmark Sealed',
        description: 'Seal PNG digests on MEC testnet',
        url: location.origin.startsWith('http') ? location.origin : 'https://localhost',
        icons: [],
      },
    });
    if (!provider.session) await provider.connect();
    const { address, chainId } = await connectInjected(provider);
    if (!isEvmAddress(address)) {
      throw new WalletError('WalletConnect returned a non-EVM account. Switch the wallet to its ETH/EVM account (0x…) and try again.', 'failed');
    }
    state.wallet = { address, chainId };
    state.provider = provider;
    state.signerType = 'wallet';
    state.meSigning = false;
    state.sender = address;
    state.walletName = 'WalletConnect';
    ui.account.value = address;
    attachWalletWatchers(provider);
    setWalletStatus(`${shortAddress(address)} connected · configuring network…`, 'warn');
    const result = await ensureMeTestnet(provider, {
      rpcOverride,
      onStep: (step) => setWalletStatus(
        step === 'adding' ? 'Adding MEC testnet (chain 400) to your wallet…' : 'Switching your wallet to MEC testnet…',
        'warn',
      ),
    });
    state.wallet.chainId = result.chainId;
    setWalletStatus(`${shortAddress(address)} · ${walletChainLabel(result.chainId)} · WalletConnect`, 'ok');
    ui.walletButton.textContent = 'Reconnect wallet';
    ui.walletButton.classList.add('connected');
    setFeedback('WalletConnect wallet is on MEC testnet. Deploy, seal and verify will use this wallet.', 'success');
  } catch (error) {
    let message = error instanceof WalletError ? error.message : (error instanceof Error ? error.message : 'WalletConnect failed.');
    if (isWcRpcError(error)) {
      message = 'WalletConnect needs an HTTPS RPC endpoint for MEC testnet (chain 400). Paste an HTTPS RPC in "Custom EVM RPC" and try again, or connect the Meta Earth Wallet extension directly.';
    }
    if (state.wallet) {
      setWalletStatus(`${shortAddress(state.wallet.address)} · ${walletChainLabel(state.wallet.chainId)}${isMeTestnet(state.wallet.chainId) ? '' : ' · wrong network, connect again'}`, isMeTestnet(state.wallet.chainId) ? 'warn' : 'err');
    } else {
      setWalletStatus('Not connected', 'err');
    }
    setFeedback(`${message} You can still connect the Meta Earth Wallet extension directly.`, 'error');
  } finally {
    state.connecting = false;
    ui.walletButton.disabled = false;
    if (ui.wcButton) ui.wcButton.disabled = false;
    refreshButtons();
  }
}

function setFeedback(message, kind = 'error') {
  ui.feedback.textContent = message;
  ui.feedback.className = `feedback ${kind}`;
  ui.feedback.hidden = false;
}
function clearFeedback() { ui.feedback.hidden = true; ui.feedback.textContent = ''; ui.feedback.className = 'feedback'; }
function showResult(text, { showCopyLink = false } = {}) {
  ui.result.hidden = false;
  ui.resultText.textContent = text;
  if (ui.resultNext) ui.resultNext.hidden = true;
  if (ui.resultActions) ui.resultActions.hidden = !(showCopyLink && buildVerifyLink());
}

async function sha256Hex(file) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error('Hashing needs a secure page. Open this at http://localhost:8080 (not file:// or a plain-http network address), or serve it over HTTPS.');
  }
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function refreshButtons() {
  const busy = state.busy || state.deploying;
  const hasContract = Boolean(state.contractAddress);
  ui.deployButton.disabled = busy || !state.hash || !signerReady();
  ui.sealButton.disabled = busy || !state.hash || !hasContract || !signerReady();
  ui.verifyButton.disabled = busy || !state.hash || !hasContract;
  refreshVerifyLink();
}

let sdkModule = null;
function loadSdkModule() {
  // one dynamic import for the whole page; the prebuilt bundle is large (~10.6 MB) so
  // it is fetched once, cached by the module graph, and reused by every action below.
  if (!sdkModule) sdkModule = import('./vendor/meta-earth-js-sdk/dist/index.js');
  return sdkModule;
}

async function initSdk() {
  const { sdk } = await loadSdkModule();
  if (!state.sdkReady) { await sdk.initialize(); state.sdkReady = true; }
  applyRpcOverride(sdk);
  return sdk;
}

async function probeNetwork() {
  if (state.probing) return;
  state.probing = true;
  const network = ui.network.value || 'testnet';
  setNetStatus(`MEC ${network} · connecting…`, 'pending');
  try {
    const sdk = await initSdk();
    if (sdk.getCurrentNetwork() !== network) sdk.setNetwork(network);
    const status = await sdk.wallet.getNetworkStatus('hub');
    const info = status?.result?.node_info ?? status?.node_info ?? {};
    const sync = status?.result?.sync_info ?? status?.sync_info ?? {};
    const height = sync.latest_block_height ? Number(sync.latest_block_height).toLocaleString('en-US') : null;
    const chain = info.network ? ` · ${info.network}` : '';
    setNetStatus(height ? `MEC ${network} · live${chain} · block ${height}` : `MEC ${network} · live`, 'online');
  } catch (error) {
    setNetStatus(`MEC ${network} · unreachable, retrying on first action`, 'offline');
  }
  state.probing = false;
}

function warmUpSdk() {
  // start the bundle download and a real network handshake while the page is idle,
  // so the first verify/network call is not the thing that waits on a cold import.
  const start = () => { probeNetwork().catch(() => {}); };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(start, { timeout: 2000 });
  else setTimeout(start, 300);
}

async function deployContract() {
  if (!signerReady()) {
    setFeedback(state.meAddress
      ? 'Reconnect Meta Earth Wallet to sign with it, or connect an EVM wallet to deploy the EVM contract.'
      : 'That address is read-only. Connect Meta Earth Wallet or an EVM wallet to deploy — an address alone cannot sign.', 'error');
    return;
  }
  state.deploying = true; refreshButtons(); clearFeedback();
  try {
    const signerAddress = usingMeSigner() ? state.meAddress : state.sender;
    // Never let any wallet deploy a registry for an image that is already sealed
    // (by another wallet, or by this one). This blocks the "deploy a fresh
    // contract to re-seal someone else's PNG" bypass when the contract is known
    // (e.g. a prefilled verification link or a saved address).
    const knownContract = state.contractAddress
      && (usingMeSigner() ? isCwContract(state.contractAddress) : !isCwContract(state.contractAddress));
    if (knownContract) {
      if (!usingMeSigner()) await ensureWalletNetwork();
      let existing = null;
      try { existing = await readSealRecord(state.contractAddress, state.hash); } catch { /* best-effort read */ }
      if (existing?.sealed) {
        const identity = senderLabel(existing.sender, cachedMeIdFor(existing.sender));
        if (sameAccount(existing.sender, signerAddress)) {
          setFeedback(`This PNG is already sealed by this wallet in ${state.contractAddress}. There is no need to deploy another contract — use Seal/Verify with the existing one.`, 'error');
        } else {
          setFeedback(`This PNG is already sealed by ${identity}. A different wallet cannot deploy a contract to replace that attestation — use Verify on that contract instead.`, 'error');
        }
        state.deploying = false; refreshButtons();
        return;
      }
    }
    if (usingMeSigner()) {
      if ((ui.network?.value || 'testnet') !== 'testnet') {
        throw new Error('Switch the network selector to MEC testnet before deploying the CosmWasm contract.');
      }
      const { contractAddress, codeId, initTx } = await deploySealedContract(state.meWallet, state.meAddress, {
        onStatus: (text) => setFeedback(text, 'success'),
      });
      setContractAddress(contractAddress);
      const txNote = initTx ? ` (tx ${initTx})` : '';
      showResult(`VeilnoteSealed CosmWasm contract deployed at ${contractAddress}${txNote}. Code id ${codeId}. The address is saved for this browser, so you can seal and verify right away.\n\nRecipient verification link: ${buildVerifyLink()}`, { showCopyLink: true });
      setFeedback('Deploy complete. CosmWasm contract address saved for sealing and verification.', 'success');
    } else {
      await ensureWalletNetwork();
      setFeedback('Confirm the deploy transaction in your wallet…', 'success');
      const txHash = await sendTransaction(state.provider, { from: state.sender, data: SEALED_BYTECODE });
      setFeedback(`Deploy sent (${txHash}). Waiting for confirmation…`, 'success');
      const receipt = await waitForReceipt(state.provider, txHash);
      if (receiptFailed(receipt)) throw new Error('The deploy transaction failed on-chain.');
      const address = normalizeContractAddress(receipt.contractAddress);
      if (!address) throw new Error('The deploy receipt did not include a contract address.');
      setContractAddress(address);
      showResult(`VeilnoteSealed deployed at ${address} (tx ${txHash}). This address is saved for this browser, so you can seal and verify right away.\n\nRecipient verification link: ${buildVerifyLink()}`, { showCopyLink: true });
      setFeedback('Deploy complete. Contract address saved for sealing and verification.', 'success');
    }
  } catch (error) {
    if (error?.code === 'TX_RESULT_INVALID' && usingMeSigner()) {
      if (error.step === 'instantiate') {
        const idNote = error.codeId ? ` (code id ${error.codeId})` : '';
        setFeedback(`The contract code was stored${idNote}, but Meta Earth Wallet could not read the instantiate result. If the transaction was approved, open the extension for the new contract address (me1…), paste it into the contract field, then press Verify.`, 'error');
      } else {
        setFeedback('Meta Earth Wallet could not read the store result and no new code was found on-chain. If the transaction was approved, wait a moment and press Deploy again; otherwise check the extension.', 'error');
      }
    } else {
      setFeedback(error instanceof Error ? error.message : 'Deploy failed.');
    }
  }
  state.deploying = false; refreshButtons();
}

async function sealCurrentPng() {
  if (!signerReady()) {
    setFeedback(state.meAddress
      ? 'Reconnect Meta Earth Wallet to sign with it, or connect an EVM wallet to seal the EVM contract.'
      : 'That address is read-only. Connect Meta Earth Wallet or an EVM wallet to seal — an address alone cannot sign.', 'error');
    return;
  }
  if (!state.contractAddress) {
    setFeedback('Deploy VeilnoteSealed first, or paste the deployed contract address in the contract field.', 'error');
    return;
  }
  state.busy = true; refreshButtons(); clearFeedback();
  try {
    const signerAddress = usingMeSigner() ? state.meAddress : state.sender;
    if (usingMeSigner()) {
      if ((ui.network?.value || 'testnet') !== 'testnet') {
        throw new Error('Switch the network selector to MEC testnet before sealing.');
      }
      if (!isCwContract(state.contractAddress)) {
        throw new Error('That is an EVM (0x…) contract address. Deploy the CosmWasm contract with Meta Earth Wallet, or paste its me1… address in the contract field.');
      }
    } else {
      if (isCwContract(state.contractAddress)) {
        throw new Error('That is a CosmWasm (me1…) contract address. Connect Meta Earth Wallet to seal it, or deploy an EVM contract with your EVM wallet.');
      }
      await ensureWalletNetwork();
    }

    // First writer wins. If this digest is already sealed, never send a second
    // attestation: another wallet must not be able to replace the original sender.
    let existing = null;
    try { existing = await readSealRecord(state.contractAddress, state.hash); } catch { /* best-effort read */ }
    if (existing?.sealed) {
      const identity = senderLabel(existing.sender, cachedMeIdFor(existing.sender));
      const when = existing.timestamp ? ` at ${new Date(Number(existing.timestamp) * 1000).toISOString()}` : '';
      if (sameAccount(existing.sender, signerAddress)) {
        refreshVerifyLink();
        showResult(`This PNG is already sealed by this wallet: ${identity}${when} for SHA-256 ${state.hash}. Only the digest and sender address are recorded.\n\nRecipient verification link: ${buildVerifyLink()}`, { showCopyLink: true });
        setFeedback('Already sealed by this wallet. Nothing more to sign — share the PNG plus the verification link.', 'success');
      } else {
        setFeedback(`This PNG is already sealed by ${identity}${when}. A file can be sealed only once, so another wallet cannot replace that attestation. Use Verify to check it.`, 'error');
      }
      state.busy = false; refreshButtons();
      return;
    }

    if (usingMeSigner()) {
      setFeedback('Confirm the seal transaction in Meta Earth Wallet…', 'success');
      let txHash = '';
      try {
        txHash = await sealViaMe(state.meWallet, state.meAddress, state.contractAddress, state.hash);
      } catch (error) {
        if (error?.code === 'TX_RESULT_INVALID') {
          setFeedback('Meta Earth Wallet could not read the tx result, but the seal may have been submitted. Checking the chain…', 'success');
        } else {
          throw error;
        }
      }
      setFeedback(txHash ? `Seal sent (${txHash}). Waiting for confirmation…` : 'Seal submitted. Waiting for confirmation…', 'success');
      const record = await waitForSealViaLcd(state.contractAddress, state.hash);
      if (!record) {
        throw new Error(txHash
          ? 'The seal was sent but is not confirmed yet. Use Verify again in a moment.'
          : 'Meta Earth Wallet could not read the transaction result. The seal may still have been submitted — wait a moment, then press Verify (no need to seal again unless Verify shows no seal).');
      }
      // Raced with another sealer: the recorded attestation belongs to someone else.
      if (!sameAccount(record.sender, state.meAddress)) {
        throw new Error(`This PNG was sealed by ${senderLabel(record.sender, cachedMeIdFor(record.sender))} — not this wallet. Your seal was not recorded; the original sender attestation is kept.`);
      }
      refreshVerifyLink();
      showResult(`Sealed SHA-256 ${state.hash} from ${senderLabel(state.meAddress, cachedMeIdFor(state.meAddress))}${txHash ? ` (tx ${txHash})` : ''}. Only the digest and sender address were recorded.\n\nRecipient verification link: ${buildVerifyLink()}`, { showCopyLink: true });
      setFeedback('PNG sealed on MEC testnet. Share the PNG plus the verification link; use the original PNG, not a resized or recompressed copy.', 'success');
    } else {
      setFeedback('Confirm the seal transaction in your wallet…', 'success');
      const txHash = await sendTransaction(state.provider, {
        from: state.sender,
        to: state.contractAddress,
        data: buildSealData(state.hash),
      });
      setFeedback(`Seal sent (${txHash}). Waiting for confirmation…`, 'success');
      const receipt = await waitForReceipt(state.provider, txHash);
      if (receiptFailed(receipt)) {
        let holder = null;
        try { holder = await readSealRecord(state.contractAddress, state.hash); } catch { /* best-effort read */ }
        if (holder?.sealed && !sameAccount(holder.sender, state.sender)) {
          throw new Error(`This PNG is already sealed by ${senderLabel(holder.sender, cachedMeIdFor(holder.sender))}. A file can be sealed only once, so your transaction was rejected.`);
        }
        throw new Error('The seal transaction reverted. This digest may already be sealed.');
      }
      // Confirm the contract recorded this wallet as the sender.
      let finalRecord = null;
      try { finalRecord = await readSealRecord(state.contractAddress, state.hash); } catch { /* best-effort read */ }
      if (finalRecord?.sealed && !sameAccount(finalRecord.sender, state.sender)) {
        throw new Error(`This PNG was sealed by ${senderLabel(finalRecord.sender, cachedMeIdFor(finalRecord.sender))} — not this wallet. Your transaction did not record a new seal.`);
      }
      refreshVerifyLink();
      showResult(`Sealed SHA-256 ${state.hash} from ${senderLabel(state.sender, cachedMeIdFor(state.sender))} (tx ${txHash}). Only the digest and sender address were recorded.\n\nRecipient verification link: ${buildVerifyLink()}`, { showCopyLink: true });
      setFeedback('PNG sealed on MEC testnet. Share the PNG plus the verification link; use the original PNG, not a resized or recompressed copy.', 'success');
    }
  } catch (error) {
    setFeedback(error instanceof Error ? error.message : 'Seal failed.');
  }
  state.busy = false; refreshButtons();
}

async function verifyCurrentPng() {
  if (!state.contractAddress) {
    setFeedback('Deploy VeilnoteSealed first, or paste the deployed contract address in the contract field.', 'error');
    return;
  }
  state.busy = true; refreshButtons(); clearFeedback();
  try {
    let sender;
    let sealedAt;
    let exists;
    if (isCwContract(state.contractAddress)) {
      const record = await verifySealViaLcd(state.contractAddress, state.hash);
      sender = record.sender;
      sealedAt = record.timestamp;
      exists = record.sealed;
    } else if (usingWalletSigner()) {
      await ensureWalletNetwork();
      const result = await callContract(state.provider, {
        to: state.contractAddress,
        data: buildVerifyData(state.hash),
      });
      ({ sender, sealedAt, exists } = decodeVerifyResult(result));
    } else {
      const sdk = await initSdk();
      [sender, sealedAt, exists] = await sdk.contract.queryEvmContract({
        contractAddress: state.contractAddress,
        abi: SEALED_ABI,
        method: 'verify',
        args: [state.hash],
      });
    }
    if (!exists) {
      showResult(`No seal found for SHA-256 ${state.hash}. This file has not been attested on MEC testnet.\n\nCheck that you opened the original PNG. Resizing, screenshotting or recompressing (JPG/WebP) changes the hash and breaks the seal.`);
    } else {
      let meId = null;
      try { meId = await lookupMeId(sender); } catch { /* best effort identity lookup */ }
      if (meId) {
        const parsedSender = parseAccountAddress(sender);
        for (const key of [sender, parsedSender.evm, parsedSender.me]) {
          if (key) meIdCache.set(key.toLowerCase(), meId);
        }
      }
      const identity = senderLabel(sender, meId);
      showResult(`Seal found: sender ${identity}, sealed at ${new Date(Number(sealedAt) * 1000).toISOString()} for SHA-256 ${state.hash}. The seal proves this PNG matches what the sender sealed.`, { showCopyLink: true });
      if (ui.resultNext) ui.resultNext.hidden = false;
    }
    setFeedback('Verification complete.', 'success');
  } catch (error) {
    setFeedback(error instanceof Error ? error.message : 'Verification failed.');
  }
  state.busy = false; refreshButtons();
}

async function selectFile(file) {
  clearFeedback(); ui.result.hidden = true; state.hash = null; ui.hashOut.textContent = '…';
  try {
    if (!file || file.type !== 'image/png' || !file.name.toLowerCase().endsWith('.png')) {
      throw new Error('Choose a PNG file.');
    }
    state.file = file;
    ui.chip.querySelector('.file-chip-name').textContent = `${file.name} · SHA-256`;
    ui.chip.hidden = false;
    state.hash = `0x${await sha256Hex(file)}`;
    ui.hashOut.textContent = state.hash;
    refreshVerifyLink();
    if (state.expectedHash) {
      const matches = state.hash.toLowerCase() === state.expectedHash;
      setFeedback(
        matches
          ? 'This PNG matches the hash in the shared link.'
          : 'This PNG does not match the hash in the shared link. The file may have been resized, recompressed or altered, and the seal will not match.',
        matches ? 'success' : 'error',
      );
    }
  } catch (error) {
    ui.chip.hidden = true; ui.hashOut.textContent = 'Not calculated';
    setFeedback(error instanceof Error ? error.message : 'Could not read that file.');
  }
  refreshButtons();
}

/* ---------- Hand-off from the embed page: pick up the freshly encoded PNG ----------
 * app.html can stash the encoded PNG in IndexedDB and open this page. We load it
 * here so the sender goes straight from "hidden" to "sealed" without re-picking.
 */
const HANDOFF_DB = 'whispmark-handoff';
const HANDOFF_STORE = 'files';
const HANDOFF_KEY = 'pending-seal';

function openHandoffDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(HANDOFF_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(HANDOFF_STORE)) request.result.createObjectStore(HANDOFF_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Storage is unavailable.'));
  });
}

async function readHandoff() {
  try {
    const db = await openHandoffDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDOFF_STORE, 'readonly');
      const get = tx.objectStore(HANDOFF_STORE).get(HANDOFF_KEY);
      get.onsuccess = () => resolve(get.result || null);
      get.onerror = () => reject(get.error);
      tx.oncomplete = () => db.close();
    });
  } catch { return null; }
}

async function clearHandoff() {
  try {
    const db = await openHandoffDB();
    await new Promise((resolve) => {
      const tx = db.transaction(HANDOFF_STORE, 'readwrite');
      tx.objectStore(HANDOFF_STORE).delete(HANDOFF_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
    });
  } catch { /* ignore */ }
}

async function loadPendingHandoff() {
  const pending = await readHandoff();
  if (!pending || !pending.buffer) return;
  await clearHandoff();
  if (Date.now() - Number(pending.createdAt || 0) > 10 * 60 * 1000) return;
  try {
    const file = new File([pending.buffer], pending.name || 'whispmark-sealed.png', { type: 'image/png' });
    await selectFile(file);
    setFeedback('Loaded the PNG you just embedded. Seal it on MEC testnet, then share the image and verification link.', 'success');
  } catch { /* ignore a stale/invalid handoff */ }
}

ui.account.addEventListener('input', () => {
  const parsed = parseAccountAddress(ui.account.value);
  const typedMe = parsed.me || (parsed.evm ? evmToMeAddress(parsed.evm) : '');
  const matchesWallet = Boolean(state.wallet && parsed.evm && parsed.evm.toLowerCase() === state.wallet.address.toLowerCase());
  const matchesMe = Boolean(state.meAddress && typedMe && typedMe.toLowerCase() === state.meAddress.toLowerCase());
  if (matchesWallet) {
    state.signerType = 'wallet';
    state.meSigning = false;
    state.sender = parsed.evm;
  } else if (matchesMe) {
    state.signerType = 'me';
    state.meSigning = true;
    state.sender = state.meAddress;
  } else {
    state.signerType = (parsed.evm || parsed.me) ? 'address' : null;
    state.meSigning = false;
    state.sender = parsed.evm || parsed.me || null;
  }
  refreshVerifyLink();
  refreshButtons();
});
ui.contractAddr.addEventListener('input', () => {
  const raw = ui.contractAddr.value.trim();
  if (!raw) { state.contractAddress = null; persistContractAddress(''); refreshVerifyLink(); refreshButtons(); return; }
  const normalized = normalizeContractAddress(raw);
  if (normalized) setContractAddress(normalized);
  else refreshButtons();
});
ui.network.addEventListener('change', () => { state.sender = null; state.signerType = null; state.meSigning = false; ui.account.value = ''; refreshButtons(); probeNetwork().catch(() => {}); });
ui.zone.addEventListener('dragover', (event) => { event.preventDefault(); ui.zone.classList.add('dragover'); });
ui.zone.addEventListener('dragleave', (event) => { if (!ui.zone.contains(event.relatedTarget)) ui.zone.classList.remove('dragover'); });
ui.zone.addEventListener('drop', (event) => { event.preventDefault(); ui.zone.classList.remove('dragover'); const file = event.dataTransfer?.files?.[0]; if (file) selectFile(file); });
ui.file.addEventListener('change', (event) => { const file = event.target.files?.[0]; if (file) selectFile(file); });
ui.chip.querySelector('.remove-file').addEventListener('click', () => { ui.file.value = ''; ui.chip.hidden = true; state.file = null; state.hash = null; ui.hashOut.textContent = 'Not calculated'; refreshButtons(); });
ui.walletButton?.addEventListener('click', connectPrimaryWallet);
ui.meWalletButton?.addEventListener('click', connectMeFromButton);
ui.wcButton?.addEventListener('click', connectWalletConnect);
ui.wcProject?.addEventListener('change', () => {
  const id = (ui.wcProject.value || '').trim();
  if (id) persistWcProjectId(id);
});
try {
  const savedProjectId = localStorage.getItem(WC_PROJECT_KEY);
  if (savedProjectId && ui.wcProject) ui.wcProject.value = savedProjectId;
} catch { /* ignore */ }
ui.walletChoice?.addEventListener('change', () => {
  const chosen = selectedWallet();
  state.walletId = chosen?.id || null;
  if (chosen?.id) persistWalletId(chosen.id);
  if (state.wallet) {
    setWalletStatus(`${shortAddress(state.wallet.address)} · ${walletChainLabel(state.wallet.chainId)} · press Connect to switch to ${chosen?.name || 'this wallet'}`, 'warn');
  } else {
    setWalletStatus(chosen ? `${chosen.name} selected · press Connect EVM wallet` : 'No wallet connected', '');
  }
});
window.addEventListener('eip6963:announceProvider', () => refreshWalletOptions());
const refreshWalletsOnReturn = () => {
  if (document.visibilityState === 'hidden') return;
  requestProviderDiscovery();
  refreshWalletOptions();
};
window.addEventListener('focus', refreshWalletsOnReturn);
document.addEventListener('visibilitychange', refreshWalletsOnReturn);
startProviderDiscovery();
refreshWalletOptions();
setTimeout(refreshWalletOptions, 400);
setTimeout(refreshWalletOptions, 1500);
watchForMeWallet();
ui.deployButton.addEventListener('click', deployContract);
ui.sealButton.addEventListener('click', sealCurrentPng);
ui.verifyButton.addEventListener('click', verifyCurrentPng);
ui.copyLink?.addEventListener('click', async () => {
  const link = buildVerifyLink();
  if (!link) { setFeedback('Deploy or paste a contract address first.', 'error'); return; }
  try {
    await navigator.clipboard.writeText(link);
    setFeedback('Verification link copied. Send it with the original PNG.', 'success');
  } catch {
    setFeedback(`Copy this link manually: ${link}`, 'success');
  }
});
const initialContract = readContractFromUrl() || readStoredContractAddress() || normalizeContractAddress(SEALED_CONTRACT_ADDRESS);
if (initialContract) setContractAddress(initialContract, { persist: false });
state.expectedHash = readExpectedHashFromUrl();
const initialMode = sealedModeFromHash() || ((state.expectedHash || readContractFromUrl()) ? 'verify' : 'seal');
selectSealedMode(initialMode);
refreshVerifyLink();
loadPendingHandoff();
refreshButtons();
if (document.readyState === 'complete') warmUpSdk();
else window.addEventListener('load', warmUpSdk, { once: true });
