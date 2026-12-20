# Working on AWIC from a new machine

Use this guide to pick up AWIC on another computer. It covers running the bot locally, with or without Docker, reaching the Oracle VM, monitoring and deploying it, and copying the live database down. It also lists what has to be carried over by hand, because git doesn't have it.

The live bot runs on an Oracle Always Free VM (E2.1.Micro, 1 GB RAM + 2 GB swap, Ubuntu 24.04). Every command below runs from the repo root unless it says otherwise, and uses the VM's public IP from a shell variable. The repo is public, so the IP isn't written here. Find it with `terraform -chdir=infra/oci output -raw public_ip`, or in the Console under Compute → Instances → `awic` → Public IP address. Then set it in `~/.bashrc`:

```bash
export AWIC_VM_IP=<the VM's public IP>   # every scripts/*-oci.sh uses it too
```

---

## 1. What git has, and what you must carry over yourself

The repository holds the code, the scripts, the Terraform files and the docs. It does not hold anything secret or stateful:

| Thing | Where it lives | Needed for | How to get it onto the new machine |
|---|---|---|---|
| **SSH private key** (`~/.ssh/id_ed25519`) | old laptop | anything that touches the VM (`ssh`, deploy, status, pull, restore) | **Better:** make a new key on the new machine and authorize it (§3.1). Otherwise copy the key file over (`chmod 600`). |
| **`infra/oci/terraform.tfstate`** (+ `.backup`) | old laptop, git-ignored | `terraform` commands (changing the SSH IP rule, recreating the VM) | Copy it over a private channel: USB, `scp`, or a password manager attachment. Without it, use `AWIC_VM_IP` and the OCI Console (§3.2). |
| **`infra/oci/terraform.tfvars`** | old laptop, git-ignored | `terraform` | Copy it, then fix the two file paths inside it for the new machine (`private_key_path`, `ssh_public_key_path`). |
| **OCI API key** (`~/.oci/oci_api_key.pem`) | old laptop | `terraform` only | **Better:** add a new one in the Console (Profile → My profile → API keys → Add API key), save it as `~/.oci/oci_api_key.pem` (`chmod 600`), and put its new `fingerprint` in `terraform.tfvars`. Otherwise copy the old file. |
| **Local database** (`data/`) | old laptop, git-ignored | local testing with real settings | No need to copy it: pull a fresh copy from the VM (§5). |
| **Android signing key** (`android/.keystore/`) | the machine that built the APK, git-ignored | building app updates that install over the old app | Copy the folder privately. Without it, uninstall the app on the phone and build a fresh one. |

**API keys do not need to be sent anywhere.** Gemini (several), Groq, OpenRouter, ElevenLabs, Cloudflare (both accounts), Pollinations, NVIDIA and LangSmith all live inside the SQLite database on the VM. You manage them on the web page: Settings → API keys, or the category page they belong to. There is no `.env` with secrets: the VM's `~/awic/.env` only holds `HOST_DISK_GUARD=true`, and `deploy-oci.sh` writes that itself. If a key ever has to be replaced, it comes from:
- Gemini: https://aistudio.google.com (API keys; use a project with no billing linked)
- Cloudflare Workers AI: dash.cloudflare.com → your account ID (on the right of the overview page) + My Profile → API Tokens → a token with *Workers AI: Read/Edit*
- NVIDIA: https://build.nvidia.com → API key
- LangSmith: https://smith.langchain.com → Settings → API keys

The **backup URL** (the Object Storage pre-authenticated link) is also a secret. It sits on the VM in `/etc/awic/backup.env` (root-only) and in the Terraform state. You only need it for `restore-oci.sh` (§6).

The **dashboard password** is `19092004`, the default in `src/config.js`. You can change it with `WEB_PASSWORD` in `.env`.

Never commit or e-mail any of the files in the table. `.gitignore` already excludes `data/`, `data.before-*/`, `.env`, `terraform.tfvars`, `*.tfstate*` and `*.tfplan`.

---

## 2. Run it locally

### 2.0 Get the code

```bash
git clone https://github.com/SashrikGupta/awic.git
cd awic
git config user.name  "SashrikGupta"              # commit as the personal account,
git config user.email "sashrikgupta@gmail.com"    # repo-local, not the work identity
```

