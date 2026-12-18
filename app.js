'use strict';

(() => {
  const SIGNATURE = 'BAYTECH77';
  const VERSION = 1;
  const MAX_FILE_BYTES = 40 * 1024 * 1024;
  const MAX_PIXELS = 40_000_000;
  const SALT_BYTES = 16;
  const IV_BYTES = 12;
  const TAG_BYTES = 16;
  const KDF_ITERATIONS = 310_000;
  const HEADER_BYTES = SIGNATURE.length + 1 + SALT_BYTES + IV_BYTES + 4;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const $ = (id) => document.getElementById(id);
  const state = { embedFile: null, decodeFile: null, originalUrl: null, encodedUrl: null, encodedBlob: null };

  const ui = {
    tabs: [...document.querySelectorAll('.mode-tab')],
    embedFile: $('embed-file'), decodeFile: $('decode-file'),
    embedZone: $('embed-dropzone'), decodeZone: $('decode-dropzone'),
    embedChip: $('embed-file-chip'), decodeChip: $('decode-file-chip'),
    message: $('secret-message'), embedPassword: $('embed-password'), decodePassword: $('decode-password'),
    decodePasswordField: $('decode-password-field'),
    embedButton: $('embed-button'), decodeButton: $('decode-button'),
    embedFeedback: $('embed-feedback'), decodeFeedback: $('decode-feedback'),
    embedResult: $('embed-result'), decodeResult: $('decode-result'), capacityRow: $('capacity-row'),
    sealButton: $('seal-on-me'),
  };

  function setFeedback(element, message, kind = 'error') {
    element.textContent = message;
    element.className = `feedback ${kind}`;
    element.hidden = false;
  }
  function clearFeedback(element) { element.hidden = true; element.textContent = ''; element.className = 'feedback'; }
  function setLoading(button, loading, label) {
    button.classList.toggle('loading', loading);
    button.disabled = loading;
    button.querySelector('.button-label').textContent = loading ? label : button.dataset.idleLabel;
  }
  function clearResult(which) {
    if (which === 'embed') {
      ui.embedResult.hidden = true;
      if (state.originalUrl) URL.revokeObjectURL(state.originalUrl);
      if (state.encodedUrl) URL.revokeObjectURL(state.encodedUrl);
      state.originalUrl = null; state.encodedUrl = null; state.encodedBlob = null;
      $('original-preview').removeAttribute('src'); $('encoded-preview').removeAttribute('src');
      $('download-link').removeAttribute('href');
    } else {
      ui.decodeResult.hidden = true;
      $('decoded-message').textContent = '';
    }
  }
  function refreshButtons() {
    ui.embedButton.disabled = !state.embedFile || !ui.message.value.length || !ui.embedPassword.value.length;
    ui.decodeButton.disabled = !state.decodeFile;
  }
  function showDecodePassword(show) {
    ui.decodePasswordField.hidden = !show;
    ui.decodePasswordField.classList.toggle('hidden', !show);
    ui.decodePasswordField.classList.toggle('grid', show);
    if (!show) ui.decodePassword.value = '';
  }
  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  function validateImageFile(file) {
    if (!file) throw new Error('Choose an image to continue.');
    if (file.size > MAX_FILE_BYTES) throw new Error('This image is larger than 40 MB. Choose a smaller image.');
    if (!file.size) throw new Error('This image file is empty. Choose another image.');
    return file;
  }
  async function hasPngSignature(file) {
    const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    const pngMagic = [137, 80, 78, 71, 13, 10, 26, 10];
    return bytes.length === 8 && pngMagic.every((n, i) => bytes[i] === n);
  }
  function loadImageElement(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('image decode failed'));
      image.src = url;
    });
  }
  // Accept any image the browser can decode (PNG, JPEG, HEIC/HEIF on Safari, WebP,
  // AVIF, GIF, ...), rasterize it to a canvas, and hand back the canvas. Encoding
  // always exports PNG, so the hidden data survives regardless of the input format.
  async function rasterize(file, { downscale = false } = {}) {
    validateImageFile(file);
    let source = null;
    let cleanup = () => {};
    if (typeof createImageBitmap === 'function') {
      try { source = await createImageBitmap(file); }
      catch { source = null; }
    }
    if (!source) {
      const url = URL.createObjectURL(file);
      cleanup = () => URL.revokeObjectURL(url);
      try { source = await loadImageElement(url); }
      catch {
        cleanup();
        throw new Error('This image could not be opened. iPhone HEIC photos work in Safari; otherwise export the photo as PNG or JPG first.');
      }
    }
    let width = source.width || source.naturalWidth || 0;
    let height = source.height || source.naturalHeight || 0;
    const release = () => { try { source.close?.(); } catch { /* ignore */ } cleanup(); };
    if (!width || !height) {
      release();
      throw new Error('This image has no readable size. Choose another image.');
    }
    if (width * height > MAX_PIXELS) {
      if (!downscale) {
        release();
        throw new Error('This image has too many pixels for safe browser processing. Choose a smaller image.');
      }
      // Fit huge photos (e.g. 48 MP iPhone shots) into the safe budget instead of rejecting them.
      const scale = Math.sqrt(MAX_PIXELS / (width * height));
      width = Math.max(1, Math.floor(width * scale));
      height = Math.max(1, Math.floor(height * scale));
    }
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) {
      release();
      throw new Error('Your browser could not prepare this image. Try a recent browser.');
    }
    context.drawImage(source, 0, 0, width, height);
    release();
    return canvas;
  }
  function canvasPixels(canvas) {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Your browser could not prepare this image. Try a recent browser.');
    let pixels;
    try { pixels = context.getImageData(0, 0, canvas.width, canvas.height); }
    catch { throw new Error('Your browser could not read this image data. Try a smaller image.'); }
    return { canvas, context, pixels };
  }
  // Use only fully opaque pixels: canvas premultiplication can alter RGB under
  // transparency on export, while opaque RGB least-significant bits round-trip.
  function rgbChannelCount(imageData) {
    let pixels = 0;
    for (let i = 3; i < imageData.data.length; i += 4) if (imageData.data[i] === 255) pixels += 1;
    return pixels * 3;
  }
  function capacityBytes(imageData) { return Math.floor(rgbChannelCount(imageData) / 8); }
  function writeBytes(imageData, bytes) {
    const data = imageData.data;
    const bitsNeeded = bytes.length * 8;
    if (bitsNeeded > rgbChannelCount(imageData)) throw new Error('This message is too long for the selected image. Use a larger PNG or a shorter message.');
    let bitIndex = 0;
    for (let i = 0; i < data.length && bitIndex < bitsNeeded; i += 4) {
      if (data[i + 3] !== 255) continue;
      for (let channel = i; channel < i + 3 && bitIndex < bitsNeeded; channel += 1) {
        const byte = bytes[bitIndex >> 3];
        const bit = (byte >> (7 - (bitIndex & 7))) & 1;
        data[channel] = (data[channel] & 0xfe) | bit;
        bitIndex += 1;
      }
    }
  }
  function readBytes(imageData, count, startBit = 0) {
    const data = imageData.data;
    const availableBits = rgbChannelCount(imageData);
    if (startBit + count * 8 > availableBits) throw new Error('This PNG does not contain a complete Whispmark payload. It may be damaged or not encoded by this app.');
    const out = new Uint8Array(count);
    let streamBit = 0;
    let byteIndex = 0;
    let bitOffset = 0;
    for (let i = 0; i < data.length && byteIndex < count; i += 4) {
      if (data[i + 3] !== 255) continue;
      for (let channel = i; channel < i + 3 && byteIndex < count; channel += 1) {
        if (streamBit >= startBit) {
          out[byteIndex] = (out[byteIndex] << 1) | (data[channel] & 1);
          bitOffset += 1;
          if (bitOffset === 8) { bitOffset = 0; byteIndex += 1; }
        }
        streamBit += 1;
      }
    }
    return out;
  }
  function concatBytes(...parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.length; }
    return out;
  }
  function u32(value) { return Uint8Array.of((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255); }
  function fromU32(bytes) { return ((bytes[0] * 0x1000000) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3]) >>> 0; }
  function requireSecureCrypto() {
    if (!globalThis.crypto || !globalThis.crypto.subtle) {
      throw new Error('Encryption needs a secure page. Open this app at http://localhost:8080 (not file:// and not a plain-http network address), or serve it over HTTPS.');
    }
  }
  async function deriveKey(password, salt, usages) {
    requireSecureCrypto();
    const baseKey = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: KDF_ITERATIONS, hash: 'SHA-256' }, baseKey, { name: 'AES-GCM', length: 256 }, false, usages);
  }
  function headerAad(version, salt, iv) {
    return concatBytes(encoder.encode(SIGNATURE), Uint8Array.of(version), salt, iv);
  }
  function makeHeader(salt, iv, cipherLength) {
    return concatBytes(encoder.encode(SIGNATURE), Uint8Array.of(VERSION), salt, iv, u32(cipherLength));
  }
  function isSignature(bytes) {
    const signature = encoder.encode(SIGNATURE);
    return signature.every((value, index) => bytes[index] === value);
  }

  async function assertEncodedByApp(file) {
    if (!(await hasPngSignature(file))) {
      throw new Error('This file is not a lossless PNG. iPhones and messaging apps often convert images, and hidden messages only survive in the original PNG file.');
    }
    const canvas = await rasterize(file);
    const { pixels } = canvasPixels(canvas);
    if (capacityBytes(pixels) < HEADER_BYTES) throw new Error('This image is not encoded by this app.');
    const header = readBytes(pixels, HEADER_BYTES);
    if (!isSignature(header)) throw new Error('This image is not encoded by this app.');
    return { pixels, header };
  }

  async function embed() {
    clearFeedback(ui.embedFeedback); clearResult('embed');
    const file = state.embedFile;
    const message = ui.message.value;
    const password = ui.embedPassword.value;
    if (!file) { setFeedback(ui.embedFeedback, 'Choose an image first.'); return; }
    if (!message.length) { setFeedback(ui.embedFeedback, 'Enter a message to hide.'); return; }
    if (!password.length) { setFeedback(ui.embedFeedback, 'Enter a password to encrypt your message.'); return; }
    setLoading(ui.embedButton, true, 'Encrypting & embedding…');
    try {
      const canvas = await rasterize(file, { downscale: true });
      const { context, pixels } = canvasPixels(canvas);
      const plaintext = encoder.encode(message);
      const required = HEADER_BYTES + plaintext.length + TAG_BYTES;
      if (required > capacityBytes(pixels)) {
        throw new Error(`Message too long for this image. It needs about ${formatBytes(required)} of encoded capacity, but this image holds about ${formatBytes(capacityBytes(pixels))}. Use a larger image or a shorter message.`);
      }
      const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const cipherLength = plaintext.length + TAG_BYTES;
      const header = makeHeader(salt, iv, cipherLength);
      const key = await deriveKey(password, salt, ['encrypt']);
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: headerAad(VERSION, salt, iv), tagLength: 128 }, key, plaintext));
      writeBytes(pixels, concatBytes(header, ciphertext));
      context.putImageData(pixels, 0, 0);
      const blob = await new Promise((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error('Your browser could not export a PNG. Try a different browser.')), 'image/png'));
      const url = URL.createObjectURL(blob);
      state.originalUrl = URL.createObjectURL(file);
      state.encodedUrl = url;
      state.encodedBlob = blob;
      $('original-preview').src = state.originalUrl;
      $('encoded-preview').src = url;
      $('download-link').href = url;
      $('download-link').download = `${file.name.replace(/\.[^.]+$/, '') || 'image'}-whispmark.png`;
      $('capacity-copy').textContent = `${formatBytes(required)} used including encryption and signature · ${formatBytes(capacityBytes(pixels) - required)} remaining`;
      ui.capacityRow.hidden = false;
      ui.embedResult.hidden = false;
      setFeedback(ui.embedFeedback, 'Message encrypted and hidden in the PNG. Keep the password safe; it cannot be recovered.', 'success');
      ui.embedFeedback.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (error) {
      setFeedback(ui.embedFeedback, error instanceof Error ? error.message : 'Could not encode this image. Check the file and try again.');
    } finally { setLoading(ui.embedButton, false); refreshButtons(); }
  }

  async function decode() {
    clearFeedback(ui.decodeFeedback); clearResult('decode');
    if (!state.decodeFile) { setFeedback(ui.decodeFeedback, 'Choose a PNG image first.'); return; }
    setLoading(ui.decodeButton, true, 'Checking image…');
    try {
      const { pixels, header } = await assertEncodedByApp(state.decodeFile);
      if (!ui.decodePassword.value.length) { setFeedback(ui.decodeFeedback, 'Enter the password used to hide this message.'); return; }
      setLoading(ui.decodeButton, true, 'Checking image & decrypting…');
      let cursor = SIGNATURE.length;
      const version = header[cursor++];
      const salt = header.slice(cursor, cursor + SALT_BYTES); cursor += SALT_BYTES;
      const iv = header.slice(cursor, cursor + IV_BYTES); cursor += IV_BYTES;
      const cipherLength = fromU32(header.slice(cursor, cursor + 4));
      if (version !== VERSION || cipherLength < TAG_BYTES || cipherLength > capacityBytes(pixels) - HEADER_BYTES) {
        throw new Error('This image has a BAYTECH77 signature but its app payload is invalid or damaged.');
      }
      const ciphertext = readBytes(pixels, cipherLength, HEADER_BYTES * 8);
      const key = await deriveKey(ui.decodePassword.value, salt, ['decrypt']);
      let plaintext;
      try {
        plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: headerAad(version, salt, iv), tagLength: 128 }, key, ciphertext);
      } catch {
        throw new Error('Incorrect password.');
      }
      let message;
      try { message = decoder.decode(plaintext); }
      catch { throw new Error('This signed image contains an invalid message payload. It may be damaged.'); }
      $('decoded-message').textContent = message;
      ui.decodeResult.hidden = false;
      setFeedback(ui.decodeFeedback, 'Password verified. Message decrypted successfully.', 'success');
      ui.decodeFeedback.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (error) {
      setFeedback(ui.decodeFeedback, error instanceof Error ? error.message : 'Could not decode this image. Check the file and try again.');
    } finally { setLoading(ui.decodeButton, false); refreshButtons(); }
  }

  function updateChip(chip, file) {
    chip.querySelector('.file-chip-name').textContent = `${file.name} · ${formatBytes(file.size)}`;
    chip.hidden = false;
  }
  async function selectFile(which, file) {
    const isEmbed = which === 'embed';
    const feedback = isEmbed ? ui.embedFeedback : ui.decodeFeedback;
    clearFeedback(feedback); clearResult(which);
    try {
      if (isEmbed) {
        const canvas = await rasterize(file, { downscale: true });
        const { pixels } = canvasPixels(canvas);
        state.embedFile = file;
        updateChip(ui.embedChip, file);
        ui.capacityRow.hidden = false;
        $('capacity-copy').textContent = `${formatBytes(capacityBytes(pixels))} maximum encoded capacity · message size checked before encryption`;
      } else {
        validateImageFile(file);
        await assertEncodedByApp(file);
        state.decodeFile = file;
        updateChip(ui.decodeChip, file);
        showDecodePassword(true);
        setFeedback(ui.decodeFeedback, 'Encoded image detected. Enter the password to reveal the message.', 'success');
      }
    } catch (error) {
      if (isEmbed) { state.embedFile = null; ui.embedChip.hidden = true; ui.capacityRow.hidden = true; }
      else { state.decodeFile = null; ui.decodeChip.hidden = true; showDecodePassword(false); }
      setFeedback(feedback, error instanceof Error ? error.message : 'Could not use this image.');
    }
    refreshButtons();
  }

  /* Stash the freshly encoded PNG so sealed.html can load it without the user
   * re-picking the file. IndexedDB is used because encoded PNGs can exceed the
   * small localStorage quota. */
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

  async function saveHandoff(blob, name) {
    const db = await openHandoffDB();
    const buffer = await blob.arrayBuffer();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDOFF_STORE, 'readwrite');
      tx.objectStore(HANDOFF_STORE).put({ name, type: 'image/png', buffer, createdAt: Date.now() }, HANDOFF_KEY);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function sealOnMe() {
    const blob = state.encodedBlob;
    if (!blob) { setFeedback(ui.embedFeedback, 'Encode an image first, then seal it.', 'error'); return; }
    const name = $('download-link').download || 'whispmark_sealeded.png';
    try {
      await saveHandoff(blob, name);
      location.href = 'sealed.html?from=embed';
    } catch {
      setFeedback(ui.embedFeedback, 'Could not hand this PNG to the seal page. Download it, then open sealed.html and choose the file.', 'error');
    }
  }

  function selectMode(mode) {
    const target = mode === 'decode' ? 'decode' : 'embed';
    for (const item of ui.tabs) {
      const active = item.dataset.mode === target;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', String(active));
    }
    $('embed-panel').hidden = target !== 'embed';
    $('decode-panel').hidden = target !== 'decode';
  }
  function modeFromHash() {
    const hash = location.hash.replace(/^#/, '');
    if (hash === 'decode' || hash === 'decode-panel') return 'decode';
    if (hash === 'embed' || hash === 'embed-panel') return 'embed';
    return null;
  }
  for (const tab of ui.tabs) {
    tab.addEventListener('click', () => {
      const mode = tab.dataset.mode;
      selectMode(mode);
      if (location.hash !== `#${mode}-panel`) history.replaceState(null, '', `#${mode}-panel`);
    });
  }
  const initialMode = modeFromHash();
  if (initialMode) selectMode(initialMode);
  window.addEventListener('hashchange', () => { const mode = modeFromHash(); if (mode) selectMode(mode); });
  ui.embedFile.addEventListener('change', (event) => { const file = event.target.files?.[0]; if (file) selectFile('embed', file); });
  ui.decodeFile.addEventListener('change', (event) => { const file = event.target.files?.[0]; if (file) selectFile('decode', file); });
  for (const [zone, which] of [[ui.embedZone, 'embed'], [ui.decodeZone, 'decode']]) {
    zone.addEventListener('dragover', (event) => { event.preventDefault(); zone.classList.add('dragover'); });
    zone.addEventListener('dragleave', (event) => { if (!zone.contains(event.relatedTarget)) zone.classList.remove('dragover'); });
    zone.addEventListener('drop', (event) => { event.preventDefault(); zone.classList.remove('dragover'); const file = event.dataTransfer?.files?.[0]; if (file) selectFile(which, file); });
  }
  for (const [chip, which, input] of [[ui.embedChip, 'embed', ui.embedFile], [ui.decodeChip, 'decode', ui.decodeFile]]) {
    chip.querySelector('.remove-file').addEventListener('click', (event) => {
      event.preventDefault(); event.stopPropagation();
      if (which === 'embed') { state.embedFile = null; chip.hidden = true; ui.capacityRow.hidden = true; clearResult('embed'); clearFeedback(ui.embedFeedback); }
      else { state.decodeFile = null; chip.hidden = true; clearResult('decode'); clearFeedback(ui.decodeFeedback); showDecodePassword(false); }
      input.value = ''; refreshButtons();
    });
  }
  ui.message.addEventListener('input', () => {
    const length = ui.message.value.length;
    $('message-counter').textContent = `${length.toLocaleString()} ${length === 1 ? 'character' : 'characters'}`;
    $('message-counter').classList.toggle('near-limit', length > 900_000);
    clearFeedback(ui.embedFeedback); clearResult('embed'); refreshButtons();
  });
  for (const input of [ui.embedPassword, ui.decodePassword]) input.addEventListener('input', () => { clearFeedback(input === ui.embedPassword ? ui.embedFeedback : ui.decodeFeedback); refreshButtons(); });
  ui.embedButton.dataset.idleLabel = 'Encrypt & hide message';
  ui.decodeButton.dataset.idleLabel = 'Decrypt & reveal message';
  ui.embedButton.addEventListener('click', embed);
  ui.decodeButton.addEventListener('click', decode);
  ui.sealButton?.addEventListener('click', sealOnMe);
  document.querySelectorAll('.reveal-password').forEach((button) => {
    button.addEventListener('click', () => {
      const input = $(button.dataset.target);
      const show = input.type === 'password'; input.type = show ? 'text' : 'password';
      button.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    });
  });
  $('copy-message').addEventListener('click', async () => {
    const button = $('copy-message');
    try {
      await navigator.clipboard.writeText($('decoded-message').textContent);
      button.lastChild.textContent = ' Copied';
      setTimeout(() => { button.lastChild.textContent = ' Copy'; }, 1400);
    } catch { setFeedback(ui.decodeFeedback, 'Clipboard access is unavailable. Select and copy the message manually.', 'error'); }
  });
  window.addEventListener('beforeunload', () => { if (state.originalUrl) URL.revokeObjectURL(state.originalUrl); if (state.encodedUrl) URL.revokeObjectURL(state.encodedUrl); });
})();
