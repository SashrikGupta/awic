# AWIC: WhatsApp AI bot

One Node.js process: Baileys (WhatsApp) + LangGraph/LangChain (Gemini) + SQLite + a password-protected web page. Mention **@awic bot** in an enabled chat and it answers using the recent chat as context.

Everything you tune lives in the database and is edited on the web page: API keys, model, system prompt, trigger words, LangSmith tracing, image generation, limits and schedules. `.env` is optional and only holds deployment settings.

## Run locally (no Docker)

```bash
npm install
npm start                 # or: npm run dev  (restarts on file changes)
```

1. Open http://localhost:3000 and log in with password **19092004**.
2. **Dashboard**: scan the QR with WhatsApp → Settings → Linked devices → Link a device. The QR is also printed in the terminal.
3. **Settings → AI model**: paste your Gemini API key from https://aistudio.google.com. Use a project with **no billing linked**. Optionally edit the system prompt.
4. **Chats**: turn on **⭐ You (self-chat)**. Groups show up after connecting; you can also press "Sync groups" or join one from an invite link.
5. On your phone, message yourself: `@awic bot what's a good name for a cat?`

> The project sits inside OneDrive. OneDrive syncing the live SQLite/WhatsApp files can cause "file busy" errors. If you see them, set `DATA_DIR` in `.env` to a folder outside OneDrive (e.g. `C:/awic-data`).

## Run locally with Docker

```bash
docker compose up --build      # first time, in the foreground, to see the QR
docker compose up -d           # afterwards
docker compose logs -f bot
```

The page is at http://localhost:3000 (bound to 127.0.0.1 only). All state lives in `./data`, so rebuilding never loses the WhatsApp login. **Never run `npm start` and the container at the same time:** one WhatsApp login can only run once.

## How the bot behaves

| You do | Bot does |
| --- | --- |
| `@awic bot <question>` (or `@awicbot`, `@awic`), anywhere in a message | Answers, quoting your message, using the last 25 messages as context |
| Reply to a bot message | Treated as a follow-up (can be switched off in Settings) |
| Photo with caption `@awic what is this?`, or `@awic …` replying to a photo | Gemini looks at the photo |
| `@awic bot imagine a cat surfing` (image provider on) | Generates and sends an image |
| A schedule fires | **AI prompt**: runs the prompt and posts the answer. **Fixed message**: sends the text as-is |

- **Deny by default.** Nothing is stored or answered in a chat until you enable it. In **Owner only** mode, only your own messages trigger it; **Everyone** lets anyone in the chat use it.
- Every bot message starts with 🤖, which is also how the bot ignores its own messages.
- Triggers older than 5 minutes are ignored, so backlog after a restart never fires.
- Limits: 30 s per-user cooldown, 50 calls per chat per day, 200 calls per day overall, and one AI call at a time. All of these are editable.
- Text and photos are stored, kept for 30 days. Video, audio, documents and stickers are recorded only as placeholders like `[video]`.

## Per-chat settings

On the **Chats** tab, click a chat's name (or **⚙ Settings**) to give that group its own:

| Setting | Empty means |
| --- | --- |
| **Trigger words**, e.g. `@jarvis, hey jarvis` (they replace the global ones in that chat) | The global trigger words from Settings |
| **System prompt**: personality, language, rules for that chat | The global system prompt |
| **Who can trigger it**: Owner only / Everyone | — |
| **AI calls per day** | — |

The chat's prompt also applies to schedules that post into it and to Playground runs aimed at it. Chats with their own trigger or prompt show a ⚡ / 🧠 badge in the list. "Use global trigger + prompt" clears both.

## LangSmith tracing

Settings → LangSmith tracing: paste the API key, set a project name, turn **Tracing on**. Every agent run (`route → context → chat` or `route → image`) shows up as a trace. No restart is needed.

## Image generation

