/**
 * Meta Earth Cosmos/CosmWasm path for whispmark_sealed.
 *
 * The official Meta Earth Wallet extension signs Cosmos transactions, so deploy and
 * seal can run through it with a CosmWasm contract. Reads (verify) go through the
 * chain's REST/LCD endpoint via the same-origin /me-lcd proxy in server.js, which
 * avoids mixed-content blocking when the page is served over HTTPS.
 *
 * This module never touches a private key or seed phrase.
 */
import { requestMeTransaction } from './wallet-evm.js';

const WASM_PATH = './contracts/cosmwasm/artifacts/whispmark_sealed.wasm';
const LCD_BASE = '/me-lcd';
const DEPLOY_LABEL = 'whispmark_sealeded';
const ME_ADDRESS_RE = /^me1[0-9a-z]{20,}$/i;
const KNOWN_CODE_IDS = ['151'];

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64Url(value) {
  return value.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(bytes) {
  try {
    if (!globalThis.crypto?.subtle) return '';
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return '';
  }
}

export async function loadSealedWasm() {
  const url = new URL(WASM_PATH, import.meta.url);
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Could not load the contract bytecode (${res.status}).`);
  const buffer = await res.arrayBuffer();
  if (!buffer.byteLength) throw new Error('The contract bytecode file is empty.');
  const bytes = new Uint8Array(buffer);
  return { base64: bytesToBase64(bytes), sha256: await sha256Hex(bytes) };
}

function asString(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

async function lcdJson(path, { signal, timeoutMs = 15000 } = {}) {
  let controller = null;
  let timer = null;
  if (!signal && typeof AbortController === 'function') {
    controller = new AbortController();
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  try {
    let res;
    try {
      res = await fetch(`${LCD_BASE}${path}`, {
        headers: { accept: 'application/json' },
        signal: signal || controller?.signal,
      });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new Error(`Chain query timed out: ${path}`);
      }
      throw error;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); }
    catch { throw new Error(`Chain query failed (${res.status}).`); }
    if (!res.ok) {
      const error = new Error(data?.message || `Chain query failed (${res.status}).`);
      error.status = res.status;
      throw error;
    }
    return data;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTxNotFound(error) {
  if (error?.status === 404) return true;
  const message = String(error?.message || '');
  return /tx not found/i.test(message) || /code = NotFound/i.test(message);
}

export async function fetchSealedWasmBase64() {
  const { base64 } = await loadSealedWasm();
  return base64;
}

async function txEvents(txHash) {
  const hash = asString(txHash).replace(/^0x/i, '');
  if (!hash) return [];
  // A freshly submitted tx is not indexed instantly; the REST node can return
  // 404 "tx not found: <HASH>" for several seconds. Poll with backoff, then give
  // up quietly so the caller can fall back to searching the chain by sender.
  const attempts = 10;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const data = await lcdJson(`/cosmos/tx/v1beta1/txs/${hash}`);
      const response = data?.tx_response || data?.txResponse || data;
      return Array.isArray(response?.events) ? response.events : [];
    } catch (error) {
      if (!isTxNotFound(error)) throw error;
      if (i === attempts - 1) return [];
      await delay(Math.min(1000 + i * 500, 2500));
    }
  }
  return [];
}

function findAttribute(events, type, key) {
  for (const event of events) {
    if (type && event?.type !== type) continue;
    for (const attr of event?.attributes || []) {
      if (attr?.key === key && asString(attr.value)) return asString(attr.value);
    }
  }
  return '';
}

async function codeIdFromTx(txHash) {
  const events = await txEvents(txHash);
  return findAttribute(events, 'store_code', 'code_id')
    || findAttribute(events, '', 'code_id');
}

async function contractAddressFromTx(txHash) {
  const events = await txEvents(txHash);
  return findAttribute(events, 'instantiate', '_contract_address')
    || findAttribute(events, 'wasm', '_contract_address')
    || findAttribute(events, '', '_contract_address')
    || findAttribute(events, 'instantiate', 'contract_address');
}

async function recentCodeIds(meAddress, limit = 5) {
  const addr = asString(meAddress);
  if (!ME_ADDRESS_RE.test(addr)) return [];
  const count = Math.max(1, Math.min(20, Number(limit) || 5));
  const query = `/cosmos/tx/v1beta1/txs?events=message.sender%3D%27${encodeURIComponent(addr)}%27&events=message.action%3D%27%2Fcosmwasm.wasm.v1.MsgStoreCode%27&order_by=ORDER_BY_DESC&pagination.limit=${count}`;
  try {
    const data = await lcdJson(query, { timeoutMs: 6000 });
    const txs = Array.isArray(data?.tx_responses) ? data.tx_responses : [];
    const ids = [];
    for (const tx of txs) {
      const codeId = findAttribute(Array.isArray(tx?.events) ? tx.events : [], 'store_code', 'code_id')
        || findAttribute(Array.isArray(tx?.events) ? tx.events : [], '', 'code_id');
      if (/^\d+$/.test(codeId) && Number(codeId) > 0 && !ids.includes(codeId)) ids.push(codeId);
    }
    return ids;
  } catch { /* endpoint shape may differ */ }
  return [];
}

async function findRecentCodeId(meAddress) {
  const [codeId = ''] = await recentCodeIds(meAddress, 5);
  return codeId;
}

async function matchingCodeHash(codeId, hash) {
  try {
    const data = await lcdJson(`/cosmwasm/wasm/v1/code/${codeId}`, { timeoutMs: 8000 });
    const onChain = asString(data?.code_info?.data_hash || data?.data_hash)
      .toLowerCase()
      .replace(/^0x/, '');
    return onChain === hash;
  } catch {
    return false;
  }
}

async function findMatchingCodeId(meAddress, sha256) {
  const hash = asString(sha256).toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(hash)) return '';
  for (const codeId of KNOWN_CODE_IDS) {
    if (await matchingCodeHash(codeId, hash)) return codeId;
  }
  for (const codeId of await recentCodeIds(meAddress, 10)) {
    if (KNOWN_CODE_IDS.includes(codeId)) continue;
    if (await matchingCodeHash(codeId, hash)) return codeId;
  }
  return '';
}

async function findContractByCodeId(codeId, meAddress) {
  const id = numericCodeId(codeId);
  if (!id) return '';
  try {
    const data = await lcdJson(`/cosmwasm/wasm/v1/code/${id}/contracts`);
    const contracts = Array.isArray(data?.contracts) ? data.contracts : [];
    // Prefer the most recent; if we can, no sender filter is available here, but deploy is rare.
    for (let i = contracts.length - 1; i >= 0; i -= 1) {
      const addr = asString(contracts[i]);
      if (ME_ADDRESS_RE.test(addr)) return addr;
    }
  } catch { /* ignore */ }
  // Fallback: search instantiate txs from this sender.
  const sender = asString(meAddress);
  if (ME_ADDRESS_RE.test(sender)) {
    try {
      const data = await lcdJson(`/cosmos/tx/v1beta1/txs?events=message.sender%3D%27${encodeURIComponent(sender)}%27&events=message.action%3D%27%2Fcosmwasm.wasm.v1.MsgInstantiateContract%27&order_by=ORDER_BY_DESC&pagination.limit=5`);
      const txs = Array.isArray(data?.tx_responses) ? data.tx_responses : [];
      for (const tx of txs) {
        const addr = findAttribute(Array.isArray(tx?.events) ? tx.events : [], 'instantiate', '_contract_address')
          || findAttribute(Array.isArray(tx?.events) ? tx.events : [], '', '_contract_address');
        if (ME_ADDRESS_RE.test(addr)) return addr;
      }
    } catch { /* ignore */ }
  }
  return '';
}

function extractCodeId(result) {
  const id = asString(result?.codeId);
  return /^\d+$/.test(id) && Number(id) > 0 ? id : '';
}

function numericCodeId(value) {
  const id = Number(asString(value));
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function extractTxHash(result) {
  const hash = asString(result?.txHash);
  return /^[0-9a-fA-F]{64}$/.test(hash) ? hash : '';
}

function extractContractAddress(result) {
  const direct = asString(result?.contractAddress);
  return ME_ADDRESS_RE.test(direct) ? direct : '';
}

/** Store the contract bytecode and instantiate it in two approved transactions. */
export async function deploySealedContract(me, meAddress, { onStatus } = {}) {
  if (!ME_ADDRESS_RE.test(asString(meAddress))) {
    throw new Error('Connect Meta Earth Wallet first so the contract can be deployed from your ME account.');
  }
  const say = (text) => { if (typeof onStatus === 'function') onStatus(text); };

  say('Loading the CosmWasm contract…');
  const { base64: wasmByteCode, sha256: wasmSha256 } = await loadSealedWasm();

  let codeId = '';
  let storeTx = '';
  if (wasmSha256) {
    say('Checking the chain for the stored contract code…');
    codeId = await findMatchingCodeId(meAddress, wasmSha256);
    if (codeId) say(`Reusing matching contract code #${codeId}…`);
  }

  if (!codeId) {
    say('Approve storing the contract in Meta Earth Wallet…');
    let store;
    try {
      store = await requestMeTransaction(me, {
        transactionType: 'ContractDeploy',
        initiatingAddress: meAddress,
        wasmByteCode,
        memo: 'whispmark_sealed: store contract',
      });
    } catch (error) {
      if (error?.code === 'TX_GAS_ESTIMATE_FAILED' && wasmSha256) {
        const recovered = await findMatchingCodeId(meAddress, wasmSha256);
        if (recovered) {
          say(`Reusing matching contract code #${recovered} after gas estimation failed…`);
          codeId = recovered;
        } else {
          error.step = 'store';
          throw error;
        }
      } else if (error?.code === 'TX_RESULT_INVALID') {
        say('The store result was unreadable; checking the chain for the new code…');
        const recovered = await findRecentCodeId(meAddress);
        if (recovered) store = { codeId: recovered };
        else { error.step = 'store'; throw error; }
      } else {
        error.step = 'store';
        throw error;
      }
    }
    if (!codeId) {
      storeTx = extractTxHash(store);
      codeId = extractCodeId(store);
      if (!codeId && storeTx) codeId = await codeIdFromTx(storeTx);
      if (!codeId) codeId = await findRecentCodeId(meAddress);
      if (!codeId) throw new Error('Meta Earth Wallet did not return a code id for the stored contract.');
    }
  }

  say('Approve instantiating the contract…');
  const instantiateCodeId = numericCodeId(codeId);
  if (!instantiateCodeId) throw new Error('Meta Earth Wallet returned an invalid code id for the stored contract.');
  let init;
  try {
    init = await requestMeTransaction(me, {
      transactionType: 'ContractDeploy',
      initiatingAddress: meAddress,
      // The extension builds the popup routeState by keeping only string-valued fields,
      // so codeId must be a string or the popup never receives it and gas estimation fails.
      // (Its validator accepts digit strings; the send dispatcher coerces with Number.)
      codeId: String(instantiateCodeId),
      label: DEPLOY_LABEL,
      initMsg: '{}',
      memo: 'whispmark_sealed: instantiate',
    });
  } catch (error) {
    if (error?.code === 'TX_RESULT_INVALID') {
      say('The instantiate result was unreadable; checking the chain for the new contract…');
      const recovered = await findContractByCodeId(instantiateCodeId, meAddress);
      if (recovered) return { codeId, contractAddress: recovered, storeTx, initTx: '' };
    }
    error.step = 'instantiate';
    error.codeId = instantiateCodeId;
    throw error;
  }
  const initTx = extractTxHash(init);
  let contractAddress = extractContractAddress(init);
  if (!contractAddress && initTx) contractAddress = await contractAddressFromTx(initTx);
  if (!ME_ADDRESS_RE.test(contractAddress)) contractAddress = await findContractByCodeId(instantiateCodeId, meAddress);
  if (!ME_ADDRESS_RE.test(contractAddress)) {
    throw new Error('The contract was deployed but its address could not be read from the chain.');
  }
  return { codeId, contractAddress, storeTx, initTx };
}

