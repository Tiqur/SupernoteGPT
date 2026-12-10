# SupernoteGPT Relay Suite (No Screen Mirroring)

Send handwritten questions from a **Supernote Manta** to **ChatGPT Web** over an authenticated **Cloudflare Worker + Durable Object** relay. No screen mirroring or OpenAI API key needed.

## What's Inside

1. `cloudflare-relay/` — Free-tier Cloudflare Worker + SQLite-backed Durable Object (`RelayRoom`) using the WebSocket Hibernation API.
2. `userscript/supernote-gpt-relay.user.js` — Receives page images, attaches them to ChatGPT, and clicks Send unless Dry run is enabled.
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

1. Install `userscript/supernote-gpt-relay.user.js` in Tampermonkey. Firefox uses the userscript manager's HTTP API to reach the relay; allow `workers.dev` if prompted.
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

To attach just the current page, tap **Attach Page** in the NOTE toolbar (no lasso needed). With the browser connected and Dry run off, the current page is added to the open ChatGPT draft without adding text, attaching queued pages, or clicking Send. You decide when to submit it.

**Include edited pages** is optional. Open the plugin's settings and use the switch for the current session, or set `"includeEditedPages": true` in the Manta config. The first lasso send records a baseline for that notebook. Later sends compare saved page elements and queue up to six changed pages from the same notebook alongside the lasso capture; remaining changes are considered on the next send. Baselines reset when the plugin process restarts. No capture or scan runs on ordinary writing or page turns. Keep the browser connected while sending.

### Verify an edited-page send

1. Enable **Include edited pages**, connect the browser, and do one lasso send to establish a baseline.
2. Edit a different page in the same notebook, return to the original page, and do another lasso send. **Send history** should list the full page, the question crop, and the edited page. Dry run will keep the edited page in the browser queue instead of submitting it.
3. The Manta toast reports scan and context export/upload time. **Send history** reports the separate wait for ChatGPT's attachments. On large notebooks, the scan can still take time; turn off **Include edited pages** for the quickest lasso send.

Run the local polling regression test with `nix develop path:. --command node --test tests/relay-poll.test.cjs`. The explicit `path:.` also works with Nix versions that cannot read SHA-256 Git repositories.

## Future idea: a two-way notebook

Imagine lassoing a solution and getting a reply back **on the Manta**: a note beside the mistake, a highlight over the exact step, or a new practice problem rendered in LaTeX. A stretch goal is a reply that appears line by line in a handwriting style, like a Harry Potter notebook.

The relay is a starting point, not a finished return channel. WebSockets are duplex, but today the Manta uploads over HTTPS and the browser receives via WebSocket or HTTP polling. To send replies back, the browser would capture the assistant response for the specific submitted turn, post it with the capture ID, and the Manta would fetch it over HTTPS. Start with a finished reply and a preview opened on demand. Then try rendered equations and reviewable annotations on a scratch page or separate layer, leaving the original ink unchanged. The SDK exposes note/page creation and element insertion, but supported element formats, coordinate alignment, and live refresh need device verification.

Typeset math is easier to validate than handwriting-style rendering. If streaming works, update by line or equation rather than by token: partial LaTeX is hard to render and frequent updates could flicker or interrupt writing on E Ink. Keep all of this opt-in and don't write into the notebook without confirmation.
