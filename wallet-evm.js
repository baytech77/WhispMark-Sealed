/**
 * EIP-1193 injected wallet bridge for Whispmark Sealed.
 *
 * Scope: connect to a browser wallet (MetaMask, Rabby, Coinbase Wallet, any
 * injected EIP-1193 provider), then put that wallet on the Meta Earth testnet
 * EVM chain automatically (switch, or add-then-switch when the chain is not
 * known to the wallet yet).
 *
 * This module never signs, never broadcasts and never handles a private key.
 * All it uses is eth_requestAccounts, eth_chainId, wallet_switchEthereumChain
 * and wallet_addEthereumChain, which are connection/config calls only.
 *
 * Chain values come from Meta Earth's official developer docs (chain ID /
 * mechain_400-1). This project uses the Hub testnet EVM HTTPS JSON-RPC endpoint
 * for chain ID 400. See WALLET-EVM.md for the network metadata.
 */

// EVM chain ID 400 decimal, 0x190 hex. Official testnet Cosmos chain id is mechain_400-1.
const SITE_ORIGIN = typeof location !== 'undefined' && /^https?:$/.test(location.protocol)
  ? location.origin
  : 'http://localhost:8080';
export const EVM_RPC_UPSTREAM_URL = 'https://beta-hub-8545.explorer-testnet.me';
export const EVM_RPC_PROXY_URL = `${SITE_ORIGIN}/evm-rpc`;
export const ME_TESTNET_EVM = Object.freeze({
  chainId: '0x190',
  chainName: 'Meta Earth Testnet',
  nativeCurrency: { name: 'Meta Earth', symbol: 'MEC', decimals: 18 },
  rpcUrl: EVM_RPC_PROXY_URL,
  blockExplorerUrls: ['https://www.explorer-testnet.me'],
});

// Wallets reject a duplicate add, and some reject a switch to an unknown chain.
const ERR_USER_REJECTED = 4001;
const ERR_UNRECOGNIZED_CHAIN = 4902;
// Some wallets (notably older MetaMask builds and several mobile wallets) report
// an unknown chain as an internal error instead of 4902.
const INTERNAL_ERRORS = new Set([-32603, -32000]);

export function normalizeChainId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  if (!text) return null;
  try {
    return `0x${BigInt(text).toString(16)}`;
  } catch {
    return null;
  }
}

export function isMeTestnet(chainId) {
  return normalizeChainId(chainId) === ME_TESTNET_EVM.chainId;
}

export function shortAddress(address) {
  if (!address || typeof address !== 'string') return '';
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/* ---------- EVM (0x…) to Meta Earth Cosmos (me1…) address ----------
 * Meta Earth accounts are ethsecp256k1 (Keccak256) accounts, so the EVM
 * address and the Cosmos address are the same 20 bytes in two encodings.
 * This derives the sender's ME identity (me1…) offline, with no lookup API.
 */
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values) {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i += 1) if ((top >> i) & 1) checksum ^= BECH32_GENERATOR[i];
  }
  return checksum;
}

function convertBits(data, from, to, pad) {
  let accumulator = 0;
  let bits = 0;
  const result = [];
  const maxValue = (1 << to) - 1;
  for (const value of data) {
    accumulator = (accumulator << from) | value;
    bits += from;
    while (bits >= to) { bits -= to; result.push((accumulator >> bits) & maxValue); }
  }
  if (pad) {
    if (bits > 0) result.push((accumulator << (to - bits)) & maxValue);
  } else if (bits >= from || ((accumulator << (to - bits)) & maxValue)) {
    throw new Error('Invalid bech32 data.');
  }
  return result;
}

function bech32Encode(hrp, bytes) {
  const words = convertBits(bytes, 8, 5, true);
  const expanded = [];
  for (let i = 0; i < hrp.length; i += 1) expanded.push(hrp.charCodeAt(i) >> 5);
  expanded.push(0);
  for (let i = 0; i < hrp.length; i += 1) expanded.push(hrp.charCodeAt(i) & 31);
  const polymod = bech32Polymod(expanded.concat(words).concat([0, 0, 0, 0, 0, 0])) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i += 1) checksum.push((polymod >> (5 * (5 - i))) & 31);
  return `${hrp}1${words.concat(checksum).map((value) => BECH32_CHARSET[value]).join('')}`;
}