/** Seal a SHA-256 digest through the Meta Earth Wallet extension. */
export async function sealViaMe(me, meAddress, contractAddress, hashHex) {
  if (!ME_ADDRESS_RE.test(asString(contractAddress))) {
    throw new Error('Deploy the CosmWasm contract first (or paste its me1… address) to seal with Meta Earth Wallet.');
  }
  const hash = asString(hashHex);
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error('Select a PNG first so its SHA-256 can be sealed.');
  const result = await requestMeTransaction(me, {
    transactionType: 'ContractExecution',
    initiatingAddress: meAddress,
    contractAddress,
    msg: JSON.stringify({ seal: { hash } }),
    memo: 'whispmark_sealed: seal',
  });
  return extractTxHash(result);
}

async function smartQuery(contractAddress, query) {
  const json = JSON.stringify(query);
  const encoded = bytesToBase64(new TextEncoder().encode(json));
  const attempts = [encodeURIComponent(encoded), encodeURIComponent(base64Url(encoded))];
  let lastError = null;
  for (const data of attempts) {
    try {
      return await lcdJson(`/cosmwasm/wasm/v1/contract/${contractAddress}/smart/${data}`);
    } catch (error) {
      lastError = error;
      if (!/base64|illegal|decode/i.test(error?.message || '')) throw error;
    }
  }
  throw lastError || new Error('Chain query failed.');
}