### 2.1 Without Docker (plain Node)

Requirements:
- **Node.js 22 or newer**: `node -v`. Use https://nodejs.org or `nvm install 22`.
- Prebuilt binaries for `better-sqlite3` (the SQLite driver) exist for common platforms, so usually nothing else is needed. If `npm install` starts compiling and fails, install the build tools and run `npm install` again:
  - Ubuntu/Debian: `sudo apt install -y python3 make g++`
  - macOS: `xcode-select --install`
  - Windows: use WSL2 (Ubuntu) and follow the Ubuntu steps. Plain Windows works too, but the `scripts/*.sh` files need Git Bash.

```bash
npm install
npm start          # or: npm run dev   (restarts on every file change)
npm test           # 84 tests, no network or API keys needed
```

Open http://localhost:3000 and log in with **19092004**.

All state goes in `./data` (SQLite db, WhatsApp login, media). To keep it elsewhere, set `DATA_DIR=/some/path` in `.env`, or on the command line: `DATA_DIR=/tmp/awic-data npm start`. `.env.example` lists the other optional settings (`WEB_PORT`, `LOG_LEVEL`, …).

### 2.2 With Docker (if the machine has it)

```bash
docker compose up --build      # first time, in the foreground (shows the QR)
docker compose up -d           # afterwards
docker compose logs -f bot
```

Don't run `npm start` and the container at the same time: they share `./data`.

### 2.3 ⚠️ One WhatsApp login can only run in one place

The VM is logged in to the real WhatsApp number. Don't link that same number to a local copy as well: both copies would answer every message, and schedules would fire twice. For local work, pick one of these:

- **Try it only.** The web page's Try it tab runs the agent without WhatsApp. Use a fresh `data/` or a pulled one (§5), then paste the Gemini/Cloudflare keys in Settings if the db is fresh.
- **A second, test number.** Scan the local QR with a different phone or number.
- **Move the real login.** Stop the VM bot first (`ssh ubuntu@$AWIC_VM_IP 'cd ~/awic && sudo docker compose stop bot'`), and later ship it back with `scripts/deploy-oci.sh --with-data`. This is rarely worth it.

---

## 3. Connect to the Oracle VM

### 3.1 SSH key (once per machine)

The VM accepts only the keys in `~ubuntu/.ssh/authorized_keys`. The cleanest approach is to give the new machine its own key:

```bash
# on the NEW machine
ssh-keygen -t ed25519            # if ~/.ssh/id_ed25519 does not exist yet
cat ~/.ssh/id_ed25519.pub        # copy this one line (it is the public half: safe to share)

# on the OLD machine (it still has access), add that line to the VM:
ssh ubuntu@$AWIC_VM_IP 'cat >> ~/.ssh/authorized_keys' <<< 'ssh-ed25519 AAAA... you@newmachine'
```

If the old machine is no longer available, copy the old private key over a private channel instead.

Terraform's `ssh_public_key_path` (in `terraform.tfvars`) must point to a file that exists, or `terraform plan` refuses to run. Point it at the new `~/.ssh/id_ed25519.pub`. This doesn't touch the running VM: the instance ignores metadata changes.

### 3.2 Allow your IP (whenever SSH times out)

Port 22 is open to **one IP only** (`ssh_source_cidr`). A new network, or a home IP that changes (it has changed several times already), makes `ssh` hang and then fail with *Connection timed out*. Fix it like this:

```bash
curl -4 https://api.ipify.org            # your current public IP
```

**With Terraform state on this machine:**

```bash
cd infra/oci
# edit terraform.tfvars:  ssh_source_cidr = "<that IP>/32"
terraform init                            # first time on this machine
terraform plan  -target=oci_core_security_list.awic   # expect: 1 to change (the source CIDR)
terraform apply -target=oci_core_security_list.awic
```

**Without Terraform** (in the OCI Console): Networking → Virtual cloud networks → `awic-vcn` → Security Lists → `awic-sl` → the ingress rule for TCP 22 → Edit → Source CIDR = `<IP>/32`. If you edit it in the Console, put the same value in `terraform.tfvars` too, so the next `terraform apply` doesn't change it back.

### 3.3 Dashboard and shell

