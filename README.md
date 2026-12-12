# SupernoteGPT Relay Suite (No Screen Mirroring)

Send handwritten questions from a **Supernote Manta** to **ChatGPT Web** over an authenticated **Cloudflare Worker + Durable Object** relay. No screen mirroring or OpenAI API key needed.

## What's Inside

1. `cloudflare-relay/` — Free-tier Cloudflare Worker + SQLite-backed Durable Object (`RelayRoom`) using the WebSocket Hibernation API.
2. `userscript/supernote-gpt-relay.user.js` — Receives page images and renders optional annotations in the browser. Dry run only previews the capture.
3. `supernote-plugin/` — React Native (`sn-plugin-lib`) Supernote plugin with:
   - **Send to GPT** in the NOTE lasso toolbar; saves and exports only when tapped
   - Full-page PNG and a crop of the selected handwriting
   - Brief Android toast for the relay result; no plugin modal

---

## Step 1 — Deploy the Cloudflare Relay (~2 min, \$0/mo)

```bash
nix develop path:. # from the directory containing this README and flake.nix
cd cloudflare-relay
npm ci
npx wrangler login
npx wrangler secret put RELAY_TOKEN
# Paste a long random secret (e.g. from `openssl rand -hex 24`)
npx wrangler deploy
```

Note your deployed URL: `https://supernote-gpt-relay.<your-subdomain>.workers.dev`.

Quick sanity test:
```bash
curl https://supernote-gpt-relay.<your-subdomain>.workers.dev/health
```

---

## Step 2 — Install the Userscript on iPad or Laptop

1. Install `userscript/supernote-gpt-relay.user.js` in Tampermonkey. The script polls the relay via the userscript manager's HTTP API — ChatGPT's CSP blocks direct WebSockets in Chromium/Firefox — so allow `workers.dev` if prompted. In Brave, also enable **Allow User Scripts** for the manager (Extensions → details).
2. Open `https://chatgpt.com/`.
3. Tap the floating **Manta** pill → enter:
   - **Relay URL:** `https://supernote-gpt-relay.<your-subdomain>.workers.dev`
   - **Room ID:** `manta-main`
   - **Secret Token:** the exact `RELAY_TOKEN` you set in Step 1.
4. Tap **Connect** — the pill turns green (`Manta: Live`).

You can test Milestone 1 immediately before installing the plugin:
```bash
curl -X POST "https://supernote-gpt-relay.<your-subdomain>.workers.dev/send?room=manta-main" \
  -H "Authorization: Bearer YOUR_RELAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"type":"ask","pageNum":1,"noteName":"Test.note","prompt":"Test connection","pagePngBase64":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK3cAAAAASUVORK5CYII="}'
```

---

## Step 3 — Build & Install the Supernote Plugin

1. With Python 3 installed, build from this directory: `nix develop path:. --command bash -c 'cd supernote-plugin && npm ci && npm run build'`. The package is `supernote-plugin/build/outputs/supernote-gpt-plugin.snplg`.
2. Copy `supernote-plugin/supernote-gpt-config.example.json` to `supernote-gpt-config.json` and fill in `relayUrl`, `room`, and `token`. Upload it directly to `/MyStyle/supernote-gpt-config.json` on your Manta. The filled-in file is private; Git ignores it and only tracks the example.
3. Install the `.snplg` via **Settings → Apps → Plugins → Add Plugin**.
4. Open a Note, select handwriting with the lasso, then tap **Send to GPT**. A brief toast reports the relay result. Check **Latest capture** for the image preview and **Send history** for the latest 30 attempts in that tab. Enable **Dry run** to check without submitting to ChatGPT.

For a whole-page question, tap **Attach Page** in the NOTE toolbar (no lasso needed). It stages just the current page, not the queued pages, and never clicks Send. Add your question if needed, then use ChatGPT’s Send button. Lasso **Send to GPT** still submits automatically.

**Manta pill → Offer note marks** is on by default and saves immediately. It attaches the one-message instructions as a `.txt` file so they don't fill the chat bubble. Once ChatGPT finishes, open **Manta → Latest capture → Annotated page**: red for corrections, amber for hints, green for essential correct steps. Callouts avoid one another and connect to the handwriting with arrows. Drag to reposition a label, or click it (or the numbered button below the preview) to insert a reference into the draft without sending. Turn the switch off to use either button without the instruction file. Dry run stages and submits nothing.

**Include edited pages** is optional. Open the plugin's settings and use the switch for the current session, or set `"includeEditedPages": true` in the Manta config. The first lasso send records a baseline for that notebook. Later sends compare saved page elements and queue up to six changed pages from the same notebook alongside the lasso capture; remaining changes are considered on the next send. Baselines reset when the plugin process restarts. No capture or scan runs on ordinary writing or page turns. Keep the browser connected while sending.

### Verify an edited-page send

1. Enable **Include edited pages**, connect the browser, and do one lasso send to establish a baseline.
2. Edit a different page in the same notebook, return to the original page, and do another lasso send. **Send history** should list the full page, the question crop, and the edited page. Dry run will keep the edited page in the browser queue instead of submitting it.
3. The Manta toast reports scan and context export/upload time. **Send history** reports the separate wait for ChatGPT's attachments. On large notebooks, the scan can still take time; turn off **Include edited pages** for the quickest lasso send.

### Delivery and recovery (v2.13.0)

Deploy the Worker first, then update the userscript and reload ChatGPT. HTTP 202 means the relay accepted a capture. It does not confirm a browser attachment. Polling clients opt into acknowledged delivery. The browser decodes and stages the capture before acknowledging, retries lost confirmations, and processes uploads one at a time. Retried or delayed (over 15 seconds in queue) questions require manual Send. Older clients and WebSockets still use best-effort delivery.

The room buffers up to five captures plus eight edited context pages, with a shared size limit and three-minute expiry. Full queues return 429. Images and recent diagnostics stay in memory: a room restart can discard pending transfers, and reloading the tab clears staged items. Keep the tab open until **Attached** or **Submitted** appears. Use **Manta → Relay log → Copy log** for browser events. Authenticated `GET /events?room=manta-main` returns recent relay events keyed by delivery ID. Pass the bearer token in the Authorization header.

After installing the Worker dependencies, run `nix develop path:. --command node --test tests/*.test.cjs` for the regression suite. The explicit `path:.` also works with Nix versions that cannot read SHA-256 Git repositories.

## Native annotations (not enabled)

Annotations stay in the browser. The dormant relay reply endpoints can be used for a future opt-in Manta return path. Native insertion needs a scratch-note check for SDK element format, coordinates, refresh, and preservation of existing ink before enabling.