function readSealPayload(response) {
  const data = response?.data ?? response;
  const sender = asString(data?.sender);
  const timestamp = Number(data?.timestamp);
  return {
    sealed: Boolean(data?.sealed),
    sender,
    timestamp: Number.isFinite(timestamp) ? timestamp : 0,
  };
}

/** Read a seal record from the CosmWasm contract (no wallet needed). */
export async function verifySealViaLcd(contractAddress, hashHex) {
  if (!ME_ADDRESS_RE.test(asString(contractAddress))) {
    throw new Error('That is not a CosmWasm (me1…) contract address.');
  }
  const response = await smartQuery(contractAddress, { verify: { hash: asString(hashHex) } });
  return readSealPayload(response);
}

export async function verifySenderViaLcd(contractAddress, hashHex, sender) {
  if (!ME_ADDRESS_RE.test(asString(contractAddress))) return false;
  const response = await smartQuery(contractAddress, {
    verify_sender: { hash: asString(hashHex), sender: asString(sender) },
  });
  const data = response?.data ?? response;
  return Boolean(data);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll the contract until the seal is visible (or time out). */
export async function waitForSealViaLcd(contractAddress, hashHex, { attempts = 40, intervalMs = 1500 } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      const record = await verifySealViaLcd(contractAddress, hashHex);
      if (record.sealed) return record;
    } catch { /* the contract may not be indexed yet */ }
    if (i < attempts - 1) await sleep(intervalMs);
  }
  return null;
}