```bash
ssh ubuntu@$AWIC_VM_IP                                    # shell
ssh -N -L 3000:localhost:3000 ubuntu@$AWIC_VM_IP          # dashboard → http://localhost:3000
ssh -N -L 3001:localhost:3000 ubuntu@$AWIC_VM_IP          # same, if a local bot uses 3000 → http://localhost:3001
```

The dashboard is not exposed to the internet. The tunnel is the only way in.

**From the phone** (the AWIC Android app, README → Phone app): the app makes the same tunnel itself.

1. Put the VM IP and its host key fingerprints in `android/local.env` (from `local.env.example`), then build. Get the fingerprints with `ssh ubuntu@$AWIC_VM_IP 'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $f; done'`; the app uses the ECDSA and RSA ones.
2. Install the APK. On first launch it shows the phone's public key (`ecdsa-sha2-nistp256 … awic-app-<phone model>`). Share it to the laptop and add it to the VM: `ssh ubuntu@$AWIC_VM_IP 'cat >> ~/.ssh/authorized_keys'`, paste, Ctrl-D. Then tap **I added it, connect**.
3. The app uses **port 443**, because mobile networks often block outgoing port 22. sshd listens on both (`/etc/ssh/sshd_config.d/10-awic-ports.conf`, the iptables INPUT rule and the security list, all from `cloud-init.sh` / `main.tf`).
4. To test the tunnel code from a laptop, run the same `Tunnel.java` class against the VM with JSch on the classpath. That is how it was checked: it connects in under a second on 22 and 443, refuses a wrong fingerprint, and `/healthz` answers through it.
5. Since 20 Dec 2026 SSH is open to every address (`ssh_allow_anywhere = true` in `terraform.tfvars`), so the phone works on mobile data too. Password login is off on the VM, so only your keys get in. To go back to one IP: set it to `false`, then `terraform plan` / `apply` (§3.2 then applies again).

### 3.4 Scripts without Terraform state

Every `scripts/*-oci.sh` uses `AWIC_VM_IP` when it is set (see the top of this file), and otherwise reads the VM address from the Terraform state.

---

## 4. Monitor

```bash
scripts/status-oci.sh          # one screen: RAM/swap/disk, container + healthz, today's AI calls,
                               # kill-switch state, last backup, timers, recent warnings
scripts/status-oci.sh --logs   # same + last 100 log lines
```

It only reads. Other useful commands, run on the VM (`ssh ubuntu@$AWIC_VM_IP`, then `cd ~/awic`):

| What | Command |
|---|---|
| Live logs | `sudo docker compose logs -f --tail 50 bot` |
| Restart the bot | `sudo docker compose restart bot` |
| Stop / start | `sudo docker compose stop bot` / `sudo docker compose up -d` |
| Memory per container | `sudo docker stats --no-stream` |
| Timers (backup 03:15, prune, disk guard) | `systemctl list-timers 'awic-*'` |
| Last backup | `cat /var/lib/awic/last-backup.json` |
| Back up right now | `sudo systemctl start awic-backup` |
| Backup / guard logs | `journalctl -u awic-backup -u awic-disk-guard --since today` |

The **dashboard** (through the tunnel) shows, under Health, the AI-call log with each call's inputs and final prompt under "details" plus daily usage; chats, memory, stickers and the library are under Chats and Learned.

**Kill switch:** the owner sends `@server_room spin down` / `spin up` / `status` in WhatsApp. While it is down, messages are still stored but nothing calls the AI. The status script shows its state.

