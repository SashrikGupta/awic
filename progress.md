# AWIC: progress

Last updated: 8 Dec 2026

## Where things stand

The whole local system is built in one pass: WhatsApp bot, LangGraph agent, web UI, cron, resource guard, Docker and Terraform. It runs with `npm start` and all automated tests pass. The Docker image builds and runs on the second laptop (Linux). It has **not** yet been tested against a real WhatsApp account or a real Gemini key.

## Verified

| Check | Result |
| --- | --- |
| `npm test` (23 tests: triggers, owner check, staleness, extraction, context builder, cooldown/queue, error mapping, retry, cron validation, settings ceilings, chats, retention, caps, web auth + rate limit) | All pass |
| `npm start` boots: db created, web up, schedules registered, WhatsApp QR shown in terminal and dashboard | OK |
| Login with password, session cookie, 401 without session, 415 for non-JSON writes, 6th wrong password gets 429 | OK |
| Settings API: secrets masked, custom keys, `DATA_BUDGET_MB` above 2048 rejected | OK |
| Schedules: `*/5 * * * *` rejected (60-min minimum), `0 9 * * *` accepted, next run = 09:00 IST | OK |
| Playground → LangGraph → LangChain → Gemini API (fake key, rejected by Google as expected, logged in `ai_calls`) | OK |
| Second laptop (Linux, Docker Desktop 4.61): `npm ci && npm test` | 23/23 pass |
| Real WhatsApp: QR scanned, self-chat enabled, `@awic Hello world` → one 🤖 reply; photo + question → Gemini described the photo | OK |
| Real Gemini key (`gemini-2.5-flash-lite`) | OK |
| Image generation via Pollinations (`flux`), sent to the self-chat with a thumbnail (needed `jimp`) | OK |
| Plain-words image requests ("can you give a diagram image of this") → Gemini calls the `generate_image` tool (forced when the wording clearly asks for an image) | OK in the Playground and self-chat |
| Cloudflare Workers AI image provider (JSON for flux-1-schnell, multipart for FLUX.2) | Unit-tested against a fake API; **not yet run with a real account** |
| Cloudflare with a real account: flux-1-schnell (2.5 s) and flux-2-klein-4b (8 s, multipart) both work; image delivered to the self-chat | OK |
| Per-chat settings (Chats tab → click a chat): own trigger words + system prompt (empty = global), who can trigger, daily cap. DB migration 2 adds `trigger_words`, `system_prompt` | Unit-tested; migration ran on the real DB; a custom prompt changed the answer |
| `docker compose build` (apt build tools installed, no timeouts) and `docker compose up -d` | Built in ~1 min; container `healthy`, `/healthz` 200, login 200, QR served, ~96 MB of the 512 MB cap, `data/` files owned by the host user |

## Not verified yet (do these on the new device)

1. ~~Docker build~~: done on the second laptop (see above). Docker Desktop there first failed to start because VS Code used up the inotify watch limit (65536), so Desktop never created its socket ("CLI context watcher: no space left on device" in `~/.docker/desktop/log/host/com.docker.backend.log`). Fixed by raising `fs.inotify.max_user_watches` to 524288 in `/etc/sysctl.d/60-inotify.conf`. The account is a domain user, so for the native engine use `sudo gpasswd -a <user> docker`, not `usermod`.
2. ~~Real WhatsApp~~ and 3. ~~real Gemini key~~: done (see above).
3a. ~~Cloudflare images~~: done (see above).
4. **LangSmith**: add a key in Settings, turn tracing on, check that the trace appears (`route → context → chat`).
5. **Photos**: a photo in an enabled chat lands in `data/media/`, and `@awic what is this` as a reply to it describes it.
6. ~~Image generation~~: done with Pollinations. The 30 s cooldown now answers "Too fast, wait N s" instead of a silent ⏳ reaction.
7. **Groups**: sync groups, enable one in owner mode, check that a friend's trigger is ignored; then try "Everyone" mode.
8. **Terraform**: `terraform init && terraform plan` (not run: terraform and gcloud weren't installed). Expect 1 × e2-micro, 30 GB pd-standard, IAP SSH rule, IAP + compute APIs.
9. **Deploy**: `scripts/deploy.sh --with-data`, then the tunnel to the web page.

## Decisions taken (differences from the original spec)

| Spec | Built | Why |
| --- | --- | --- |
| `/ai` prefix trigger | `@awic bot`, `@awicbot` or `@awic` anywhere in the message, case-insensitive; replying to a bot message also triggers it; a real @mention of the bot's number works on a dedicated number | Owner's request. Trigger words are editable in Settings |
| `@google/genai` SDK | LangChain (`@langchain/google-genai`) + LangGraph, with LangSmith tracing | Owner's request, for LangSmith traces |
| Keys, model, prompt, limits in `.env` | All in the SQLite `settings` table, edited on the web page | Owner's request. `.env` is optional (password, port, data dir) |
| Password 20+ random chars | `19092004` (default, overridable with `WEB_PASSWORD`) | Owner's choice |
| Schedules = AI prompt only | Two kinds: **AI prompt** or **fixed message** | Owner's request |
| No image generation; `/img` local library | Library dropped; image generation through Pollinations or Gemini, off until configured | Owner's request |
| "Links" | QR pairing in the UI, join a group from an invite link, editable API base URLs | Owner's request |
| Disk/RAM not limited beyond `mem_limit` | Resource guard: `data/` hard cap 2 GB (cleanup at 90% → 75%, oldest images then oldest messages/photos); VM disk ≤ 50%; container 512 MB with no swap, 256 MB heap; cache clear at 80%, clean restart at 95%; every event shown on the dashboard, sent to the self-chat and logged | Owner's request: never more than 50% of the e2-micro free tier, and never more than 2 GB of disk |
| Swap 2 GB | 1 GB (only for builds; container can't use it) | Keeps disk use down |
| Pinned versions | baileys 7.1.1, @langchain/core 1.5.2, @langchain/google-genai 2.3.8, @langchain/langgraph 1.7.7, langsmith 0.14.6, better-sqlite3 12.11.1 (baileys peer dep), express 5.3.0, node-cron 4.6.0, Node 22 | Checked against npm on 8 Dec 2026 |

## Known risks / open questions

- The bot shares the owner's personal number for now, so replies come from the owner. They're prefixed 🤖, and chats start in owner-only mode.
- The project folder on the first laptop was inside OneDrive. If SQLite or the WhatsApp auth files hit "file busy" errors, set `DATA_DIR` outside OneDrive.
- The Gemini free tier may have zero quota for image models; Pollinations is the likelier free image option.
- Words like "imagine" route to image generation only when a provider is on. If that misfires in normal chat, change `IMAGE_TRIGGER_WORDS` (e.g. to just `/img`).
- Open from the spec: when to move to a dedicated number; tunnel-only vs public web page; whether to delete the default VPC's open SSH rule.

## Next steps

1. On the Docker-capable device: `git clone`, `npm install`, `npm test`, then `docker compose up --build` and work through the "Not verified" list above.
2. Fix whatever the real WhatsApp/Gemini run turns up.
3. Terraform plan → owner reviews → apply → `deploy.sh --with-data`.

See [README.md](README.md) for run and deploy instructions, and the spec document for the original plan.
