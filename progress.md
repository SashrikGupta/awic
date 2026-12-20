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
| Strict limits review (fixes below), `npm test` now 37 tests incl. `test/limits.test.js` | All pass. The reviewer's proof scripts after the fixes: 11 concurrent triggers with a cap of 2 → 2 calls (was 11); `data/` full → 0 Cloudflare calls (was 20); 1 h of trigger spam → 10 Gemini calls and 3 bot notices (was 240 / 240) |
| Rebuilt container after the fixes | `healthy`; text answer and Cloudflare image both OK |
| arm64 image (for Oracle A1) built with buildx/QEMU | Builds; better-sqlite3 and jimp load |
| `terraform validate` on `infra/oci` (oracle/oci provider 9.15) | Valid. **Not yet planned/applied against a real tenancy** |

### Limits review fixes (Dec 2026)

- Daily caps count every non-`capped` call (errors and image calls too), and they're re-checked inside the one-at-a-time slot, so a burst can't overshoot.
- New `IMAGE_DAILY_CAP` (default 50, UTC day) keeps Cloudflare's 10k free Neurons from running out. Every numeric setting has a min/max, and per-chat `daily_cap` is limited to 0–500.
- Cooldown, cap and error notices go through `notice()`: once per window, at most 20 a day per chat. The busy reaction is limited the same way.
- Prompts are cut at 2,000 chars (schedules 2,000, `/api/send` 4,000). The image node no longer falls back to the raw message.
- Narrower plain-words image detection (MAKE verb + image noun; edits and questions about a photo are excluded).
- Photo downloads: 60 s timeout, a streaming byte limit, disk space reserved before the download, at most 2 at once and 20 queued, and skipped for stale messages.
- DB: `journal_size_limit` 64 MB; VACUUM only when there's 3× the db size free; WAL truncated after it. Disk guard only cleans `data/` when `data/` is a real share of the disk. The memory guard prunes expired gate entries instead of clearing all of them.
- Idle disabled direct chats with no settings are pruned daily after 30 days.
- The schedule minimum interval can't go below 60 min. Message-kind schedules count toward the caps.
- WhatsApp: socket starts serialised, the old socket is closed before reconnecting, at most 3 fast restarts a minute, and a 1 s gap between any two sends. Per-chat send maps are bounded.
- LangSmith: images are stripped from traced inputs; ingest memory is capped at 16 MB.
- `TRUST_PROXY` env for running behind a reverse proxy (off by default).

### Oracle Cloud deploy (Dec 2026)

GCP's e2-micro is free but its external IPv4 costs about $3.65/month, so the deploy target moved to Oracle Always Free (A1, 2 OCPU / 12 GB). The files are `infra/oci/*.tf`, `infra/oci/cloud-init.sh`, `scripts/deploy-oci.sh` and `scripts/restore-oci.sh`; see the README. The setup has three parts:
- **Guardrails**: a quota policy allows only Always Free compute and storage; a budget alerts at 0.01 of spend.
- **Backups**: a nightly db snapshot plus the WhatsApp login go to Object Storage, in 7 rotating slots. Restore takes one command.

### Agentic design (Dec 2026)

The single chat → image graph became an orchestrator with tools (see the README, "How the agent thinks"). It is still one Gemini call per message and keeps the same system prompt, trigger and per-chat settings.
- **Tools**: `generate_image` (flux-1-schnell), `edit_image` (flux-2-klein-4b, up to 4 inputs) and `update_memory` (offered only on an explicit remember/forget). At most 3 tool calls and 2 images per message.
- **Reference library** per chat: at most 3 images with descriptions, managed by the owner on the dashboard, stored in `data/library/`, included in backups. **Long-term memory**: 1,500 tokens per chat.
- **`@server_room` kill switch**: owner only; spin down, spin up or status. While down, messages are still stored.
- **Limits**: per-chat cap 50 → 100 (migration 3 moves rows still on 50). Image-to-image has its own `EDIT_DAILY_CAP` (25) and can use an optional second Cloudflare account. A Cloudflare 3030 "flagged" answer gets its own reply.
- **Verified**: 49 tests pass, including fake Gemini and Cloudflare end-to-end runs. A live run on a copy of the db picked `edit_image` with the people and places collages and saved a "yaad rakhna" memory note.
- **Collage tiles (migration 4)**: given a whole labelled collage, klein kept the place but often mixed up the people. Now at upload Gemini finds each labelled subject (`box_2d`, one retry) and the server stores a crop per person. `edit_image` takes `ref:Name`, and the server adds "A brand-new wide illustration with exactly N characters…" in front of the prompt, plus a no-frames/no-text line. If `generate_image` names library people, it is switched to `edit_image`. Each call's inputs and final prompt are logged in `ai_calls.detail` and shown on the dashboard. 51 tests pass. Live runs with 6-tile collages gave good group pictures.
- **Other image services looked at**: ModelScope needs payment. NVIDIA's free hosted API accepts only its sample images for editing; FLUX.3 klein text-to-image works there but is not wired in (`NVIDIA_API_KEY` is stored on the VM). Hugging Face and the Gemini image API have no free allowance.