**Oracle Console** (https://cloud.oracle.com, region Mumbai):
- Compute → Instances → `awic`: is it *Running*? If it shows *Stopped*, press Start. Docker brings the bot back by itself.
- Billing → Cost analysis: the cost should stay at 0. The `awic-any-spend` budget e-mails you if any spend appears.
- Storage → Buckets → `awic-backups`: holds 7 rotating nightly backups.

---

## 5. Copy the cloud database to this machine

`data/` is not in git. To get the VM's current database (all settings, API keys, chats, schedules, history, memory) and the reference library:

```bash
scripts/pull-data-oci.sh               # db + library (recommended)
scripts/pull-data-oci.sh --with-auth   # also the WhatsApp login: see the warning below
```

- The script takes a live, consistent snapshot (SQLite backup API). The VM keeps running.
- Your current local `data/awic.db*` and `data/library` are moved to `data.before-pull-<time>/` first.
- It refuses to run while a local bot (or a tunnel) is using port 3000, because swapping the db under a running process corrupts it.
- Photos and generated images are not copied. They are not needed.

The copy has the VM's chats switched on and its schedules active. Locally, use the Playground, or switch the chats off on the local dashboard before linking any WhatsApp (§2.3). With `--with-auth`, **never** start the local bot while the VM bot is running.

There is no "push local db to cloud" script on purpose: the VM's database is the source of truth. If you ever really need to, run `scripts/deploy-oci.sh --with-data`, which overwrites the VM's `data/` with yours. Take a VM backup first.

---

## 6. Deploy, back up, restore

```bash
scripts/deploy-oci.sh                  # ship code, rebuild, restart; keeps the VM's data
scripts/deploy-oci.sh --build-on-vm    # build the image on the VM (automatic when this machine has no Docker)
scripts/deploy-oci.sh --with-data      # also overwrite the VM's data/ + .env with local ones (rare!)
```

- **With Docker** on an x86_64 machine, the image is built locally and shipped. That is fast and doesn't strain the 1 GB VM.
- **Without Docker**, the script builds on the VM instead. It is slow (about 10–20 min, using swap), and the bot keeps running until the new image is ready. This path hasn't been tried on the 1 GB VM yet. If the build fails or the VM stalls, stop the bot first (`ssh ubuntu@$AWIC_VM_IP 'cd ~/awic && sudo docker compose stop bot'`) and run the deploy again. The deploy starts the bot again by itself.
- `npm test` before deploying is a good habit.

**Backups.** Every night at 03:15 IST the VM uploads the db, the WhatsApp login and the library to the `awic-backups` bucket, in 7 rotating slots (`awic-1-mon.tgz` … `awic-7-sun.tgz`).

```bash
scripts/restore-oci.sh --list            # see them
scripts/restore-oci.sh --download        # newest → ./awic-restore.tgz (git-ignored)
scripts/restore-oci.sh                   # restore the newest onto the VM (asks first)
scripts/restore-oci.sh awic-3-wed.tgz    # a specific day
```

Without Terraform state, also give the backup URL. Read it from the VM; don't paste it anywhere else:

```bash
export AWIC_BACKUP_URL="$(ssh ubuntu@$AWIC_VM_IP "sudo sh -c '. /etc/awic/backup.env; printf %s \"\$BACKUP_URL\"'")"
```

**If the VM is gone** (reclaimed or terminated), this needs Terraform state:

```bash
cd infra/oci && terraform apply     # new VM, new IP; the bucket and backups survive
cd ../.. && scripts/deploy-oci.sh   # code
scripts/restore-oci.sh              # data + WhatsApp login (no QR scan needed)
```

---

## 7. Install Terraform (only for §3.2, recreating the VM, or changing infra)

- Ubuntu: https://developer.hashicorp.com/terraform/install. Add the HashiCorp apt repo, then `sudo apt install terraform`, or download the single binary into `~/.local/bin`.
- macOS: `brew tap hashicorp/tap && brew install hashicorp/tap/terraform`

Then `cd infra/oci && terraform init`. The provider version is pinned by the committed `.terraform.lock.hcl`. `terraform plan` should report **no changes** (apart from the SSH CIDR if you just edited it). If it wants to replace the instance, stop and don't apply.

---

## 8. Checklist for the first day on the new machine

1. `git clone`, set the repo-local git identity (§2.0).
2. Node 22 + `npm install` + `npm test` (§2.1).
3. `export AWIC_VM_IP=…` in `~/.bashrc` (top of this file).
4. New SSH key and authorize it on the VM, or copy the old key (§3.1).
5. Run `ssh ubuntu@$AWIC_VM_IP`. If it times out, allow your IP (§3.2).
6. `scripts/status-oci.sh` (§4), then open the dashboard through the tunnel (§3.3).
7. Optional: `scripts/pull-data-oci.sh` for a local copy of the db (§5).
8. Optional, for Terraform: copy `terraform.tfstate*` + `terraform.tfvars`, set up the OCI API key, install Terraform (§1, §7).
