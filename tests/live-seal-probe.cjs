/**
 * Interactive live probe for a real end-to-end deploy → seal → verify on MEC
 * testnet. Unlike wallet-evm.test.cjs (mocked wallet/LCD), this drives a real
 * headed browser and waits for YOU to approve each transaction in your wallet.
 *
 * It never asks for or touches a private key / seed phrase. Every approval and
 * signature happens in the wallet extension itself.
 *
 * Requirements
 *   - a display (headed browser)
 *   - Node 20+
 *   - playwright-core (or the full `playwright` package)
 *   - a wallet extension for the chain you want, e.g. MetaMask via EXTENSIONS
 *
 * Run
 *   npm start                                   # in another terminal (or let this start it)
 *   EXTENSIONS="$HOME/.config/google-chrome/Default/Extensions/<id>/<version>" \
 *     node tests/live-seal-probe.cjs ./note.png
 *
 * Env
 *   BASE_URL           default http://127.0.0.1:8080
 *   PROFILE_DIR        persistent Chromium profile (keeps the wallet unlocked)  default /tmp/opencode/live-seal-profile
 *   EXTENSIONS         colon-separated unpacked extension dirs to load
 *   CHROME_PATH        default /usr/bin/chromium
 *   PLAYWRIGHT_MODULE  override the playwright(-core) module path
 *
 * Commands (type in this terminal)
 *   file <path>   load a PNG (also auto-loaded from argv[2] if given)
 *   deploy        click Deploy (approve the contract-creation tx in your wallet)
 *   seal          click Seal   (approve the seal tx; run again to prove it refuses a second seal)
 *   verify        click Verify (read-only, no wallet/approval needed)
 *   status        print the current on-page state
 *   link          print the recipient verification link
 *   help          show this help
 *   quit          close the browser
 */
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

function loadChromium() {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    '/tmp/opencode/pw/node_modules/playwright-core',
    '/tmp/opencode/pw/node_modules/playwright',
    '/usr/local/lib/node_modules/playwright',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try { return require(candidate).chromium; } catch { /* try next */ }
  }
  throw new Error('Could not find playwright(-core). Install it or set PLAYWRIGHT_MODULE.');
}

const chromium = loadChromium();
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8080';
const PROFILE_DIR = process.env.PROFILE_DIR || '/tmp/opencode/live-seal-profile';
const CHROME_PATH = process.env.CHROME_PATH || '/usr/bin/chromium';
const initialFile = process.argv[2] ? path.resolve(process.argv[2]) : '';

const log = (...args) => console.log(...args);

