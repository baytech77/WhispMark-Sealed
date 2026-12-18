/**
 * Local verification for the EIP-1193 wallet bridge (wallet-evm.js + sealed.js wiring).
 *
 * These are MOCK-PROVIDER tests: a fake injected wallet is installed before the page
 * script runs, exactly the way MetaMask exposes window.ethereum. That proves the app's
 * connect + switch + add-network logic and the request payloads it sends. It is NOT a
 * real MetaMask/testnet confirmation. The one real-chain check (live) reads eth_chainId
 * and eth_blockNumber straight from the official Meta Earth testnet EVM RPC through the
 * browser, so the shipped chain ID and RPC URL pair is proven against the live chain.
 *
 * Run: node tests/wallet-evm.test.cjs   (needs `npm start` on :8080 first, or it starts one)
 */
'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { chromium } = require('/usr/local/lib/node_modules/playwright');

const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const OFFICIAL_RPC = 'http://118.175.0.249:8545';
const ME = { chainId: '0x190', chainName: 'Meta Earth Testnet', symbol: 'MEC', decimals: 18, explorer: 'https://www.explorer-testnet.me' };
const ME_ACCOUNT = 'me1zh55th4h2xtxhjzta23wyykzezz2sh65amnjsf';
const ME_EVM_ADDRESS = '0x15e945deb751966bc84beaa2e212c2c884a85f54';
const CW_CONTRACT = `me1sealedcontract${'x'.repeat(24)}`;

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  ok   ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`); }
}

/**
 * Install a fake EIP-1193 wallet.
 * opts.startChain: chain id the fake wallet is on before the app runs
 * opts.unknownChain: wallet_switchEthereumChain throws 4902 (chain not added yet)
 * opts.rejectConnect / opts.rejectAdd / opts.rejectSwitch: simulate user pressing reject
 * opts.liveReads: eth_chainId and eth_blockNumber are proxied to the real RPC
 */
const installMock = (opts) => `
(() => {
  const opts = ${JSON.stringify(opts)};
  const listeners = {};
  const calls = [];
  let chainId = opts.startChain || '0x1';
  const KNOWN = (opts.knownChains || ['0x1']).slice();
  const provider = {
    isMetaMask: true,
    request: async ({ method, params }) => {
      calls.push({ method, params: params === undefined ? null : params });
      if (method === 'eth_requestAccounts') {
        if (opts.rejectConnect) { const e = new Error('MetaMask Tx Signature: User denied account authorization.'); e.code = 4001; throw e; }
        return [opts.address || '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063'];
      }
      if (method === 'eth_chainId') {
        if (opts.liveReads) {
          const r = await fetch('${OFFICIAL_RPC}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
          const j = await r.json();
          return j.result;
        }
        return chainId;
      }
      if (method === 'eth_blockNumber') {
        const r = await fetch('${OFFICIAL_RPC}', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) });
        const j = await r.json();
        if (j.error) throw new Error(j.error.message);
        return j.result;
      }
      if (method === 'wallet_switchEthereumChain') {
        if (opts.rejectSwitch) { const e = new Error('User rejected the request.'); e.code = 4001; throw e; }
        const want = params[0].chainId;
        if (opts.unknownChain && !KNOWN.includes(want)) {
          const e = new Error('Unrecognized chain ID. Try adding the chain using wallet_addEthereumChain first.');
          e.code = 4902;
          throw e;
        }
        chainId = want;
        (listeners.chainChanged || []).forEach((fn) => fn(chainId));
        return null;
      }
      if (method === 'wallet_addEthereumChain') {
        if (opts.rejectAdd) { const e = new Error('User rejected the request.'); e.code = 4001; throw e; }
        window.__addedChain = params[0];
        if (!KNOWN.includes(params[0].chainId)) KNOWN.push(params[0].chainId);
        if (opts.switchesOnAdd !== false) { chainId = params[0].chainId; (listeners.chainChanged || []).forEach((fn) => fn(chainId)); }
        return null;
      }
      if (method === 'eth_sendTransaction' || method === 'personal_sign' || method === 'eth_sign' || method === 'eth_signTypedData_v4') {
        window.__forbidden = (window.__forbidden || []).concat(method);
        throw new Error('not expected in this build');
      }
      throw new Error('unhandled method ' + method);
    },
    on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
    removeListener(event, fn) { listeners[event] = (listeners[event] || []).filter((f) => f !== fn); },
  };
  window.ethereum = provider;
  window.__walletCalls = calls;
  window.__setChain = (id) => { chainId = id; (listeners.chainChanged || []).forEach((fn) => fn(id)); };
  window.__emitAccounts = (a) => (listeners.accountsChanged || []).forEach((fn) => fn(a));
})();
`;

const callsOf = (page) => page.evaluate(() => window.__walletCalls || []);
const statusText = (page) => page.evaluate(() => document.getElementById('sealed-wallet-status-text').textContent);
const statusClass = (page) => page.evaluate(() => document.getElementById('sealed-wallet-status').className);
const feedbackText = (page) => page.evaluate(() => { const f = document.getElementById('sealed-feedback'); return f && !f.hidden ? f.textContent : ''; });

async function newPage(browser, opts) {
  const context = await browser.newContext();
  if (opts) await context.addInitScript(installMock(opts));
  const page = await context.newPage();
  const sdkRequests = [];
  page.on('request', (req) => { if (req.url().includes('meta-earth-js-sdk')) sdkRequests.push(req.url()); });
  await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
  await page.waitForTimeout(1500); // let the page's own startup (incl. SDK fetch) settle first
  page.__sdkRequests = sdkRequests;
  return page;
}

async function run() {
  let server = null;
  try {
    const probe = await fetch(`${BASE}/sealed.html`).catch(() => null);
    if (!probe || !probe.ok) throw new Error('no server');
  } catch {
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: '8080' } });
    await new Promise((r) => setTimeout(r, 1200));
  }

  const browser = await chromium.launch();
  try {
    console.log('\n1. no wallet installed');
    {
      const page = await newPage(browser, null);
      check('status starts as not connected', (await statusText(page)).includes('No wallet connected'), await statusText(page));
      await page.click('#sealed-wallet-button');
      await page.waitForFunction(
        () => /No EVM wallet found/.test(document.getElementById('sealed-wallet-status-text').textContent),
        null,
        { timeout: 6000 },
      ).catch(() => {});
      check('click reports missing wallet', (await statusText(page)).includes('No EVM wallet found'), await statusText(page));
      check('feedback explains how to fix it', /Install or enable|EIP-1193 EVM wallet/i.test(await feedbackText(page)), await feedbackText(page));
      await page.context().close();
    }

    console.log('\n2. wallet on another chain, chain not yet added (4902 path)');
    {
      const page = await newPage(browser, { startChain: '0x1', unknownChain: true, switchesOnAdd: true });
      await page.evaluate(() => { window.__sdkBaseline = 0; });
      const sdkBefore = page.__sdkRequests.length;
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(4000);
      const calls = await callsOf(page);
      const methods = calls.map((c) => c.method);
      const added = await page.evaluate(() => window.__addedChain);
      check('requested accounts first', methods[0] === 'eth_requestAccounts', methods.join(','));
      check('tried switch before add', methods.indexOf('wallet_switchEthereumChain') > -1 && methods.indexOf('wallet_addEthereumChain') > methods.indexOf('wallet_switchEthereumChain'), methods.join(','));
      check('added chain 0x190', added && added.chainId === '0x190', JSON.stringify(added));
      check('shipped RPC is the official testnet EVM RPC', added && added.rpcUrls[0] === OFFICIAL_RPC, added && added.rpcUrls[0]);
      check('network name', added && added.chainName === ME.chainName, added && added.chainName);
      check('currency MEC/18', added && added.nativeCurrency.symbol === ME.symbol && added.nativeCurrency.decimals === 18, JSON.stringify(added && added.nativeCurrency));
      check('explorer set', added && added.blockExplorerUrls[0] === ME.explorer, JSON.stringify(added && added.blockExplorerUrls));
      check('status shows address on MEC testnet 400', /0x8f3C…A063 · MEC testnet 400/.test(await statusText(page)), await statusText(page));
      check('status pill marked ok', (await statusClass(page)).includes('ok'), await statusClass(page));
      check('feedback says no signature/transaction', /No signature and no transaction/i.test(await feedbackText(page)), await feedbackText(page));
      check('never called send/sign methods', !(await page.evaluate(() => !!window.__forbidden)));
      check('wallet connect added no new SDK bundle request', page.__sdkRequests.length === sdkBefore, `${sdkBefore} -> ${page.__sdkRequests.length}`);
      await page.context().close();
    }

    console.log('\n3. wallet already on chain 400');
    {
      const page = await newPage(browser, { startChain: '0x190', unknownChain: true });
      await page.click('#sealed-wallet-button');
      await page.waitForFunction(() => /block\s[\d,]/.test(document.getElementById('sealed-wallet-status-text').textContent), null, { timeout: 15000 }).catch(() => {});
      const methods = (await callsOf(page)).map((c) => c.method);
      check('no switch call needed', !methods.includes('wallet_switchEthereumChain'), methods.join(','));
      check('no add call needed', !methods.includes('wallet_addEthereumChain'), methods.join(','));
      check('reports already on the network', /already on Meta Earth testnet/i.test(await feedbackText(page)), await feedbackText(page));
      check('status ok', (await statusClass(page)).includes('ok'), await statusClass(page));
      await page.context().close();
    }

    console.log('\n4. user rejects the connection');
    {
      const page = await newPage(browser, { startChain: '0x1', rejectConnect: true });
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(500);
      check('status shows not connected', (await statusText(page)).includes('Not connected'), await statusText(page));
      check('no add/switch attempted after a rejected connect', !(await callsOf(page)).some((c) => c.method.startsWith('wallet_')), JSON.stringify((await callsOf(page)).map((c) => c.method)));
      check('button re-enabled', !(await page.isDisabled('#sealed-wallet-button')));
      await page.context().close();
    }

    console.log('\n5. switch rejected by the user while on another chain');
    {
      const page = await newPage(browser, { startChain: '0x1', unknownChain: false, rejectSwitch: true, rejectAdd: true });
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(3000);
      const fb = await feedbackText(page);
      check('surfaces a switch/add rejection', /rejected|refused/i.test(fb), fb);
      check('status warn or err, never ok', !(await statusClass(page)).includes('ok'), await statusClass(page));
      await page.context().close();
    }

    console.log('\n6. add succeeds but wallet stays on the old chain (must re-switch)');
    {
      const page = await newPage(browser, { startChain: '0x1', unknownChain: true, switchesOnAdd: false });
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(4000);
      const methods = (await callsOf(page)).map((c) => c.method);
      check('switched again after add', methods.filter((m) => m === 'wallet_switchEthereumChain').length === 2, methods.join(','));
      check('ends on MEC testnet', /MEC testnet 400/.test(await statusText(page)), await statusText(page));
      await page.context().close();
    }

    console.log('\n7. user switches chain inside the wallet afterwards');
    {
      const page = await newPage(browser, { startChain: '0x190', unknownChain: true });
      await page.click('#sealed-wallet-button');
      await page.waitForFunction(() => /block\s[\d,]/.test(document.getElementById('sealed-wallet-status-text').textContent), null, { timeout: 15000 }).catch(() => {});
      await page.evaluate(() => window.__setChain('0x1'));
      await page.waitForTimeout(200);
      check('pill flips to wrong-network warning', (await statusClass(page)).includes('warn') && /wrong network/.test(await statusText(page)), await statusText(page));
      await page.evaluate(() => window.__emitAccounts([]));
      await page.waitForTimeout(200);
      check('empty accounts marks wallet disconnected', (await statusText(page)).includes('Wallet disconnected'), await statusText(page));
      check('button label resets', (await page.textContent('#sealed-wallet-button')).includes('Connect EVM wallet'));
      await page.context().close();
    }

    console.log('\n8. live chain check through the browser (real RPC, mock wallet wrapper)');
    {
      const page = await newPage(browser, { startChain: '0x190', unknownChain: true, liveReads: true });
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(9000);
      const text = await statusText(page);
      const m = text.match(/block\s([\d,]+)/);
      const liveChain = await page.evaluate(async (rpc) => {
        const r = await fetch(rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
        return (await r.json()).result;
      }, OFFICIAL_RPC);
      check('live RPC answered eth_chainId as 0x190 from the browser', liveChain === '0x190', String(liveChain));
      check('live block height read and shown', !!m, text);
      check('final status ok on live chain', (await statusClass(page)).includes('ok'), await statusClass(page));
      if (m) console.log(`     (live testnet EVM block height: ${m[1]})`);
      await page.context().close();
    }

    console.log('\n9. Meta Earth Wallet extension connects directly (window.meWallet)');
    {
      const context = await browser.newContext();
      await context.addInitScript(`(() => {
        const listeners = {};
        window.meWallet = {
          walletName: 'Meta Earth Wallet',
          connect: async (...args) => {
            window.__meConnectArgs = args;
            return { status: 'success', addressList: [{ address: '${ME_ACCOUNT}', accountName: 'Alice', isActive: true, avatar: 1, accountIndex: 0, type: 'mnemonic' }] };
          },
          getAccount: async (...args) => {
            window.__meAccountArgs = args;
            return { address: '${ME_ACCOUNT}', accountName: 'Alice' };
          },
          disconnect: async () => true,
          estimateGasFee: async () => ({ gas: '200000' }),
          getStakingDetail: async () => ({}),
          requestTransaction: async () => ({ hash: 'ABC' }),
          on: (event, fn) => { (listeners[event] = listeners[event] || []).push(fn); },
          off: () => {},
        };
      })();`);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      check('detects the MEC extension before connecting', /Meta Earth Wallet detected/.test(await statusText(page)), await statusText(page));
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(500);
      check('connects to the MEC wallet directly', /MEC wallet connected/.test(await statusText(page)), await statusText(page));
      const connectArgs = await page.evaluate(() => window.__meConnectArgs);
      check('connect sends a JSON string params (bridge requirement)', typeof connectArgs?.[0] === 'string' && JSON.parse(connectArgs[0]).appName === 'whispmark_sealed', JSON.stringify(connectArgs));
      check('shows the connected me1 account', await page.inputValue('#sealed-account') === ME_ACCOUNT, await page.inputValue('#sealed-account'));
      check('feedback explains MEC CosmWasm signing', /Cosmos\/CosmWasm transactions/.test(await feedbackText(page)), await feedbackText(page));
      check('deploy waits for a PNG before enabling', await page.isDisabled('#sealed-deploy-button'));
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      check('deploy is enabled for the MEC signer', !(await page.isDisabled('#sealed-deploy-button')));
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }

    console.log('\n10. pasted ME address is accepted and read-only (no "Wallet not found")');
    {
      const page = await newPage(browser, null);
      await page.fill('#sealed-account', ME_ACCOUNT);
      await page.waitForTimeout(150);
      const meRow = await page.textContent('#sealed-me-address');
      check('shows the ME ID for a pasted me1 address', meRow.includes(ME_ACCOUNT), meRow);
      check('marks a pasted address as read-only', /read-only|address recognized/.test(meRow), meRow);
      check('deploy is disabled without a signer', await page.isDisabled('#sealed-deploy-button'));
      const parsed = await page.evaluate(async (me) => {
        const mod = await import('./wallet-evm.js');
        return {
          me1: mod.parseAccountAddress(me),
          evm: mod.parseAccountAddress('0x15E945DeB751966bC84bEAa2E212c2c884A85F54'),
          bad: mod.parseAccountAddress('not-an-address'),
        };
      }, ME_ACCOUNT);
      check('parse accepts me1 → 0x', parsed.me1.evm.toLowerCase() === ME_EVM_ADDRESS && parsed.me1.me === ME_ACCOUNT, JSON.stringify(parsed.me1));
      check('parse accepts 0x → me1', parsed.evm.me === ME_ACCOUNT, JSON.stringify(parsed.evm));
      check('parse rejects garbage', parsed.bad.evm === '' && parsed.bad.me === '', JSON.stringify(parsed.bad));
      await page.evaluate(() => document.getElementById('sealed-deploy-button').removeAttribute('disabled'));
      await page.click('#sealed-deploy-button');
      await page.waitForTimeout(150);
      const fb = await feedbackText(page);
      check('never surfaces the SDK "Wallet not found" error', !/Wallet not found/i.test(fb), fb);
      check('explains the address is read-only', /read-only/i.test(fb), fb);
      await page.context().close();
    }

    console.log('\n11. Meta Earth Wallet injected after load is detected without reload');
    {
      const context = await browser.newContext();
      await context.addInitScript(`(() => {
        setTimeout(() => {
          window.meWallet = {
            walletName: 'Meta Earth Wallet',
            connect: async () => ({ address: '${ME_ACCOUNT}', accountName: 'Alice' }),
            getAccount: async () => ({ address: '${ME_ACCOUNT}' }),
            on: () => {}, off: () => {},
          };
        }, 1800);
      })();`);
      const page = await context.newPage();
      await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
      await page.waitForFunction(
        () => /Meta Earth Wallet detected/.test(document.getElementById('sealed-wallet-status-text').textContent),
        null,
        { timeout: 12000 },
      ).catch(() => {});
      check('late-injected MEC wallet is detected', /Meta Earth Wallet detected/.test(await statusText(page)), await statusText(page));
      await context.close();
    }

    console.log('\n12. MEC bridge calls always send JSON string params');
    {
      const page = await newPage(browser, null);
      const out = await page.evaluate(async (me) => {
        const mod = await import('./wallet-evm.js');
        const fake = {
          connectArg: null,
          accountArg: null,
          connect: async (params) => { fake.connectArg = params; return null; },
          getAccount: async (params) => { fake.accountArg = params; return { address: me, accountName: 'Alice' }; },
        };
        const result = await mod.connectMeWallet(fake);
        return { connectArg: fake.connectArg, accountArg: fake.accountArg, address: result.address };
      }, ME_ACCOUNT);
      check('connect params are a JSON string', typeof out.connectArg === 'string' && JSON.parse(out.connectArg).appName === 'whispmark_sealed', out.connectArg);
      check('getAccount params are a JSON string', out.accountArg === '{}', out.accountArg);
      check('getAccount fallback returns the ME account', out.address === ME_ACCOUNT, out.address);

      const rejected = await page.evaluate(async () => {
        const mod = await import('./wallet-evm.js');
        const fake = {
          connect: async () => ({ status: 'error', code: 'AUTH_USER_REJECTED', message: 'User rejected the authorization request.' }),
        };
        try {
          await mod.connectMeWallet(fake);
          return { threw: false };
        } catch (error) {
          return { threw: true, message: error.message, kind: error.kind };
        }
      });
      check('rejection is surfaced instead of hanging', rejected.threw && /rejected or closed/i.test(rejected.message), JSON.stringify(rejected));
      check('rejection is tagged as rejected', rejected.kind === 'rejected', rejected.kind);
      await page.context().close();
    }

    console.log('\n13. MEC CosmWasm deploy → seal → verify (mocked extension + LCD)');
    {
      const context = await browser.newContext();
      await context.addInitScript(`(() => {
        const calls = [];
        window.__meTxCalls = calls;
        window.meWallet = {
          walletName: 'Meta Earth Wallet',
          connect: async () => ({ status: 'success', addressList: [{ address: '${ME_ACCOUNT}', accountName: 'Alice', isActive: true }] }),
          getAccount: async () => ({ address: '${ME_ACCOUNT}', accountName: 'Alice' }),
          disconnect: async () => true,
          requestTransaction: async (paramsStr) => {
            calls.push({ raw: paramsStr, params: JSON.parse(paramsStr) });
            const params = JSON.parse(paramsStr);
            if (params.transactionType === 'ContractDeploy' && params.wasmByteCode) {
              return { status: 'success', codeId: '7', txHash: '${'a'.repeat(64)}' };
            }
            if (params.transactionType === 'ContractDeploy') {
              // The extension keeps only string-valued fields in the popup routeState;
              // a numeric codeId is dropped before estimation. codeId must be a digit string.
              if (typeof params.codeId !== 'string') {
                return { status: 'error', code: 'TX_RESULT_INVALID', message: 'Transaction result payload is invalid.' };
              }
              return { status: 'success', txHash: '${'b'.repeat(64)}', contractAddress: '${CW_CONTRACT}' };
            }
            if (params.transactionType === 'ContractExecution') {
              try { if (window.__markSealed) await window.__markSealed(); } catch (e) { /* ignore */ }
              return { status: 'success', txHash: '${'c'.repeat(64)}' };
            }
            return { status: 'success' };
          },
          on: () => {}, off: () => {},
        };
      })();`);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      let cwSealed = false;
      await page.exposeFunction('__markSealed', () => { cwSealed = true; });
      await page.route('**/me-lcd/**', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: cwSealed
          ? { sealed: true, sender: ME_ACCOUNT, timestamp: 1700000000 }
          : { sealed: false, sender: null, timestamp: null } }),
      }));
      await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(300);
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      const hash = await page.textContent('#sealed-hash');

      await page.click('#sealed-deploy-button');
      await page.waitForFunction(() => /Deploy complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 15000 }).catch(() => {});
      check('deploy reports completion', /Deploy complete/.test(await feedbackText(page)), await feedbackText(page));
      check('deploy saves the me1 contract address', (await page.inputValue('#sealed-contract-address')) === CW_CONTRACT, await page.inputValue('#sealed-contract-address'));

      const txCalls = await page.evaluate(() => window.__meTxCalls || []);
      const stores = txCalls.filter((c) => c.params.transactionType === 'ContractDeploy' && c.params.wasmByteCode);
      const inits = txCalls.filter((c) => c.params.transactionType === 'ContractDeploy' && c.params.codeId);
      check('deploy sends store_code then instantiate', stores.length === 1 && inits.length === 1, `${stores.length}/${inits.length}`);
      check('store_code carries wasmByteCode and no codeId', Boolean(stores[0]?.params.wasmByteCode) && !('codeId' in (stores[0]?.params || {})), JSON.stringify(Object.keys(stores[0]?.params || {})));
      check('instantiate carries a string codeId, label and initMsg', inits[0]?.params.codeId === '7' && inits[0]?.params.label === 'whispmark_sealeded' && inits[0]?.params.initMsg === '{}', JSON.stringify(inits[0]?.params));
      check('requestTransaction params are JSON strings', txCalls.every((c) => typeof c.raw === 'string'), 'non-string params');

      await page.click('#sealed-seal-button');
      await page.waitForFunction(() => /sealed on MEC testnet/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 15000 }).catch(() => {});
      check('seal reports success', /sealed on MEC testnet/.test(await feedbackText(page)), await feedbackText(page));
      check('seal result shows the copy verification link button', await page.isVisible('#sealed-result-actions') && await page.isVisible('#sealed-copy-link'));
      const afterSeal = await page.evaluate(() => window.__meTxCalls || []);
      const execs = afterSeal.filter((c) => c.params.transactionType === 'ContractExecution');
      let msg = null;
      try { msg = JSON.parse(execs[0]?.params.msg || 'null'); } catch { /* ignore */ }
      check('seal sends ContractExecution with the digest', execs.length === 1 && execs[0]?.params.contractAddress === CW_CONTRACT && msg?.seal?.hash === hash, JSON.stringify(execs[0]?.params));

      await page.click('#verify-tab');
      await page.click('#sealed-verify-button');
      await page.waitForFunction(() => /Verification complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 10000 }).catch(() => {});
      check('verify completes', /Verification complete/.test(await feedbackText(page)), await feedbackText(page));
      const resultText = await page.textContent('#sealed-result-text').catch(() => '');
      check('verify shows the seal and sender', /Seal found/.test(resultText) && resultText.includes(ME_ACCOUNT), resultText);
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }

    console.log('\n14. deploy recovers when the extension cannot read the instantiate result');
    {
      const context = await browser.newContext();
      await context.addInitScript(`(() => {
        const calls = [];
        window.__meTxCalls = calls;
        window.meWallet = {
          walletName: 'Meta Earth Wallet',
          connect: async () => ({ status: 'success', addressList: [{ address: '${ME_ACCOUNT}', accountName: 'Alice', isActive: true }] }),
          getAccount: async () => ({ address: '${ME_ACCOUNT}', accountName: 'Alice' }),
          disconnect: async () => true,
          requestTransaction: async (paramsStr) => {
            const params = JSON.parse(paramsStr);
            calls.push({ raw: paramsStr, params });
            if (params.transactionType === 'ContractDeploy' && params.wasmByteCode) {
              return { status: 'success', codeId: '7', txHash: '${'a'.repeat(64)}' };
            }
            if (params.transactionType === 'ContractDeploy' && typeof params.codeId === 'string') {
              // Simulate the extension failing to read its own tx result even though it landed.
              return { status: 'error', code: 'TX_RESULT_INVALID', message: 'Transaction result payload is invalid.' };
            }
            return { status: 'success', txHash: '${'b'.repeat(64)}' };
          },
          on: () => {}, off: () => {},
        };
      })();`);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      await page.route('**/me-lcd/**', (route) => {
        const url = route.request().url();
        if (url.includes('/cosmwasm/wasm/v1/code/7/contracts')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ contracts: [CW_CONTRACT] }) });
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ data: { sealed: true, sender: ME_ACCOUNT, timestamp: 1700000000 } }),
        });
      });
      await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(300);
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      await page.click('#sealed-deploy-button');
      await page.waitForFunction(() => /Deploy complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 15000 }).catch(() => {});
      check('deploy recovers the contract address from the chain', /Deploy complete/.test(await feedbackText(page)), await feedbackText(page));
      check('recovered me1 contract address is saved', (await page.inputValue('#sealed-contract-address')) === CW_CONTRACT, await page.inputValue('#sealed-contract-address'));
      check('instantiate used a string codeId before failing', (await page.evaluate(() => window.__meTxCalls || [])).some((c) => c.params.codeId === '7'), 'string codeId not sent');
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }

    console.log('\n15. EVM wallet: one-transaction deploy → seal → verify (mocked EIP-1193)');
    {
      const context = await browser.newContext();
      await context.addInitScript(`(() => {
        const listeners = {};
        const calls = [];
        const account = '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063';
        const contract = '0x' + 'ab'.repeat(20);
        const deployHash = '0x' + 'd'.repeat(64);
        const sealHash = '0x' + 'e'.repeat(64);
        const pad = (hex) => hex.padStart(64, '0');
        let sealedBy = null;
        let chainId = '0x190';
        const provider = {
          isMetaMask: true,
          request: async ({ method, params }) => {
            calls.push({ method, params: params === undefined ? null : params });
            if (method === 'eth_requestAccounts') return [account];
            if (method === 'eth_chainId') return chainId;
            if (method === 'eth_blockNumber') return '0x10';
            if (method === 'wallet_switchEthereumChain') {
              chainId = params[0].chainId;
              (listeners.chainChanged || []).forEach((fn) => fn(chainId));
              return null;
            }
            if (method === 'eth_sendTransaction') {
              if (params[0].to) sealedBy = account;
              return params[0].to ? sealHash : deployHash;
            }
            if (method === 'eth_getTransactionReceipt') {
              const hash = params[0];
              if (hash === deployHash) return { status: '0x1', transactionHash: deployHash, contractAddress: contract };
              if (hash === sealHash) return { status: '0x1', transactionHash: sealHash };
              return null;
            }
            if (method === 'eth_call') {
              const senderWord = (sealedBy || '0x0000000000000000000000000000000000000000').slice(2).toLowerCase();
              return '0x'
                + pad(senderWord)
                + pad((sealedBy ? 1700000000 : 0).toString(16))
                + pad(sealedBy ? '1' : '0');
            }
            throw new Error('unhandled method ' + method);
          },
          on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
          removeListener(event, fn) { listeners[event] = (listeners[event] || []).filter((f) => f !== fn); },
        };
        window.ethereum = provider;
        window.__walletCalls = calls;
        window.__evmContract = contract;
      })();`);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      check('EVM wallet detected before connecting', /MetaMask detected/.test(await statusText(page)), await statusText(page));
      await page.click('#sealed-wallet-button');
      await page.waitForFunction(() => /MEC testnet 400/.test(document.getElementById('sealed-wallet-status-text').textContent), null, { timeout: 15000 }).catch(() => {});
      check('primary connect uses the EVM wallet on chain 400', /MEC testnet 400/.test(await statusText(page)) && (await page.evaluate(() => window.__walletCalls || [])).some((c) => c.method === 'eth_requestAccounts'), await statusText(page));
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      const hash = await page.textContent('#sealed-hash');

      await page.click('#sealed-deploy-button');
      await page.waitForFunction(() => /Deploy complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 15000 }).catch(() => {});
      check('EVM deploy reports completion', /Deploy complete/.test(await feedbackText(page)), await feedbackText(page));
      const contract = await page.inputValue('#sealed-contract-address');
      check('EVM deploy saves the 0x contract address', /^0x[0-9a-fA-F]{40}$/.test(contract), contract);
      const deployTx = (await page.evaluate(() => window.__walletCalls || [])).find((c) => c.method === 'eth_sendTransaction' && c.params?.[0] && !c.params[0].to);
      check('EVM deploy is one contract-creation tx with bytecode', Boolean(deployTx) && /^0x6080/.test(deployTx.params[0].data || ''), JSON.stringify(deployTx && Object.keys(deployTx.params[0])));

      await page.click('#sealed-seal-button');
      await page.waitForFunction(() => /sealed on MEC testnet/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 15000 }).catch(() => {});
      check('EVM seal reports success', /sealed on MEC testnet/.test(await feedbackText(page)), await feedbackText(page));
      check('EVM seal result shows the copy verification link button', await page.isVisible('#sealed-result-actions') && await page.isVisible('#sealed-copy-link'));
      const sealTx = (await page.evaluate(() => window.__walletCalls || [])).find((c) => c.method === 'eth_sendTransaction' && c.params?.[0]?.to);
      check('EVM seal calls the contract with the seal selector + digest', Boolean(sealTx) && sealTx.params[0].to.toLowerCase() === contract.toLowerCase() && sealTx.params[0].data === `0xb07eeda8${hash.slice(2).padStart(64, '0')}`, JSON.stringify(sealTx && sealTx.params[0]));

      await page.click('#verify-tab');
      await page.click('#sealed-verify-button');
      await page.waitForFunction(() => /Verification complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 10000 }).catch(() => {});
      check('EVM verify completes', /Verification complete/.test(await feedbackText(page)), await feedbackText(page));
      const resultText = await page.textContent('#sealed-result-text').catch(() => '');
      check('EVM verify shows the seal and sender', /Seal found/.test(resultText) && resultText.toLowerCase().includes('8f3cf7'), resultText);
      const call = (await page.evaluate(() => window.__walletCalls || [])).find((c) => c.method === 'eth_call');
      check('EVM verify uses eth_call with the verify selector', Boolean(call) && call.params[0].data === `0x75e36616${hash.slice(2).padStart(64, '0')}`, JSON.stringify(call && call.params[0]));
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }

    console.log('\n16. deploy retries tx lookup while a fresh hash is still being indexed');
    {
      const context = await browser.newContext();
      const STORE_HASH = 'a'.repeat(64);
      const INIT_HASH = 'b'.repeat(64);
      await context.addInitScript(`(() => {
        window.meWallet = {
          walletName: 'Meta Earth Wallet',
          connect: async () => ({ status: 'success', addressList: [{ address: '${ME_ACCOUNT}', accountName: 'Alice', isActive: true }] }),
          getAccount: async () => ({ address: '${ME_ACCOUNT}', accountName: 'Alice' }),
          disconnect: async () => true,
          requestTransaction: async (paramsStr) => {
            const params = JSON.parse(paramsStr);
            if (params.transactionType === 'ContractDeploy' && params.wasmByteCode) {
              // No codeId in the result, forcing a by-hash lookup that is briefly unindexed.
              return { status: 'success', txHash: '${STORE_HASH}' };
            }
            if (params.transactionType === 'ContractDeploy' && typeof params.codeId === 'string') {
              // No contractAddress in the result, forcing a second by-hash lookup.
              return { status: 'success', txHash: '${INIT_HASH}' };
            }
            return { status: 'success', txHash: '${'c'.repeat(64)}' };
          },
          on: () => {}, off: () => {},
        };
      })();`);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      let storeHits = 0;
      let initHits = 0;
      await page.route('**/me-lcd/**', (route) => {
        const url = route.request().url();
        if (url.includes(`/cosmos/tx/v1beta1/txs/${STORE_HASH}`)) {
          storeHits += 1;
          if (storeHits < 3) {
            return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 5, message: `tx not found: ${STORE_HASH.toUpperCase()}` }) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tx_response: { events: [{ type: 'store_code', attributes: [{ key: 'code_id', value: '7' }] }] } }) });
        }
        if (url.includes(`/cosmos/tx/v1beta1/txs/${INIT_HASH}`)) {
          initHits += 1;
          if (initHits < 2) {
            return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 5, message: `tx not found: ${INIT_HASH.toUpperCase()}` }) });
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ tx_response: { events: [{ type: 'instantiate', attributes: [{ key: '_contract_address', value: CW_CONTRACT }] }] } }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { sealed: false } }) });
      });
      await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(300);
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      await page.click('#sealed-deploy-button');
      await page.waitForFunction(() => /Deploy complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 20000 }).catch(() => {});
      check('deploy survives a transient "tx not found" on store_code', /Deploy complete/.test(await feedbackText(page)), await feedbackText(page));
      check('store tx lookup retried past the 404s', storeHits >= 3, `storeHits=${storeHits}`);
      check('instantiate tx lookup retried past the 404s', initHits >= 2, `initHits=${initHits}`);
      check('recovered me1 contract address is saved', (await page.inputValue('#sealed-contract-address')) === CW_CONTRACT, await page.inputValue('#sealed-contract-address'));
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }

    console.log('\n17. recipient opens the verification link, checks the hash and sees the sender ME ID (no wallet)');
    {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      const ORIGINAL = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
      const CHANGED = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const HASH = `0x${crypto.createHash('sha256').update(ORIGINAL).digest('hex')}`;
      const DID = 'did:me:test:alice';
      await page.route('**/me-lcd/**', (route) => {
        const url = route.request().url();
        if (url.includes('/metaearth/did/did') || url.includes('/metaearth/kyc/')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ info: { did: DID, address: ME_ACCOUNT, status: 'DID_STATUS_ACTIVE', regionId: 'NG' } }) });
        }
        if (url.includes('/cosmwasm/wasm/v1/contract/')) {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { sealed: true, sender: ME_ACCOUNT, timestamp: 1700000000 } }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { sealed: false } }) });
      });
      await page.goto(`${BASE}/sealed.html?contract=${CW_CONTRACT}&hash=${HASH}`, { waitUntil: 'load' });
      await page.waitForTimeout(400);
      check('verification link prefills the contract', (await page.inputValue('#sealed-contract-address')) === CW_CONTRACT, await page.inputValue('#sealed-contract-address'));
      check('recipient needs no wallet to verify', !(await page.evaluate(() => Boolean(window.ethereum || window.meWallet))));

      await page.setInputFiles('#sealed-file', { name: 'recompressed.png', mimeType: 'image/png', buffer: CHANGED });
      await page.waitForFunction(() => /does not match/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 5000 }).catch(() => {});
      check('a changed/recompressed PNG is flagged against the link', /does not match/.test(await feedbackText(page)), await feedbackText(page));

      await page.setInputFiles('#sealed-file', { name: 'original.png', mimeType: 'image/png', buffer: ORIGINAL });
      await page.waitForFunction(() => /matches the hash in the shared link/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 5000 }).catch(() => {});
      check('the original PNG matches the shared hash', /matches the hash in the shared link/.test(await feedbackText(page)), await feedbackText(page));
      check('the computed digest equals the link hash', (await page.textContent('#sealed-hash')) === HASH, await page.textContent('#sealed-hash'));

      await page.click('#verify-tab');
      await page.click('#sealed-verify-button');
      await page.waitForFunction(() => /Verification complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 10000 }).catch(() => {});
      check('recipient verification completes without a wallet', /Verification complete/.test(await feedbackText(page)), await feedbackText(page));
      const resultText = await page.textContent('#sealed-result-text').catch(() => '');
      check('result shows the sealed sender address', /Seal found/.test(resultText) && resultText.includes(ME_ACCOUNT), resultText);
      check('result shows the sender ME ID (DID) from the lookup', resultText.includes(DID), resultText);
      check('result no longer disputes the note', !/does not prove the note is true/i.test(resultText), resultText);
      const decryptHref = await page.getAttribute('#sealed-decrypt-link', 'href').catch(() => null);
      check('result links to the app decode panel', decryptHref === 'app.html#decode-panel' && (await page.isVisible('#sealed-decrypt-link')), String(decryptHref));
      const nextText = (await page.textContent('#sealed-result-next').catch(() => '')) || '';
      check('link sits in the Next: decrypt note sentence', /Next:\s*open/i.test(nextText) && /app\.html#decode-panel/.test(nextText) && /decrypt the note/i.test(nextText), nextText);
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }

    console.log('\n18. a second wallet cannot seal an image already sealed by another address');
    {
      // EVM path: the digest is already sealed by a different 0x address.
      const context = await browser.newContext();
      await context.addInitScript(`(() => {
        const listeners = {};
        const calls = [];
        const account = '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063';
        const other = '0x' + 'de'.repeat(20);
        const contract = '0x' + 'ab'.repeat(20);
        const deployHash = '0x' + 'd'.repeat(64);
        const pad = (hex) => hex.padStart(64, '0');
        let chainId = '0x190';
        const provider = {
          isMetaMask: true,
          request: async ({ method, params }) => {
            calls.push({ method, params: params === undefined ? null : params });
            if (method === 'eth_requestAccounts') return [account];
            if (method === 'eth_chainId') return chainId;
            if (method === 'eth_blockNumber') return '0x10';
            if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; return null; }
            if (method === 'eth_sendTransaction') return params[0].to ? '0x' + 'e'.repeat(64) : deployHash;
            if (method === 'eth_getTransactionReceipt') {
              if (params[0] === deployHash) return { status: '0x1', transactionHash: deployHash, contractAddress: contract };
              return { status: '0x1', transactionHash: params[0] };
            }
            if (method === 'eth_call') {
              return '0x' + pad(other.slice(2).toLowerCase()) + pad('1') + pad('1');
            }
            throw new Error('unhandled method ' + method);
          },
          on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
          removeListener(event, fn) { listeners[event] = (listeners[event] || []).filter((f) => f !== fn); },
        };
        window.ethereum = provider;
        window.__walletCalls = calls;
      })();`);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      await page.click('#sealed-wallet-button');
      await page.waitForFunction(() => /MEC testnet 400/.test(document.getElementById('sealed-wallet-status-text').textContent), null, { timeout: 15000 }).catch(() => {});
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      await page.click('#sealed-deploy-button');
      await page.waitForFunction(() => /Deploy complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 15000 }).catch(() => {});
      const sealTxCount = async () => (await page.evaluate(() => window.__walletCalls || []))
        .filter((c) => c.method === 'eth_sendTransaction' && c.params?.[0]?.to).length;
      const beforeSeal = await sealTxCount();
      await page.click('#sealed-seal-button');
      await page.waitForFunction(() => /already sealed by/i.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 10000 }).catch(() => {});
      const fb = await feedbackText(page);
      check('EVM blocks a digest another wallet already sealed', /already sealed by/i.test(fb), fb);
      check('EVM says the original attestation cannot be replaced', /cannot replace|sealed only once/i.test(fb), fb);
      check('EVM sends no second seal transaction', (await sealTxCount()) === beforeSeal, 'a seal tx was sent');
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }
    {
      // CosmWasm path: the digest is already sealed by a different me1… address.
      const context = await browser.newContext();
      const OTHER_ME = `me1${'otherwallet'.padEnd(24, 'y')}`;
      await context.addInitScript(`(() => {
        const calls = [];
        window.__meTxCalls = calls;
        window.meWallet = {
          walletName: 'Meta Earth Wallet',
          connect: async () => ({ status: 'success', addressList: [{ address: '${ME_ACCOUNT}', accountName: 'Alice', isActive: true }] }),
          getAccount: async () => ({ address: '${ME_ACCOUNT}', accountName: 'Alice' }),
          disconnect: async () => true,
          requestTransaction: async (paramsStr) => {
            const params = JSON.parse(paramsStr);
            calls.push({ raw: paramsStr, params });
            if (params.transactionType === 'ContractDeploy' && params.wasmByteCode) {
              return { status: 'success', codeId: '7', txHash: '${'a'.repeat(64)}' };
            }
            if (params.transactionType === 'ContractDeploy') {
              return { status: 'success', txHash: '${'b'.repeat(64)}', contractAddress: '${CW_CONTRACT}' };
            }
            if (params.transactionType === 'ContractExecution') {
              return { status: 'success', txHash: '${'c'.repeat(64)}' };
            }
            return { status: 'success' };
          },
          on: () => {}, off: () => {},
        };
      })();`);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      await page.route('**/me-lcd/**', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: { sealed: true, sender: OTHER_ME, timestamp: 1700000000 } }),
      }));
      await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(300);
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      await page.click('#sealed-deploy-button');
      await page.waitForFunction(() => /Deploy complete/.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 15000 }).catch(() => {});
      await page.click('#sealed-seal-button');
      await page.waitForFunction(() => /already sealed by/i.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 10000 }).catch(() => {});
      const fb = await feedbackText(page);
      check('CosmWasm blocks a digest another wallet already sealed', /already sealed by/i.test(fb), fb);
      check('CosmWasm names the original sealer', fb.includes(OTHER_ME), fb);
      const execs = (await page.evaluate(() => window.__meTxCalls || []))
        .filter((c) => c.params.transactionType === 'ContractExecution');
      check('CosmWasm sends no seal execution for another wallet’s digest', execs.length === 0, JSON.stringify(execs));
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }

    console.log('\n19. a wallet cannot deploy a contract for an image already sealed by another wallet');
    {
      // EVM path: a verification link points at a contract that already sealed
      // this digest with a different 0x address.
      const context = await browser.newContext();
      await context.addInitScript(`(() => {
        const listeners = {};
        const calls = [];
        const account = '0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063';
        const other = '0x' + 'de'.repeat(20);
        const pad = (hex) => hex.padStart(64, '0');
        let chainId = '0x190';
        const provider = {
          isMetaMask: true,
          request: async ({ method, params }) => {
            calls.push({ method, params: params === undefined ? null : params });
            if (method === 'eth_requestAccounts') return [account];
            if (method === 'eth_chainId') return chainId;
            if (method === 'eth_blockNumber') return '0x10';
            if (method === 'wallet_switchEthereumChain') { chainId = params[0].chainId; return null; }
            if (method === 'eth_call') return '0x' + pad(other.slice(2).toLowerCase()) + pad('1') + pad('1');
            if (method === 'eth_sendTransaction') throw new Error('deploy must not be sent');
            throw new Error('unhandled method ' + method);
          },
          on(event, fn) { (listeners[event] = listeners[event] || []).push(fn); },
          removeListener(event, fn) { listeners[event] = (listeners[event] || []).filter((f) => f !== fn); },
        };
        window.ethereum = provider;
        window.__walletCalls = calls;
      })();`);
      const contract = '0x' + 'cd'.repeat(20);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      await page.goto(`${BASE}/sealed.html?contract=${contract}`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      check('verification link prefills the EVM contract', (await page.inputValue('#sealed-contract-address')) === contract, await page.inputValue('#sealed-contract-address'));
      await page.click('#seal-tab');
      await page.click('#sealed-wallet-button');
      await page.waitForFunction(() => /MEC testnet 400/.test(document.getElementById('sealed-wallet-status-text').textContent), null, { timeout: 15000 }).catch(() => {});
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      await page.click('#sealed-deploy-button');
      await page.waitForFunction(() => /already sealed by/i.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 10000 }).catch(() => {});
      const fb = await feedbackText(page);
      check('EVM deploy is blocked for another wallet’s sealed image', /already sealed by/i.test(fb), fb);
      check('EVM explains another wallet cannot replace the attestation', /cannot deploy a contract to replace/i.test(fb), fb);
      const deployTx = (await page.evaluate(() => window.__walletCalls || [])).filter((c) => c.method === 'eth_sendTransaction');
      check('EVM sends no deploy transaction for another wallet’s sealed image', deployTx.length === 0, JSON.stringify(deployTx));
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }
    {
      // CosmWasm path: a verification link points at a contract that already
      // sealed this digest with a different me1… address.
      const context = await browser.newContext();
      const OTHER_ME = `me1${'otherwallet'.padEnd(24, 'y')}`;
      await context.addInitScript(`(() => {
        const calls = [];
        window.__meTxCalls = calls;
        window.meWallet = {
          walletName: 'Meta Earth Wallet',
          connect: async () => ({ status: 'success', addressList: [{ address: '${ME_ACCOUNT}', accountName: 'Alice', isActive: true }] }),
          getAccount: async () => ({ address: '${ME_ACCOUNT}', accountName: 'Alice' }),
          disconnect: async () => true,
          requestTransaction: async (paramsStr) => {
            const params = JSON.parse(paramsStr);
            calls.push({ raw: paramsStr, params });
            return { status: 'success' };
          },
          on: () => {}, off: () => {},
        };
      })();`);
      const page = await context.newPage();
      const errs = [];
      page.on('pageerror', (error) => errs.push(error.message));
      await page.route('**/me-lcd/**', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: { sealed: true, sender: OTHER_ME, timestamp: 1700000000 } }),
      }));
      await page.goto(`${BASE}/sealed.html?contract=${CW_CONTRACT}`, { waitUntil: 'load' });
      await page.waitForTimeout(1500);
      await page.click('#seal-tab');
      await page.click('#sealed-wallet-button');
      await page.waitForTimeout(300);
      await page.setInputFiles('#sealed-file', {
        name: 'note.png',
        mimeType: 'image/png',
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
      });
      await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 5000 });
      await page.click('#sealed-deploy-button');
      await page.waitForFunction(() => /already sealed by/i.test(document.getElementById('sealed-feedback').textContent), null, { timeout: 10000 }).catch(() => {});
      const fb = await feedbackText(page);
      check('CosmWasm deploy is blocked for another wallet’s sealed image', /already sealed by/i.test(fb), fb);
      check('CosmWasm names the original sealer instead of deploying', fb.includes(OTHER_ME), fb);
      const deploys = (await page.evaluate(() => window.__meTxCalls || []))
        .filter((c) => c.params.transactionType === 'ContractDeploy');
      check('CosmWasm sends no store/instantiate for another wallet’s sealed image', deploys.length === 0, JSON.stringify(deploys));
      check('no page errors', errs.length === 0, errs.join('; '));
      await context.close();
    }
  } finally {
    await browser.close();
    if (server) server.kill();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

run().catch((error) => { console.error('harness error:', error); process.exitCode = 1; });