Settings → Image generation → Provider:
- **cloudflare** (recommended): Workers AI. Paste your **account ID** and an **API token** with "Workers AI - Read" and "Workers AI - Edit" (Cloudflare dashboard → AI → Workers AI → "Use REST API" shows both). The free plan gives 10,000 Neurons a day, reset at 05:30 IST: about 57 images/day with `@cf/black-forest-labs/flux-1-schnell` (default), about 95 with `@cf/black-forest-labs/flux-2-klein-4b`. Past the allowance, requests fail until the reset and the bot says it hit the free limit.
- **pollinations**: get a key at https://enter.pollinations.ai and paste it in. Model `flux` by default. Your balance is on that dashboard.
- **gemini**: uses your Gemini key with `gemini-2.5-flash-image`. The free tier may have zero image quota.

Ask in plain words: `@awic make an image of …`, `@awic give a diagram of this` (as a reply to a photo: Gemini describes the photo for the image model), or the short forms `@awic draw …` / `@awic imagine …` / `@awic /img …`. Questions *about* a photo ("what is in this image") get a text answer. Image models are poor at readable text, so diagrams come out approximate.

## Resource guard (≤ 50% of the e2-micro free tier)

| Resource | Limit | What happens |
| --- | --- | --- |
| `data/` (db, photos, images, login) | **2 GB hard ceiling**; the setting cannot go higher | At 90% the oldest generated images, then the oldest messages and photos, are deleted down to 75%. New photos and images are refused if they would cross the limit |
| VM disk | 50% | Same cleanup, plus hourly and daily host-side Docker/apt/journal pruning from `startup.sh` |
| Memory | 512 MB container hard cap, no swap; 256 MB JS heap | At 80% caches are cleared; at 95% the bot restarts cleanly and Docker brings it back |

Every cleanup or memory event shows on the Dashboard, goes to your WhatsApp self-chat (if it's enabled) and is logged.

## Deploy to GCP (free e2-micro)

Prereqs: `gcloud` and `terraform` installed. Create a GCP project for the VM and link billing to it (Compute Engine requires this even on the free tier). Keep the Gemini project separate and unbilled.

```bash
gcloud auth login && gcloud auth application-default login
cd infra/terraform
cp terraform.tfvars.example terraform.tfvars   # set project_id (and billing_account_id for the ₹100 alert)
terraform init
terraform plan                                 # check: 1 × e2-micro, 30 GB pd-standard, US free region
terraform apply
# wait ~3 min for startup.sh (Docker install), then from the repo root:
docker compose down                            # stop the local bot: one login can't run twice
ZONE=us-central1-a scripts/deploy.sh --with-data   # ships code + data/ (WhatsApp login) + .env
```

Open the page through the tunnel:

```bash
gcloud compute ssh awic --zone us-central1-a --tunnel-through-iap -- -N -L 3000:localhost:3000
# then http://localhost:3000
```

Later code-only deploys: `scripts/deploy.sh` (no flag). Logs: `gcloud compute ssh awic --zone us-central1-a --tunnel-through-iap -- 'cd ~/awic && sudo docker compose logs -f'`.

On Windows, run `deploy.sh` from Git Bash.

## Tests

```bash
npm test
```

## Layout

```
src/
  index.js            boot + graceful shutdown
  config.js           deployment env (.env optional)
  settings.js         DB-backed settings schema (keys, prompts, limits)
  db.js               SQLite + migrations
  guard.js            disk / memory guard + notifications
  repos/              chats, messages, aiCalls, schedules
  whatsapp/           socket, handler (pipeline), extract, trigger, send, groups
  agent/              runAgent (gating), graph (LangGraph), llm (Gemini via LangChain), image, tracing, prompt
  cron/               scheduler (your schedules), maintenance (retention, vacuum)
  media/photos.js     photo download
  web/                express server, auth, public/ (index.html, app.js, styles.css)
infra/terraform/      e2-micro VM, IAP SSH firewall, optional budget
scripts/deploy.sh
```
