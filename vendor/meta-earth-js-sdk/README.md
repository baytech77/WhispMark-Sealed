# meta-earth-js-sdk (vendored)

Prebuilt copy of the Meta Earth JS SDK, used by `sealed.js` for the Whispmark Sealed
flow (EVM contract deploy / execute / query on ME Network).

- Source repo: https://github.com/openmetaearth/meta-earth-js-sdk
- npm package: `meta-earth-js-sdk` (1.0.0)
- Included files: `dist/index.js` (single-file ESM bundle, dependencies inlined, ~10.6 MB),
  `dist/index.d.ts`, this `package.json`

## How the app loads it

`sealed.js` uses a native dynamic import, no build step and no CDN:

```js
const { sdk } = await import('./vendor/meta-earth-js-sdk/dist/index.js');
await sdk.initialize();
```

The module exports both a shared `sdk` singleton and `MetaEarthSDK` for an isolated
instance. `sdk.initialize()` must run before any other call. Network defaults to
`testnet` (chain 400, `mechain_400-1`).

## Notes

- The bundle inlines its runtime dependencies (@cosmjs, ethers, protobuf, node
  polyfills), so this directory does not need `npm install`. The manifest here is
  rewritten for standalone resolution: `main`/`module`/`exports` point at the files
  that actually exist, and `type: module` is set so Node and bundlers read it as ESM.
  The upstream manifest pointed `main` at `dist/index.umd.cjs`, which is not shipped.
- `dist/index.d.ts` is kept for reference only. It re-exports from `./sdk`, `./types`
  and `./api` declaration files that are not part of the prebuilt bundle, so type
  resolution from this copy is incomplete.
- To refresh: build the upstream repo (`pnpm i && pnpm build`) and copy
  `dist/index.js` + `dist/index.d.ts` here, then re-run the check below.

## Verify

From the project root, with the site served over HTTP (module imports need a server):

```bash
node -e "import('./vendor/meta-earth-js-sdk/dist/index.js').then(async m=>{await m.sdk.initialize();const s=await m.sdk.wallet.getNetworkStatus('hub');console.log(s.result.node_info.network, s.result.sync_info.latest_block_height)})"
```

Expected: `mechain_400-1 <block height>`.