/**
 * Resolve a sender's ME ID (DID) through the ME Network REST proxy.
 *
 * `me1…` main accounts are looked up by address; `0x…` EVM accounts are looked up
 * as the bound sub-account. Returns null when the account has no registered ME ID
 * or the lookup is unavailable, so callers can always fall back to the derived
 * bech32 `me1…` identity.
 */
export async function lookupMeId(address, { timeoutMs = 4000 } = {}) {
  const value = asString(address);
  if (!value) return null;
  let path;
  if (ME_ADDRESS_RE.test(value)) {
    path = `/metaearth/did/did?address=${encodeURIComponent(value.toLowerCase())}`;
  } else if (/^0x[0-9a-fA-F]{40}$/.test(value)) {
    path = `/metaearth/kyc/QuerySubAccountDidResponse?sub_account=${encodeURIComponent(value)}`;
  } else {
    return null;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const data = await lcdJson(path, controller ? { signal: controller.signal } : undefined);
    const info = data?.info || data?.data?.info;
    if (!info || !asString(info.did)) return null;
    return {
      did: asString(info.did),
      address: asString(info.address),
      status: asString(info.status),
      regionId: asString(info.regionId),
      kycLevel: asString(info.kycLevel),
      subAccount: asString(info.subAccount ?? info.sub_account),
    };
  } catch {
    // "DID not found", a disabled module, an offline testnet, or a timeout all
    // just mean there is no registered ME ID to show; the derived me1… stays.
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export { ME_ADDRESS_RE };