### Handover to a new machine (Dec 2026)

[SETUP.md](SETUP.md) covers running locally with or without Docker, connecting to the VM (SSH key, allowed-IP rule), monitoring, deploying and pulling the db, and which files to carry over privately: Terraform state and tfvars, the OCI API key and the SSH key. The API keys stay in the VM's db. New scripts:
- `scripts/status-oci.sh`: read-only health check. Tested against the VM.
- `scripts/pull-data-oci.sh`: live snapshot of the VM db and library copied into the local `data/`. Tested: integrity ok.

All `*-oci.sh` scripts accept `AWIC_VM_IP`, and `restore-oci.sh` also accepts `AWIC_BACKUP_URL`, for machines without Terraform state. `deploy-oci.sh` builds on the VM when the local machine has no Docker (`--build-on-vm`); that path has not been tried on the 1 GB VM yet.

## Not verified yet (do these on the new device)

1. ~~Docker build~~: done on the second laptop (see above). Docker Desktop there first failed to start because VS Code used up the inotify watch limit (65536), so Desktop never created its socket ("CLI context watcher: no space left on device" in `~/.docker/desktop/log/host/com.docker.backend.log`). Fixed by raising `fs.inotify.max_user_watches` to 524288 in `/etc/sysctl.d/60-inotify.conf`. The account is a domain user, so for the native engine use `sudo gpasswd -a <user> docker`, not `usermod`.
2. ~~Real WhatsApp~~ and 3. ~~real Gemini key~~: done (see above).
3a. ~~Cloudflare images~~: done (see above).
4. **LangSmith**: add a key in Settings, turn tracing on, check that the trace appears (`route → context → chat`).
5. **Photos**: a photo in an enabled chat lands in `data/media/`, and `@awic what is this` as a reply to it describes it.
6. ~~Image generation~~: done with Pollinations. The 30 s cooldown now answers "Too fast, wait N s" instead of a silent ⏳ reaction.
7. **Groups**: sync groups, enable one in owner mode, check that a friend's trigger is ignored; then try "Everyone" mode.
8. **Oracle**: sign up (home region Mumbai/Hyderabad), upgrade to Pay As You Go, `terraform plan/apply` in `infra/oci`. Check that every quota statement is accepted. Only `zero compute-core quotas` is copied from Oracle's docs; the `compute-memory`, `block-storage`, `object-storage` and `vcn` lines follow the same documented syntax and quota names but are untested. Then confirm A1 capacity is available.
9. **Deploy**: `scripts/deploy-oci.sh --with-data`, the tunnel to the web page, and the first backup (`/var/lib/awic/last-backup.json`). Then do a restore drill once: `scripts/restore-oci.sh --list`, then `scripts/restore-oci.sh`.
10. After the first month: Billing → Cost analysis shows 0.00.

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
- Open from the spec: when to move to a dedicated number; tunnel-only vs public web page.
- Oracle risks:
  - OCI budgets only alert, once a day. The quotas block compute and storage beyond Always Free, but not every service; don't create things by hand in the Console.
  - Oracle's docs don't say whether a reclaimed idle VM is stopped or deleted, or whether Pay As You Go accounts are exempt. The backups + `restore-oci.sh` cover the worst case.
  - A1 capacity can be "out of host capacity" in a region.

## Next steps

1. On the new machine: follow [SETUP.md](SETUP.md) §8.
2. First deploy from a machine without Docker: check `--build-on-vm` on the 1 GB VM.
3. LangSmith, photos and group checks from the "Not verified" list.

See [README.md](README.md) for run and deploy instructions, and the spec document for the original plan.