function short(value, max = 160) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function serverUp() {
  try {
    const res = await fetch(`${BASE}/sealed.html`, { method: 'HEAD' });
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  let server = null;
  if (!(await serverUp())) {
    log(`Starting a local server for ${BASE} …`);
    server = spawn(process.execPath, [path.resolve(__dirname, '..', 'server.js')], {
      stdio: 'inherit',
      env: { ...process.env, PORT: new URL(BASE).port || '8080' },
    });
    for (let i = 0; i < 40 && !(await serverUp()); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!(await serverUp())) throw new Error('The local server did not start.');
  }

  const extensions = (process.env.EXTENSIONS || '')
    .split(':')
    .map((value) => value.trim())
    .filter(Boolean);
  const args = ['--no-sandbox', '--disable-dev-shm-usage'];
  if (extensions.length) {
    args.push(`--disable-extensions-except=${extensions.join(',')}`);
    args.push(`--load-extension=${extensions.join(',')}`);
  } else {
    log('No EXTENSIONS set — the browser will have no wallet. Use EXTENSIONS=<unpacked wallet dir>.');
  }

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    executablePath: CHROME_PATH,
    args,
    viewport: { width: 1200, height: 900 },
  });

  const page = context.pages()[0] || (await context.newPage());
  context.on('page', (p) => log(`\n[wallet] new window: ${p.url()}`));

  page.on('console', (message) => {
    const text = message.text();
    if (/sealed|wallet|chain|contract|seal/i.test(text)) log(`[page] ${short(text)}`);
  });
  page.on('pageerror', (error) => log(`[pageerror] ${error.message}`));

  const WATCH = /(:\/?\/?[^/]*)?(8545|1317|\/me-lcd\/|meta-earth-js-sdk|cosmwasm\/wasm\/v1\/contract)/i;
  page.on('request', (request) => {
    if (WATCH.test(request.url())) log(`[chain →] ${request.method()} ${short(request.url(), 140)}`);
  });
  page.on('response', async (response) => {
    if (!WATCH.test(response.url())) return;
    let body = '';
    try { body = short(await response.text(), 180); } catch { /* ignore */ }
    log(`[chain ←] ${response.status()} ${short(response.url(), 110)} ${body}`);
  });

  await page.goto(`${BASE}/sealed.html`, { waitUntil: 'load' });

  const readState = () => page.evaluate(() => {
    const text = (id) => (document.getElementById(id)?.textContent || '').trim();
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const fb = document.getElementById('sealed-feedback');
    return {
      walletStatus: text('sealed-wallet-status-text'),
      net: text('sealed-net-status'),
      hash: text('sealed-hash'),
      contract: val('sealed-contract-address'),
      feedback: fb && !fb.hidden ? fb.textContent.trim() : '',
      result: text('sealed-result-text'),
      hasEthereum: Boolean(window.ethereum),
      hasMeWallet: Boolean(window.meWallet),
      link: text('sealed-verify-link') || val('sealed-verify-link'),
    };
  });

  const printState = async () => {
    const s = await readState();
    log('\n--- state ---');
    log(`wallet:   ${s.walletStatus || '(none)'}`);
    log(`network:  ${s.net || '(unknown)'}`);
    log(`hash:     ${s.hash || '(no file)'}`);
    log(`contract: ${s.contract || '(none)'}`);
    log(`feedback: ${s.feedback || '(none)'}`);
    if (s.result) log(`result:   ${short(s.result, 400)}`);
    log(`injected: ethereum=${s.hasEthereum} meWallet=${s.hasMeWallet}`);
    log('-------------\n');
    return s;
  };

  const waitFor = async (pattern, label, timeout = 180000) => {
    log(`Waiting for ${label} … (approve the wallet popup if it appears)`);
    const started = Date.now();
    try {
      await page.waitForFunction(
        (source) => {
          const fb = document.getElementById('sealed-feedback');
          const text = fb && !fb.hidden ? fb.textContent : '';
          const result = document.getElementById('sealed-result-text')?.textContent || '';
          return new RegExp(source, 'i').test(`${text}\n${result}`);
        },
        pattern,
        { timeout, polling: 500 },
      );
      log(`✓ ${label} (${Math.round((Date.now() - started) / 1000)}s)`);
      return true;
    } catch {
      log(`✗ timed out waiting for ${label}`);
      return false;
    }
  };

  const fileInput = async (file) => {
    if (!file) { log('Give a PNG path: file <path>'); return; }
    if (!fs.existsSync(file)) { log(`No such file: ${file}`); return; }
    await page.setInputFiles('#sealed-file', file);
    await page.waitForFunction(() => /^0x[0-9a-f]{64}$/.test(document.getElementById('sealed-hash').textContent), null, { timeout: 15000 });
    log(`Loaded ${path.basename(file)}`);
    await printState();
  };

  log('\n=== Whispmark Sealed live probe ===');
  log(`App: ${BASE}/sealed.html`);
  log('In the browser: press "Connect EVM wallet" (or "Use Meta Earth Wallet"), approve it.');
  log('Then use these terminal commands: file / deploy / seal / verify / status / link / help / quit');
  log('Tip: after a successful seal, run "seal" again to see the app refuse to re-seal (first writer wins).\n');

  if (initialFile) await fileInput(initialFile);

  await new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'probe> ' });
    let closed = false;
    const close = async () => { if (closed) return; closed = true; rl.close(); resolve(); };

    rl.on('line', async (raw) => {
      const line = raw.trim();
      if (!line) { rl.prompt(); return; }
      const [command, ...rest] = line.split(/\s+/);
      try {
        if (command === 'quit' || command === 'exit') { await close(); return; }
        if (command === 'help') {
          log('file <path> | deploy | seal | verify | status | link | quit');
        } else if (command === 'status') {
          await printState();
        } else if (command === 'file') {
          await fileInput(rest.join(' '));
        } else if (command === 'deploy') {
          await page.click('#sealed-deploy-button');
          await waitFor('Deploy complete|deployed at|could not|error|rejected', 'deploy outcome', 240000);
          await printState();
        } else if (command === 'seal') {
          await page.click('#sealed-seal-button');
          await waitFor('sealed on MEC testnet|already sealed by|sealed by|not recorded|reverted|error|rejected', 'seal outcome', 240000);
          await printState();
        } else if (command === 'verify') {
          await page.click('#sealed-verify-button');
          await waitFor('Verification complete|Seal found|No seal found|error', 'verify outcome', 60000);
          await printState();
        } else if (command === 'link') {
          const s = await readState();
          log(s.link || '(no link yet — deploy and select a PNG first)');
        } else {
          log(`Unknown command: ${command} (type help)`);
        }
      } catch (error) {
        log(`Command failed: ${error.message}`);
      }
      if (!closed) rl.prompt();
    });
    rl.on('close', () => { if (!closed) { closed = true; resolve(); } });
    rl.prompt();
  });

  log('\nClosing browser …');
  await context.close();
  if (server) server.kill();
  log('Done. The probe transcript above shows each chain request/response for review.');
}

main().catch((error) => {
  console.error('probe failed:', error);
  process.exitCode = 1;
});