export function evmToMeAddress(address, hrp = 'me') {
  const hex = String(address || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{40}$/.test(hex)) return '';
  const bytes = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  try { return bech32Encode(hrp, bytes); }
  catch { return ''; }
}

function bech32Decode(address) {
  const lower = String(address || '').trim().toLowerCase();
  const pos = lower.lastIndexOf('1');
  if (pos < 1 || pos + 7 > lower.length) throw new Error('Invalid bech32 address.');
  const hrp = lower.slice(0, pos);
  const data = [...lower.slice(pos + 1)].map((char) => BECH32_CHARSET.indexOf(char));
  if (data.some((value) => value < 0)) throw new Error('Invalid bech32 character.');
  const expanded = [];
  for (let i = 0; i < hrp.length; i += 1) expanded.push(hrp.charCodeAt(i) >> 5);
  expanded.push(0);
  for (let i = 0; i < hrp.length; i += 1) expanded.push(hrp.charCodeAt(i) & 31);
  if (bech32Polymod(expanded.concat(data)) !== 1) throw new Error('Invalid bech32 checksum.');
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  return { hrp, bytes };
}

/** Decode a Meta Earth Cosmos address (me1…) back to its 20-byte 0x EVM address. */
export function meAddressToEvm(address) {
  try {
    const { bytes } = bech32Decode(address);
    if (bytes.length !== 20) return '';
    return `0x${bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  } catch {
    return '';
  }
}

/**
 * Parse a user-entered account. Accepts either an EVM 0x address or a Meta Earth
 * me1… address and returns both encodings, so a pasted ME address still resolves
 * to the 0x account the chain uses. Returns empty evm/me when the input is invalid.
 */
export function parseAccountAddress(value) {
  const input = String(value || '').trim();
  if (!input) return { input: '', evm: '', me: '' };
  if (isEvmAddress(input)) {
    return { input, evm: input, me: evmToMeAddress(input) };
  }
  if (/^me1[0-9a-z]{20,}$/i.test(input)) {
    const evm = meAddressToEvm(input);
    return { input, evm, me: evm ? input.toLowerCase() : '' };
  }
  return { input, evm: '', me: '' };
}

/**
 * Pick the injected provider. MetaMask and friends all expose window.ethereum;
 * when several wallets are installed they publish window.ethereum.providers.
 */
export function detectProvider(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win) return null;
  const injected = win.ethereum;
  if (!injected) return null;
  if (Array.isArray(injected.providers) && injected.providers.length) {
    const preferred = injected.providers.find((p) => p && p.isMetaMask) || injected.providers[0];
    return preferred || injected;
  }
  return injected;
}

/* ---------- EIP-6963 multi-wallet discovery ----------
 * Lets the official Meta Earth/MEC wallet coexist with MetaMask, Rabby, Trust,
 * Coinbase and any other injected wallet. Wallets announce themselves; we also
 * probe a few legacy globals in case an older MEC wallet build predates EIP-6963.
 */
const discovered = new Map();
let discoveryStarted = false;
let discoveryRequested = false;

const LEGACY_WALLET_GLOBALS = [
  ['meWallet', 'Meta Earth Wallet'],
  ['metaEarthWallet', 'Meta Earth Wallet'],
  ['mecWallet', 'MEC Wallet'],
  ['metaEarth', 'Meta Earth Wallet'],
  ['mePass', 'ME Pass Wallet'],
];

// The official Meta Earth Wallet extension (v3.5.x) injects window.meWallet with a
// Cosmos-only API (connect/getAccount/requestTransaction/estimateGasFee). It exposes
// no window.ethereum and no EIP-6963 announcement, so it cannot sign EVM eth_* calls.
// We detect it to connect for the account/ME ID and to explain the EVM signing limit.
export function detectCosmosOnlyWallet(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win) return null;
  const probe = (provider, label) => {
    if (!provider) return null;
    if (typeof provider.request === 'function') return null; // real EIP-1193, handled elsewhere
    const cosmos = typeof provider.connect === 'function'
      || typeof provider.getAccount === 'function'
      || typeof provider.requestTransaction === 'function';
    if (!cosmos) return null;
    return { name: provider.walletName || label, provider };
  };
  const injected = probe(win.ethereum, 'Meta Earth Wallet');
  if (injected) return injected;
  for (const [key, label] of LEGACY_WALLET_GLOBALS) {
    const found = probe(win[key], label);
    if (found) return { ...found, key };
  }
  return null;
}

/**
 * The official Meta Earth Wallet extension (window.meWallet) exposes its own
 * connect/getAccount API. Return that object when it is present so the page can
 * talk to it directly instead of routing through MetaMask/Trust/other EVM wallets.
 */
export function detectMeWallet(win = typeof window !== 'undefined' ? window : undefined) {
  const me = win?.meWallet;
  if (!me) return null;
  const usable = typeof me.connect === 'function' || typeof me.getAccount === 'function';
  return usable ? me : null;
}

function extractMeAccounts(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(extractMeAccounts);
  if (typeof value === 'string') return [{ address: value }];
  if (typeof value === 'object') {
    if (typeof value.address === 'string') {
      return [{ address: value.address, accountName: value.accountName || value.name || '', avatar: value.avatar || '', isActive: Boolean(value.isActive) }];
    }
    if (Array.isArray(value.addressList)) return value.addressList.flatMap(extractMeAccounts);
    for (const key of ['data', 'result', 'account', 'accounts']) {
      if (value[key]) {
        const nested = extractMeAccounts(value[key]);
        if (nested.length) return nested;
      }
    }
  }
  return [];
}

/**
 * Connect to the Meta Earth Wallet extension directly and return its ME account.
 * Resolves to { meWallet, address (me1…), evmAddress (0x…), accountName, avatar, accounts }.
 * The extension signs Cosmos transactions only; the EVM address is derived from the
 * same 20-byte account for display-and-signing-by-key purposes.
 */
const ME_WALLET_APP_NAME = 'Whispmark Sealed';

function meWalletAuthParams() {
  return JSON.stringify({ appName: ME_WALLET_APP_NAME });
}

function withTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new WalletError(message, 'failed')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function readMeWalletError(value) {
  if (!value || typeof value !== 'object' || value.status !== 'error') return null;
  return {
    code: typeof value.code === 'string' ? value.code : '',
    message: typeof value.message === 'string' ? value.message : '',
  };
}

function asTrimmedString(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function extractMaybeTxHash(value) {
  const hash = asTrimmedString(value?.txHash || value?.txhash || value?.hash || value?.transactionHash);
  return /^[0-9a-fA-F]{64}$/.test(hash.replace(/^0x/i, '')) ? hash.replace(/^0x/i, '') : '';
}

function extractMaybeCodeId(value) {
  const id = asTrimmedString(value?.codeId || value?.code_id);
  return /^\d+$/.test(id) && Number(id) > 0 ? id : '';
}

function meWalletErrorMessage(failure) {
  switch (failure.code) {
    case 'AUTH_USER_REJECTED':
    case 'AUTH_POPUP_CLOSED':
    case 'cancelled':
      return 'The connection request was rejected or closed in Meta Earth Wallet. Open the extension, unlock it, and approve this site to continue.';
    case 'AUTH_NO_ADDRESS_SELECTED':
      return 'No account was selected in Meta Earth Wallet. Open the extension, add or select an account, then connect again.';
    case 'AUTH_POPUP_OPEN_FAILED':
      return 'Meta Earth Wallet could not open its approval window. Open the extension once, unlock it, then try again.';
    case 'BRIDGE_REQUEST_TIMEOUT':
      return 'Meta Earth Wallet did not respond in time. Unlock the extension, then try again.';
    case 'BRIDGE_TRANSPORT_UNAVAILABLE':
      return 'The Meta Earth Wallet bridge is unavailable on this page. Reload over http(s) and try again.';
    default:
      return failure.message || 'Meta Earth Wallet could not complete the connection.';
  }
}

function meTxErrorMessage(failure) {
  switch (failure.code) {
    case 'TX_USER_REJECTED':
    case 'TX_POPUP_CLOSED':
      return 'The transaction was rejected or the Meta Earth Wallet window was closed. Nothing was sent.';
    case 'TX_UNSUPPORTED_TYPE':
      return 'Meta Earth Wallet does not support that transaction type.';
    case 'TX_INVALID_PARAMS':
      return 'Meta Earth Wallet rejected the transaction request format.';
    case 'TX_SESSION_EXPIRED':
      return 'The Meta Earth Wallet session expired. Connect the wallet again, then retry.';
    case 'TX_SIGNER_NOT_PERMITTED':
      return 'The selected account cannot sign this transaction. Select it in Meta Earth Wallet and connect again.';
    case 'TX_CONTRACT_WASM_INVALID':
      return 'The contract bytecode was rejected by Meta Earth Wallet.';
    case 'TX_CONTRACT_MSG_INVALID':
      return 'The contract message was not valid JSON.';
    case 'TX_CONTRACT_ADDRESS_INVALID':
      return 'The contract address was rejected by Meta Earth Wallet.';
    case 'TX_GAS_ESTIMATE_FAILED':
      return 'Meta Earth Wallet could not estimate gas for this transaction. If this happened while storing the contract, retry Deploy so Whispmark Sealed can reuse the exact contract code already stored on MEC.';
    case 'TX_RESULT_INVALID':
      return 'Meta Earth Wallet could not read the transaction result. If it was approved, check the extension for the tx hash, then use Verify (or paste the contract address) after it confirms.';
    case 'BRIDGE_REQUEST_TIMEOUT':
      return 'Meta Earth Wallet did not respond in time. Unlock the extension, then try again.';
    case 'BRIDGE_TRANSPORT_UNAVAILABLE':
      return 'The Meta Earth Wallet bridge is unavailable on this page. Reload over http(s) and try again.';
    default:
      return failure.message || 'Meta Earth Wallet could not complete the transaction.';
  }
}

/**
 * Send a transaction through the Meta Earth Wallet extension. The content script
 * only forwards requests whose paramsStr is a JSON string, so always stringify.
 * Resolves to the extension's result object ({ txHash } or { codeId }).
 */
export async function requestMeTransaction(me, params, { timeout = 300000 } = {}) {
  if (!me || typeof me.requestTransaction !== 'function') {
    throw new WalletError('The Meta Earth Wallet extension is not available on this page. Install it, refresh, then connect again.', 'no_provider');
  }
  let result = null;
  try {
    result = await withTimeout(
      me.requestTransaction(JSON.stringify(params)),
      timeout,
      'Meta Earth Wallet did not respond to the transaction request. Unlock the extension, then try again.',
    );
  } catch (error) {
    if (error instanceof WalletError) throw error;
    const code = typeof error?.code === 'string' ? error.code : '';
    const message = error instanceof Error ? error.message : 'Meta Earth Wallet rejected the transaction.';
    const failure = code ? { code, message } : (/TX_RESULT_INVALID|payload is invalid/i.test(message) ? { code: 'TX_RESULT_INVALID', message } : null);
    if (failure) {
      const kind = /REJECT|CLOSED|cancelled|USER/i.test(`${failure.code} ${failure.message}`) ? 'rejected' : 'failed';
      const err = new WalletError(meTxErrorMessage(failure), kind);
      err.code = failure.code;
      throw err;
    }
    throw new WalletError(message, 'rejected');
  }
  const failure = readMeWalletError(result);
  if (failure) {
    // Some extension builds fail to parse the tx response but still include the hash/id.
    const salvagedTxHash = extractMaybeTxHash(result);
    const salvagedCodeId = extractMaybeCodeId(result);
    const salvagedContract = asTrimmedString(result?.contractAddress);
    if (failure.code === 'TX_RESULT_INVALID' && (salvagedTxHash || salvagedCodeId || /^me1[0-9a-z]{20,}$/i.test(salvagedContract))) {
      return {
        txHash: salvagedTxHash,
        codeId: salvagedCodeId,
        contractAddress: /^me1[0-9a-z]{20,}$/i.test(salvagedContract) ? salvagedContract : '',
        _warning: failure.message || failure.code,
      };
    }
    const kind = /REJECT|CLOSED|cancelled|USER/i.test(`${failure.code} ${failure.message}`) ? 'rejected' : 'failed';
    const err = new WalletError(meTxErrorMessage(failure), kind);
    err.code = failure.code;
    err.result = result && typeof result === 'object' ? result : null;
    throw err;
  }
  if (typeof result === 'string') {
    try { result = JSON.parse(result); } catch { /* keep the raw string */ }
  }
  if (!result || typeof result !== 'object') {
    // Some extension builds return only the tx hash / code id as a plain string.
    const raw = asTrimmedString(result);
    const txHash = /^[0-9a-fA-F]{64}$/.test(raw.replace(/^0x/i, '')) ? raw.replace(/^0x/i, '') : '';
    const codeId = /^\d+$/.test(raw) && Number(raw) > 0 ? raw : '';
    if (txHash) return { txHash };
    if (codeId) return { codeId };
    throw new WalletError('Meta Earth Wallet returned an unexpected response. If the transaction was approved, check the extension for the result and retry Verify.', 'failed');
  }
  // Normalize known aliases so deploy/seal recovery works across extension builds.
  const txHash = extractMaybeTxHash(result);
  const codeId = extractMaybeCodeId(result);
  if (txHash && !result.txHash) result.txHash = txHash;
  if (codeId && !result.codeId) result.codeId = codeId;
  return result;
}

export async function connectMeWallet(me = detectMeWallet()) {
  if (!me) {
    throw new WalletError('The Meta Earth Wallet extension is not installed. Install it, refresh this page, then connect again.', 'no_provider');
  }
  let connectResult = null;
  try {
    if (typeof me.connect === 'function') {
      // The content script only forwards requests whose paramsStr is a string.
      // An empty params object is valid; appName is shown on the approval screen.
      connectResult = await withTimeout(
        me.connect(meWalletAuthParams()),
        180000,
        'Meta Earth Wallet did not respond. Open the extension, unlock it, and approve this site.',
      );
    }
  } catch (error) {
    if (error instanceof WalletError) throw error;
    throw new WalletError(error instanceof Error ? error.message : 'Meta Earth Wallet rejected the connection.', 'rejected');
  }
  const connectFailure = readMeWalletError(connectResult);
  if (connectFailure) {
    const kind = /REJECT|CLOSED|cancelled/i.test(connectFailure.code || connectFailure.message) ? 'rejected' : 'failed';
    throw new WalletError(meWalletErrorMessage(connectFailure), kind);
  }
  let accounts = extractMeAccounts(connectResult);
  if (!accounts.length && typeof me.getAccount === 'function') {
    let accountResult = null;
    try {
      accountResult = await withTimeout(
        me.getAccount('{}'),
        30000,
        'Meta Earth Wallet did not return the account. Unlock the extension, then try again.',
      );
    } catch (error) {
      if (error instanceof WalletError) throw error;
      throw new WalletError(error instanceof Error ? error.message : 'Could not read the Meta Earth Wallet account.', 'failed');
    }
    const accountFailure = readMeWalletError(accountResult);
    if (accountFailure) throw new WalletError(meWalletErrorMessage(accountFailure), 'failed');
    accounts = extractMeAccounts(accountResult);
  }
  const list = accounts.filter((item) => /^me1[0-9a-z]{20,}$/i.test(item.address || ''));
  if (!list.length) {
    const detail = typeof connectResult === 'string' ? connectResult : (connectResult?.message || connectResult?.error || '');
    throw new WalletError(`Meta Earth Wallet did not return an ME account${detail ? ` (${detail})` : ''}. Unlock it and approve this site, then try again.`, 'failed');
  }
  const active = list.find((item) => item.isActive) || list[0];
  return {
    meWallet: me,
    address: active.address.trim(),
    evmAddress: meAddressToEvm(active.address),
    accountName: active.accountName || '',
    avatar: active.avatar || '',
    accounts: list,
  };
}

function providerLabel(provider, fallback) {
  if (!provider) return fallback || 'Browser wallet';
  if (provider.isMetaEarth || provider.isMEWallet || provider.isMeWallet || provider.isMecWallet || provider.isMECWallet) return 'Meta Earth Wallet';
  const declared = provider.walletName || provider.name;
  if (declared && isMeEarthName(declared)) return declared;
  if (provider.isMetaMask) return 'MetaMask';
  if (provider.isTrust || provider.isTrustWallet) return 'Trust Wallet';
  if (provider.isCoinbaseWallet) return 'Coinbase Wallet';
  if (provider.isRabby) return 'Rabby';
  if (provider.isOkxWallet || provider.isOKExWallet) return 'OKX Wallet';
  return fallback || 'Browser wallet';
}

function isMeEarthName(text) {
  return /meta[\s-]*earth|\bmec\b|\bme\s*(?:wallet|pass)\b|metaearth/i.test(text || '');
}

/** Ask every EIP-6963 wallet to re-announce. Safe to call repeatedly (e.g. after install). */
export function requestProviderDiscovery(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win || typeof win.dispatchEvent !== 'function') return;
  try { win.dispatchEvent(new win.Event('eip6963:requestProvider')); }
  catch { /* older browsers */ }
}

/** Start listening for EIP-6963 announcements (idempotent) and ask wallets to announce. */
export function startProviderDiscovery(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win || typeof win.addEventListener !== 'function') return;
  if (!discoveryStarted) {
    discoveryStarted = true;
    win.addEventListener('eip6963:announceProvider', (event) => {
      const detail = event?.detail;
      if (!detail?.provider || typeof detail.provider.request !== 'function') return;
      const info = detail.info || {};
      const id = info.uuid || info.rdns || info.name || `wallet-${discovered.size}`;
      discovered.set(id, { info, provider: detail.provider });
    });
  }
  if (!discoveryRequested) {
    discoveryRequested = true;
    requestProviderDiscovery(win);
  }
}

export function getDiscoveredProviders() {
  return [...discovered.values()];
}

/**
 * All usable EVM wallets in this browser, Meta Earth/MEC wallets first.
 * Each entry: { id, name, rdns, provider, meEarth }.
 */
export function getWalletOptions(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win) return [];
  startProviderDiscovery(win);
  const seen = new Set();
  const list = [];
  const add = (provider, name, info = {}) => {
    if (!provider || typeof provider.request !== 'function' || seen.has(provider)) return;
    seen.add(provider);
    const label = name || providerLabel(provider);
    const rdns = info.rdns || '';
    list.push({
      id: info.uuid || rdns || label,
      name: label,
      rdns,
      provider,
      meEarth: isMeEarthName(label) || isMeEarthName(rdns),
    });
  };

  for (const entry of discovered.values()) add(entry.provider, entry.info?.name, entry.info);

  const injected = win.ethereum;
  if (injected) {
    if (Array.isArray(injected.providers) && injected.providers.length) {
      injected.providers.forEach((provider) => add(provider, providerLabel(provider)));
    } else {
      add(injected, providerLabel(injected));
    }
  }

  for (const [key, label] of LEGACY_WALLET_GLOBALS) {
    const provider = win[key];
    if (provider) add(provider, label);
  }

  list.sort((a, b) => Number(b.meEarth) - Number(a.meEarth));
  return list;
}

/** True when the account looks like an EVM 0x address (not a Cosmos me1… address). */
export function isEvmAddress(address) {
  return typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address.trim());
}

export function buildAddChainParams(config = ME_TESTNET_EVM, rpcOverride) {
  const rpc = (rpcOverride || '').trim() || config.rpcUrl;
  return {
    chainId: config.chainId,
    chainName: config.chainName,
    nativeCurrency: { ...config.nativeCurrency },
    rpcUrls: [rpc],
    blockExplorerUrls: [...config.blockExplorerUrls],
  };
}

function isRejected(error) {
  return error && (error.code === ERR_USER_REJECTED || /reject|denied|cancel/i.test(error.message || ''));
}

function isUnknownChain(error) {
  if (!error) return false;
  if (error.code === ERR_UNRECOGNIZED_CHAIN) return true;
  if (INTERNAL_ERRORS.has(error.code) && /chain|network|unrecognized|not added/i.test(error.message || '')) return true;
  return /unrecognized chain|try adding the chain|chain .* not (added|found)/i.test(error.message || '');
}

export class WalletError extends Error {
  constructor(message, kind, cause) {
    super(message);
    this.name = 'WalletError';
    this.kind = kind; // 'no_provider' | 'rejected' | 'failed'
    this.cause = cause;
  }
}

async function readChainId(provider) {
  const raw = await provider.request({ method: 'eth_chainId' });
  return normalizeChainId(raw);
}

/** eth_requestAccounts, then return the active address and chain. */
export async function connectInjected(provider) {
  if (!provider || typeof provider.request !== 'function') {
    throw new WalletError('No EVM wallet found in this browser. Install MetaMask, Rabby or another EIP-1193 wallet, or open this page in the wallet browser.', 'no_provider');
  }
  let accounts;
  try {
    accounts = await provider.request({ method: 'eth_requestAccounts' });
  } catch (error) {
    if (isRejected(error)) throw new WalletError('Wallet connection was rejected.', 'rejected', error);
    throw new WalletError(error?.message || 'Wallet connection failed.', 'failed', error);
  }
  const address = Array.isArray(accounts) ? accounts[0] : null;
  if (!address) throw new WalletError('The wallet returned no account.', 'failed');
  let chainId = null;
  try {
    chainId = await readChainId(provider);
  } catch {
    chainId = null;
  }
  return { address, chainId };
}

/**
 * Make the wallet sit on the Meta Earth testnet EVM chain.
 * Returns { chainId, action } where action is
 * 'already' | 'switched' | 'added' | 'added+switched'.
 * Throws WalletError on rejection or failure, with the last chain id attached.
 */
export async function ensureMeTestnet(provider, options = {}) {
  const config = options.config || ME_TESTNET_EVM;
  const rpcOverride = options.rpcOverride;
  const onStep = typeof options.onStep === 'function' ? options.onStep : () => {};

  if (!provider || typeof provider.request !== 'function') {
    throw new WalletError('No EVM wallet available to configure.', 'no_provider');
  }

  const initial = await readChainId(provider);
  if (isMeTestnet(initial)) {
    let rpcRefreshed = false;
    if (options.refreshRpc) {
      onStep('adding');
      await addChain(provider, config, rpcOverride);
      rpcRefreshed = true;
    }
    return { chainId: initial, action: 'already', rpcRefreshed };
  }

  onStep('switching');
  let added = false;
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: config.chainId }] });
  } catch (switchError) {
    if (isRejected(switchError)) {
      throw new WalletError('This wallet is on another chain and the switch to Meta Earth testnet was rejected.', 'rejected', switchError);
    }
    if (!isUnknownChain(switchError)) {
      // A failed switch on an unknown chain still usually means "add it first".
      // Try the add path once, then report the original error if that also fails.
      onStep('adding');
      added = await addChain(provider, config, rpcOverride).catch(() => false);
      if (!added) throw new WalletError(switchError?.message || 'Could not switch to Meta Earth testnet.', 'failed', switchError);
    } else {
      onStep('adding');
      added = await addChain(provider, config, rpcOverride).catch((error) => {
        if (isRejected(error)) {
          throw new WalletError('Meta Earth testnet is not in this wallet and adding it was rejected.', 'rejected', error);
        }
        throw new WalletError(error?.message || 'The wallet refused to add the Meta Earth testnet network.', 'failed', error);
      });
    }
  }

  let after = await readChainId(provider);
  if (!isMeTestnet(after) && added) {
    // Some wallets add the chain but leave the active chain unchanged.
    onStep('switching');
    try {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: config.chainId }] });
    } catch (error) {
      if (isRejected(error)) throw new WalletError('Network was added but the switch to Meta Earth testnet was rejected.', 'rejected', error);
    }
    after = await readChainId(provider);
  }

  if (!isMeTestnet(after)) {
    const err = new WalletError(`Wallet is on chain ${after || 'unknown'} instead of Meta Earth testnet (${config.chainId}).`, 'failed');
    err.chainId = after;
    throw err;
  }
  return { chainId: after, action: added ? (initial && initial !== after ? 'added+switched' : 'added') : 'switched' };
}

async function addChain(provider, config, rpcOverride) {
  await provider.request({
    method: 'wallet_addEthereumChain',
    params: [buildAddChainParams(config, rpcOverride)],
  });
  return true;
}

/** Read-only liveness check on the configured RPC (no signing, no state change). */
export async function probeRpc(provider, { timeoutMs = 10000, rpcUrl = '' } = {}) {
  let walletError = null;
  if (provider && typeof provider.request === 'function') {
    try {
      const hex = await withTimeout(Promise.resolve().then(() => provider.request({ method: 'eth_blockNumber' })), timeoutMs, 'RPC did not respond.');
      const block = Number.parseInt(String(hex), 16);
      if (!Number.isFinite(block)) throw new WalletError('RPC returned an invalid block number.', 'failed');
      return { hex: String(hex), block, source: 'wallet' };
    } catch (error) {
      walletError = error;
    }
  }
  if (rpcUrl) {
    try {
      const response = await withTimeout(fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      }), Math.min(timeoutMs, 8000), 'RPC did not respond.');
      const json = await response.json().catch(() => null);
      const hex = json?.result;
      const block = Number.parseInt(String(hex), 16);
      if (!Number.isFinite(block)) throw new WalletError('RPC returned an invalid block number.', 'failed');
      return { hex: String(hex), block, source: 'rpc' };
    } catch (error) {
      if (!walletError) walletError = error;
    }
  }
  if (walletError) throw walletError;
  throw new WalletError('No EVM wallet available to query.', 'no_provider');
}

export async function ethCallViaRpc(rpcUrl, { to, data }, { timeoutMs = 12000 } = {}) {
  if (!rpcUrl) throw new WalletError('No EVM RPC is configured for read-only calls.', 'no_provider');
  try {
    const response = await withTimeout(fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
    }), timeoutMs, 'EVM RPC did not respond.');
    const json = await response.json().catch(() => null);
    if (!response.ok || json?.error) throw new Error(json?.error?.message || `EVM RPC returned HTTP ${response.status}.`);
    if (typeof json?.result !== 'string') throw new Error('EVM RPC returned an invalid eth_call result.');
    return json.result;
  } catch (error) {
    if (error instanceof WalletError) throw error;
    throw new WalletError(error?.message || 'EVM RPC eth_call failed.', 'failed', error);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Send a transaction through the connected wallet. The wallet shows its own
 * confirmation UI and signs locally; this module never sees a private key.
 */
export async function sendTransaction(provider, transaction) {
  if (!provider || typeof provider.request !== 'function') {
    throw new WalletError('No wallet is connected to send this transaction.', 'no_provider');
  }
  try {
    const hash = await provider.request({ method: 'eth_sendTransaction', params: [transaction] });
    if (!hash || typeof hash !== 'string') {
      throw new WalletError('The wallet did not return a transaction hash.', 'failed');
    }
    return hash;
  } catch (error) {
    if (isRejected(error)) throw new WalletError('The transaction was rejected in the wallet.', 'rejected', error);
    if (error instanceof WalletError) throw error;
    throw new WalletError(error?.message || 'The wallet could not send the transaction.', 'failed', error);
  }
}

/** Poll eth_getTransactionReceipt until the transaction is mined. */
export async function waitForReceipt(provider, hash, { timeoutMs = 240000, intervalMs = 2000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] }).catch(() => null);
    if (receipt) return receipt;
    await sleep(intervalMs);
  }
  throw new WalletError('Timed out waiting for the transaction to confirm. It may still land; check the explorer.', 'failed');
}

/** Read-only eth_call through the connected wallet. */
export async function callContract(provider, { to, data }) {
  if (!provider || typeof provider.request !== 'function') {
    throw new WalletError('No wallet is connected to read the contract.', 'no_provider');
  }
  try {
    return await provider.request({ method: 'eth_call', params: [{ to, data }, 'latest'] });
  } catch (error) {
    throw new WalletError(error?.message || 'The wallet could not read the contract.', 'failed', error);
  }
}

/** Subscribe to chain/account changes. Returns an unsubscribe function. */
export function watchWallet(provider, handlers = {}) {
  if (!provider || typeof provider.on !== 'function') return () => {};
  const onChain = (chainId) => handlers.chainChanged?.(normalizeChainId(chainId));
  const onAccounts = (accounts) => handlers.accountsChanged?.(Array.isArray(accounts) ? accounts[0] || null : null);
  const onDisconnect = () => handlers.disconnect?.();
  provider.on('chainChanged', onChain);
  provider.on('accountsChanged', onAccounts);
  provider.on('disconnect', onDisconnect);
  return () => {
    try {
      provider.removeListener?.('chainChanged', onChain);
      provider.removeListener?.('accountsChanged', onAccounts);
      provider.removeListener?.('disconnect', onDisconnect);
    } catch {
      /* wallet may have gone away */
    }
  };
}
