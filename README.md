# AWIC: WhatsApp AI bot

One Node.js process: Baileys (WhatsApp) + LangGraph/LangChain (Gemini) + SQLite + a password-protected web page. Mention **@awic bot** in an enabled chat and it answers using the recent chat as context.

Everything you tune lives in the database and is edited on the web page: API keys, model, system prompt, trigger words, LangSmith tracing, image generation, limits and schedules. `.env` is optional and only holds deployment settings.

The web page is built like a phone app (Home · Chats · Learned · Try it · Settings, with Settings split into category pages, each with its own API keys). The same page runs inside the Android app in `android/` (see [Phone app](#phone-app-android)).

> **New machine?** [SETUP.md](SETUP.md) covers running it with or without Docker, connecting to and monitoring the Oracle VM, pulling the live database, and which files to carry over (none of the API keys: they live in the VM's database).

## Run locally (no Docker)

```bash
npm install
npm start                 # or: npm run dev  (restarts on file changes)
```

1. Open http://localhost:3000 and log in with password **19092004**.
2. **Home**: scan the QR with WhatsApp → Settings → Linked devices → Link a device. The QR is also printed in the terminal.
3. **Settings → Text model → Add a key**: paste your Gemini API key from https://aistudio.google.com. Use a project with **no billing linked**. Optionally edit the system prompt.
4. **Chats**: open **⭐ You (self-chat)** and turn on **Bot active here**. Groups show up after connecting; you can also tap ⟳ to sync them or ＋ to join one from an invite link.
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
| `@awic make this photo a cartoon` on/replying to a photo, or `@awic put person C from people at location 2` | Edits the photo or uses the chat's reference library (image-to-image) |
| `@awic remember that standup is at 10:30` / `@awic forget note 3` | Saves / deletes a long-term note for that chat |
| `@server_room spin down agent` / `spin up agent` / `status` (owner only) | Kill switch: while down the bot answers nothing anywhere, messages are still stored |
| A schedule fires | **AI prompt**: runs the prompt and posts the answer. **Fixed message**: sends the text as-is. Either can go out as a voice note |
| Send a voice note replying to the bot, or reply to a voice note with `@awic …` (voice notes on) | Listens to it once and **always answers with a voice note** |
| `@awic bol ke batao …` / "voice note bhejo" (voice notes on) | Answers by voice; otherwise it stays in text |
| Send stickers in an enabled chat (sticker learning on) | Saves each new sticker and learns what it means; the bot may reply with one when it fits perfectly (sticker replies on) |

- **Deny by default.** Nothing is stored or answered in a chat until you enable it. In **Owner only** mode, only your own messages trigger it; **Everyone** lets anyone in the chat use it.
- Every bot message starts with 🤖, which is also how the bot ignores its own messages.
- Triggers older than 5 minutes are ignored, so backlog after a restart never fires.
- Limits: 30 s per-user cooldown, 100 calls per chat per day, 200 calls per day overall, 50 text-to-image and 25 image-to-image per day (UTC day, matching Cloudflare's reset), at most 3 tool calls and 2 images per message, and one AI call at a time. Prompts are cut at 2,000 characters. "Too fast" / "limit reached" notices are sent at most once per window and at most 20 a day per chat, so spam can't make the bot spam back. All limits are editable, each within a fixed safe range.
- Text and photos are stored, kept for 30 days. Video, audio and documents are recorded only as placeholders like `[video]` or `[voice note]`. A voice note is downloaded only when it is part of a trigger, heard once, and deleted; history keeps `[voice note]`. Learned stickers show as `[sticker: meaning]`. No media bytes ever go into history or summaries.

## Features (each has its own switch, all off by default)

Home → **Features**, or Settings → Features. Turn one on, test it in your self-chat, then the next.

| Switch | What it does | Needs |
| --- | --- | --- |
| Self-learning summary | When a chat has more history than fits in the recent window, the older part is folded into a running summary (one background AI call) that the bot reads before every answer. View, edit, rebuild, download (`.md`) or clear it under Chats → a chat → Memory | Gemini key |
| Learn stickers | New stickers sent in an enabled chat are saved (`data/stickers/`) and one vision call learns their meaning. Known stickers just count their uses. At most 20 new ones a day, 60 per chat (least-used dropped) | Gemini key |
| Reply with stickers | The bot may add **one** sticker to a reply, only when it rates the fit 9/10 or more, at most 2 per chat per hour, never from schedules. Learned stickers plus the starter pack (Learned → Make starter stickers: 12 original reaction stickers drawn with your image provider) | Stickers |
| Voice notes | ElevenLabs text-to-speech (`eleven_v3` by default, with emotion tags like `[laughs]`; `eleven_v4` and `eleven_multilingual_v2` selectable). The bot speaks only when asked or when it clearly fits, and always when triggered by a voice note. 500 characters a day by default (the free plan is about 10,000 a month). Pick a voice and test it in Settings → Voice notes | ElevenLabs key |
| Groq backup | When every Gemini key fails (limit, outage, bad key), Groq `openai/gpt-oss-120b` answers instead. Reads text only: images and audio become a note | Groq key |
| OpenRouter backup | The last layer, after Groq. Default `nvidia/nemotron-3.5-super-vl:free` | OpenRouter key |

## API keys

Settings → **API keys** lists every provider; each category page (Text model, Backup models, Voice notes, Images) also shows its own keys. Add as many keys per provider as you like (up to 20), test each with a free call, rename, reorder, switch off or delete them.

- A call starts with the key that worked last. On a rate limit, quota, bad key, timeout or server error it moves to the next key, and stops after **one full round**. A safety block never moves on (every key would fail the same way).
- Then the chat reply falls back: Gemini keys → Groq keys (if on) → OpenRouter keys (if on) → an error notice. Try it shows 🛟 and the model when a backup answered.
- Gemini's free limits are per Google Cloud project, so extra Gemini keys only add capacity if they come from different projects.
- `node src/tools/importKeys.js <file>` adds every `*KEY*` line of an env file to the matching pool (run it inside the container on the VM).

## Per-chat settings

On the **Chats** tab, tap a chat to give it its own:

| Setting | Empty means |
| --- | --- |
| **Trigger words**, e.g. `@jarvis, hey jarvis` (they replace the global ones in that chat) | The global trigger words from Settings |
| **System prompt**: personality, language, rules for that chat | The global system prompt |
| **Who can trigger it**: Owner only / Everyone | — |
| **AI calls per day** | — |

The chat's prompt also applies to schedules that post into it and to Try it runs aimed at it. Empty fields mean the global value. The same page links to the chat's memory, stickers, reference images and stored messages (where you can also send a message as the bot), and can delete its stored messages.

## How the agent thinks

One AI call per message (the orchestrator) gets these layers of context:

1. **Instructions**: the chat's system prompt (or the global one) plus the tool rules
2. **Long-term memory**: that chat's notes, at most 1,500 tokens
3. **Summary of earlier chat** (self-learning summary on)
4. **Reference library index**: names and descriptions of the chat's images (the images themselves are not sent to Gemini)
5. **Stickers it may use** (sticker replies on): up to 25, most-used first
6. **Short-term memory**: the last 25 messages
7. **The current message**, with the attached or quoted photo or voice note

It then answers in text or calls tools: `generate_image` (text-to-image, flux-1-schnell), `edit_image` (image-to-image, flux-2-klein-4b, up to 4 inputs: the photo and/or library images), `update_memory` (offered only when the message explicitly asks to remember or forget something), `reply_with_voice` and `send_sticker` (when those features are on). A message that starts with an image word (`imagine …`) in a chat with no library and no photo skips Gemini and goes straight to the image model.

### Reference library (per chat, owner only)

Chats → a chat → **Reference images**: upload up to **3** images per chat, each with a **name** and a **description** (the bot chooses images by their text alone, so describe exactly what is in each). Make a collage, label every tile, and list the labels in the description, e.g. `A = Rahul (beard, glasses), B = Priya …`. The page shrinks uploads to 1024 px. Images can be renamed, re-described, replaced or deleted. The 4th input slot is kept for the photo in a message. A labelled collage is split into one tile per subject when it is uploaded: Gemini finds each label once, and the page shows the tiles with a **✂ Split tiles** button to redo it. The bot then sends klein only the subjects a picture needs (`org_people:Devam Patel`, max 4), opens the prompt with "a brand-new illustration with exactly N characters" (otherwise klein copies the first input), and switches a text-to-image call to image-to-image when the message names someone in the library. Replying to one of the bot's pictures edits it only when you ask to change it. Each image call's inputs and final prompt appear under "details" in Health → Recent AI calls.

### Long-term memory

Notes are added only when someone explicitly asks ("remember …", "don't forget …", "yaad rakhna …") and removed on "forget …". There are at most 1,500 tokens per chat; when it is full, the bot asks for something to be forgotten first. Chats → a chat → **Memory** shows the notes and who added them, lets you add or delete notes, and holds the running summary.

### Kill switch

`@server_room spin down agent`, sent by you (the owner) in any known chat, stops every AI answer: triggers, replies, AI schedules and the Playground. `@server_room spin up agent` brings it back, and `@server_room status` reports the state. Messages are still stored while it is down, fixed-message schedules still send, and the state survives restarts. Anyone else's `@server_room` is ignored. The same switch is on Home (**Answering**).

## LangSmith tracing

Settings → Tracing: paste the API key, set a project name, turn **Tracing on**. Every agent run (`route → context → orchestrator → tools`, or `route → tools` for `imagine …`) shows up as a trace. No restart is needed.

## Image generation

Settings → Images → Provider (the keys are on the same page):
- **cloudflare** (recommended): Workers AI. Add your **account ID** and an **API token** with "Workers AI - Read" and "Workers AI - Edit" (Cloudflare dashboard → AI → Workers AI → "Use REST API" shows both). The free plan gives 10,000 Neurons a day, reset at 05:30 IST: about 57 images/day with `@cf/black-forest-labs/flux-1-schnell` (default), about 95 with `@cf/black-forest-labs/flux-2-klein-4b`. On the **Workers Free** plan, requests past the allowance fail until the reset and the bot says it hit the free limit. On **Workers Paid** they are billed instead, so stay on Free. The bot also stops on its own at **Images per day** (`IMAGE_DAILY_CAP`, default 50, counted on the UTC day), which keeps flux-1-schnell inside the free allowance.
- **pollinations**: get a key at https://enter.pollinations.ai and paste it in. Model `flux` by default. Your balance is on that dashboard.
- **gemini**: uses your Gemini key with `gemini-2.5-flash-image`. The free tier may have zero image quota.

**Image-to-image** (photo edits and the reference library) always uses Cloudflare with **Image-to-image model** (`@cf/black-forest-labs/flux-2-klein-4b`, max 4 input images). It has its own cap, **Image-to-image per day** (`EDIT_DAILY_CAP`, default 25, about 190 Neurons each with 4 inputs). If both models share one Cloudflare account, keep the two caps low enough together for the free 10,000 Neurons, or add a second free account under "Cloudflare (image editing) keys" to give image-to-image its own allowance. When Cloudflare's safety filter flags an image, the bot says so and asks for a rewording.

Ask in plain words: `@awic make an image of …`, `@awic give a diagram of this` (as a reply to a photo: Gemini describes the photo for the image model), or the short forms `@awic draw …` / `@awic imagine …` / `@awic /img …`. Questions *about* a photo ("what is in this image") get a text answer. Image models are poor at readable text, so diagrams come out approximate.

## Resource guard

| Resource | Limit | What happens |
| --- | --- | --- |
| `data/` (db, photos, images, login) | **2 GB hard ceiling**; the setting cannot go higher | At 90% the oldest generated images, then the oldest messages and photos, are deleted down to 75%. New photos and images are refused if they would cross the limit |
| VM disk | 50% | Same cleanup (only when `data/` is a real share of the disk), plus hourly and daily host-side Docker/apt/journal pruning (from `cloud-init.sh` on Oracle, `startup.sh` on GCP) |
| Memory | 512 MB container hard cap, no swap; 256 MB JS heap | At 80% caches are cleared; at 95% the bot restarts cleanly and Docker brings it back |

Every cleanup or memory event shows on Health, goes to your WhatsApp self-chat (if it's enabled) and is logged. Learned stickers count toward `data/` but are never cleaned up; they are limited by count instead.

## Phone app (Android)

`android/` is a small native app (about 250 KB, Android 8+) that shows this same web page full-screen, with haptics, the Android back button, photo uploads and downloads. It opens **its own SSH tunnel** (phone `127.0.0.1:38080` → VM `localhost:3000`, using [JSch](https://github.com/mwiede/jsch)), so no other app is needed and the page is never exposed to the internet.

- **Its key:** on first launch the app makes an ECDSA key pair. The private half stays in the app's private storage and is never backed up (`allowBackup=false`).
- **The server:** it checks the VM against the host key fingerprints baked in at build time. Without those, it trusts the first server it sees and remembers it.
- **Staying connected:** it reconnects by itself when the network changes or the link drops. It closes the tunnel after 5 minutes in the background.

1. Copy `android/local.env.example` to `android/local.env` (git-ignored) and fill in the VM IP and its host key fingerprints. Without it the app asks for the server address on first launch.
2. Build it: `bash android/build.sh`.
   - **Needs:** JDK 17+, curl, and the Android SDK with `build-tools;35.0.0` and `platforms;android-35`. Set `ANDROID_SDK` and `JAVA_HOME`.
   - **JSch:** the build downloads JSch from Maven Central and checks it against a pinned SHA-256.
   - **Signing key:** the first build makes one in `android/.keystore/` (git-ignored). Keep it: updates only install over the app when signed with the same key.
   - **Updates:** raise `VERSION_CODE` for each one, e.g. `VERSION_CODE=4 bash android/build.sh`.
3. Copy `android/build/awic.apk` to the phone and install it (allow "install unknown apps" for your file manager).
4. Open AWIC. The first time, it shows **Allow this phone** with the phone's public key: tap **Share key** and add the key as one line to `~/.ssh/authorized_keys` on the VM. Then tap **I added it, connect** and log in. From then on it connects by itself.
5. Server, ports and the key are under **Advanced** on that screen, and in the dashboard under Settings → Phone connection.

## Deploy to Oracle Cloud (Always Free, recommended)

One VM (Ubuntu 24.04) with a 50 GB boot volume and a public IP. It is either an Ampere A1 (2 OCPU, 12 GB RAM, arm64) or, when A1 has no capacity, an AMD E2.1.Micro (1/8 OCPU, 1 GB RAM, x86_64). Only SSH from your own IP is open, and the web page is reached through an SSH tunnel. All of it is inside Oracle's Always Free allowance.

### 1. Account (once)

1. Sign up at https://www.oracle.com/cloud/free/. Pick **India South (Hyderabad)** or **India West (Mumbai)** as the home region. Always Free A1 VMs only run in the home region, and you can't change it later. Oracle asks for a credit or debit card to verify your identity. It puts a small temporary hold on the card and doesn't charge it.
2. **Upgrade to Pay As You Go**: Billing → Upgrade and manage payment. Always Free resources stay free after the upgrade. The upgrade makes A1 capacity easier to get, and it is widely reported (though not stated outright in Oracle's docs) to stop idle-VM reclamation. Anything that is not Always Free would be billed, which is what `infra/oci/guardrails.tf` blocks (see [Cost guardrails](#cost-guardrails)).
3. **API key for Terraform**: Profile → My profile → API keys → Add API key → download the private key to `~/.oci/oci_api_key.pem` (`chmod 600`). The "configuration file preview" shows your tenancy OCID, user OCID, fingerprint and region.
4. An SSH key: `ssh-keygen -t ed25519` if `~/.ssh/id_ed25519.pub` doesn't exist.

### 2. Create the VM

```bash
cd infra/oci
cp terraform.tfvars.example terraform.tfvars   # fill in the OCIDs, fingerprint, region,
                                               # ssh_source_cidr (curl -4 ifconfig.me, add /32)
                                               # and budget_alert_email
terraform init
terraform plan        # expect: 1 A1.Flex VM, VCN + subnet, quota policy, budget + 2 alert rules, backup bucket + URL
terraform apply
```

If apply fails with **"Out of host capacity"**, A1 is full. On Free Tier accounts this is the norm (Mumbai, Dec 2026: every attempt failed). You have three ways out:
- `scripts/oci-retry.sh` retries every 3 min, alternating 2/12 and 1/6.
- Upgrade to Pay As You Go.
- Use the small AMD VM instead: set `vm_shape = "VM.Standard.E2.1.Micro"` in `terraform.tfvars` and apply. It is also Always Free and was created at once. It has 1/8 OCPU and 1 GB RAM, so cloud-init adds 2 GB of swap and `deploy-oci.sh` builds the image on your laptop and ships it, which needs an x86_64 laptop.

### 3. Ship the bot

```bash
cd ../..
docker compose down                 # stop the local bot: one WhatsApp login can't run twice
scripts/deploy-oci.sh --with-data   # waits for first-boot setup, ships code + data/ (login, db) + .env,
                                    # builds on the VM, starts it, takes the first backup
```

Dashboard through the tunnel: `ssh -N -L 3000:localhost:3000 ubuntu@$(terraform -chdir=infra/oci output -raw public_ip)`, then http://localhost:3000.

Later code-only deploys: `scripts/deploy-oci.sh` (no flag; keeps the VM's data; builds on the VM when this machine has no Docker). Health at a glance: `scripts/status-oci.sh`. Copy the live db here: `scripts/pull-data-oci.sh`. Without Terraform state, set `AWIC_VM_IP`. Logs: `ssh ubuntu@<ip> 'cd ~/awic && sudo docker compose logs -f'`. If your home IP changes, SSH stops working: update `ssh_source_cidr` and `terraform apply`.

### Backups

Every night at 03:15 IST the VM takes a consistent snapshot of the SQLite database (all settings, API keys, per-chat settings, schedules and history) together with the WhatsApp login. It uploads them to the private Object Storage bucket `awic-backups`. There are seven rotating slots, one per weekday (`awic-1-mon.tgz` … `awic-7-sun.tgz`), so you always have the last 7 days and the bucket never grows. A backup over 1.5 GB is skipped, not uploaded. The reference library is included. Photos and generated images are not backed up.

- Last backup: `ssh ubuntu@<ip> cat /var/lib/awic/last-backup.json`
- Back up now: `ssh ubuntu@<ip> sudo systemctl start awic-backup`
- List the backups: `scripts/restore-oci.sh --list`
- Download the newest to your laptop: `scripts/restore-oci.sh --download` (→ `./awic-restore.tgz`, git-ignored)

The bucket is reached through a pre-authenticated URL (Terraform output `backup_url`, marked sensitive). That URL is a secret: it can read and write the backups, which contain the WhatsApp login. It lives in a root-only file on the VM. Don't paste it anywhere.

### If the VM is stopped, reclaimed or deleted

- **Stopped** (Console shows *Stopped*): start it in the Console. Docker brings the bot back by itself (`restart: unless-stopped`), with no data lost.
- **Gone** (reclaimed or terminated):
  ```bash
  cd infra/oci && terraform apply   # recreates the VM (new IP); bucket and backups are untouched
  cd ../.. && scripts/deploy-oci.sh # code only
  scripts/restore-oci.sh            # newest backup → db + WhatsApp login; asks before replacing
  ```
  The bot comes back logged in, with every setting, so no new QR scan is needed. If WhatsApp did log the session out in the meantime, scan the QR on the dashboard again. Settings are still restored.
- Restore a specific day: `scripts/restore-oci.sh awic-3-wed.tgz`. The replaced state is kept on the VM in `~/awic/data.before-restore-*`.

### Cost guardrails

`infra/oci/guardrails.tf` sets two guardrails on the Pay As You Go account:

1. **Quota policy `awic-always-free-only` (hard limit).** OCI refuses to create anything above it, whether from the Console, the CLI or Terraform. The policy allows:
   - only A1 compute, up to 2 OCPU / 12 GB;
   - up to 200 GB of block storage (the free amount), and no volume backups;
   - up to 15 GB of Object Storage (20 GB are free);
   - no reserved public IPs.

   All other compute shapes are set to zero.
2. **Budget `awic-any-spend` (alert only).** It emails you when actual spend reaches 0.01 or when a charge is forecast. Budgets are checked about once a day and cannot stop spending; the quota does that.

What these do **not** cover: services outside those quota families (e.g. Autonomous DB, load balancers, paid OS images, more than 10 TB/month of outbound traffic). Don't create anything by hand in the Console without checking that it is marked "Always Free-eligible". If a quota statement is rejected on apply, Terraform names it; tell me and I'll fix that line.

## Alternative: GCP e2-micro (~$3.65/month)

The e2-micro VM itself is free, but GCP charges $0.005/h for its external IPv4 address (about $3.65 a month), and budgets there only alert. Prefer Oracle.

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
  repos/              chats (+ kill switch), messages, aiCalls, schedules, library, memory
  whatsapp/           socket, handler (pipeline), extract, trigger, send, groups
  agent/              runAgent (gating), graph (LangGraph orchestrator + tools), llm (Gemini via LangChain), image, tracing, prompt
  cron/               scheduler (your schedules), maintenance (retention, vacuum)
  media/              photos.js (photo download), images.js (resize / JPEG)
  web/                express server, auth, public/ (index.html, app.js, styles.css)
infra/oci/            Oracle: A1 VM, network, quotas + budget (guardrails.tf), backup bucket, cloud-init.sh
infra/terraform/      GCP alternative: e2-micro VM, IAP SSH firewall, optional budget
scripts/deploy-oci.sh, scripts/restore-oci.sh   Oracle deploy / restore
scripts/deploy.sh                               GCP deploy
```
