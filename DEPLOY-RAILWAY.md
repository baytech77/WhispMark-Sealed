# Deploying whispmark_sealed on Railway

This project is a pure static site: plain HTML, CSS and vanilla JS. There is no bundler, no
framework and no build output directory. The only JS dependency, the Meta Earth SDK, is vendored
at `vendor/meta-earth-js-sdk/dist/index.js` and loaded with a native ES module `import()`.

Railway has no dedicated "static site" service type, so this repo ships with a tiny zero-dependency
Node static server plus Railway config. Nothing in `index.html`, `landing.html`, `app.html`,
`sealed.html`, `app.js`, `sealed.js`, `sealed-contract.js` or the CSS was changed.

## Files added for Railway

| File | Purpose |
| --- | --- |
| `server.js` | ~130 line static file server, no npm dependencies. Serves the repo root, maps `/` to `index.html`, falls back to `foo.html` for `/foo`, sends correct MIME types (ES modules need `text/javascript`), ETag/304, `GET`/`HEAD` only, `/healthz` for Railway's healthcheck, and blocks `.git`, `.env`, `node_modules`. Honors `$PORT`. |
| `package.json` | Declares `npm start` -> `node server.js` and `engines.node >= 20`, so nixpacks detects Node. No dependencies, so `npm install` is a no-op. |
| `railway.json` | nixpacks builder, `startCommand`, `healthcheckPath: /healthz`, `ON_FAILURE` restarts, 1 replica. |
| `.railwayignore` | Keeps `.git`, `node_modules`, env files and logs out of the uploaded context. |

No environment variables, no secrets, no build arguments are required. The ME Network SDK runs
client-side, and the private key the user imports stays in the browser tab.

## Deploy from the GitHub repo (recommended)

1. Push this tree to `baytech77/whispmark_sealed` (private).
2. Railway dashboard -> New Project -> Deploy from GitHub repo -> pick `whispmark_sealed`.
   Authorize the Railway GitHub app for that single private repo if prompted.
3. Railway auto-detects Node from `package.json` and `railway.json` supplies the start command.
   First build takes about a minute; the deploy is done when the healthcheck on `/healthz` passes.
4. Settings -> Networking -> Generate Domain to get the public `*.up.railway.app` URL.
5. Optional: Settings -> Networking -> Custom Domain, then add the CNAME Railway prints at the
   domain registrar.

## Deploy from this folder without GitHub (CLI)

```bash
npm i -g @railway/cli
railway login
railway init          # create a new empty project
railway up            # uploads this folder and builds it
railway domain        # prints the public URL
```

## Cost notes

Railway's free trial gives a one-time credit; after that a paid plan (Hobby, roughly $5/month
including usage credit) is required to keep a service running. A static site like this one idles
at almost zero CPU and RAM, so usage stays far below the included credit. Nothing in this repo
creates a paid resource on its own (no database, no volume, no cron).

## Local run

```bash
npm start          # http://localhost:8080
PORT=3000 npm start
```

## Verify after deploy

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://<your-domain>/healthz        # 200
curl -s https://<your-domain>/ | grep -o '<title>[^<]*</title>'                # Whispmark title
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://<your-domain>/sealed.js
# must be 200 text/javascript - otherwise the ES module import on sealed.html will not run
```

## Notes

- `CHECKSUMS.txt` in the repo is stale (it predates the current files) and is shipped untouched.
- The vendored SDK bundle is ~10.6 MB. Railway serves it fine; keep `Cache-Control` caching on for
  non-HTML assets (already done in `server.js`). If you later switch to a CDN, exclude it from
  rebuilds.
- Everything stays same-origin, so no CORS config is needed.
