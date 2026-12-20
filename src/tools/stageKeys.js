// Print a self-contained Node script that stages the keys of a .env-style file into the
// api_keys table of a server still running code from before migration 5 (it only needs
// better-sqlite3). Migration 5 later adopts the table as it is. Pipe it straight in:
//   node src/tools/stageKeys.js .env | ssh ubuntu@VM 'cd ~/awic && docker compose exec -T bot node --input-type=module -'
// The output contains the keys: never save it to a file or paste it anywhere.
import fs from 'node:fs'
import { API_KEYS_DDL } from '../db.js'
import { parseKeyFile } from './importKeys.js'

const src = process.argv[2]
if (!src) {
  console.error('usage: node src/tools/stageKeys.js <file>')
  process.exit(2)
}
const keys = parseKeyFile(fs.readFileSync(src, 'utf8')).flatMap(({ provider, secrets }) => secrets.map((secret) => ({ provider, secret })))

process.stdout.write(`
import { createRequire } from 'node:module'
const require = createRequire('/app/package.json')
const Database = require('better-sqlite3')
const file = (process.env.DATA_DIR || '/app/data') + '/awic.db'
const db = new Database(file)
db.pragma('busy_timeout = 10000')
const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
await db.backup((process.env.DATA_DIR || '/app/data') + '/awic-before-keys-' + stamp + '.db')
db.exec(${JSON.stringify(API_KEYS_DDL)})
const keys = ${JSON.stringify(keys)}
const now = Math.floor(Date.now() / 1000)
const exists = db.prepare('SELECT 1 FROM api_keys WHERE provider = ? AND secret = ?')
const count = db.prepare('SELECT COUNT(*) n, COALESCE(MAX(position), -1) p FROM api_keys WHERE provider = ?')
const ins = db.prepare('INSERT INTO api_keys (provider, label, secret, position, created_at) VALUES (?, ?, ?, ?, ?)')
const out = {}
db.transaction(() => {
  for (const k of keys) {
    out[k.provider] ||= { added: 0, skipped: 0 }
    if (exists.get(k.provider, k.secret)) { out[k.provider].skipped++; continue }
    const c = count.get(k.provider)
    ins.run(k.provider, k.provider + ' ' + (c.n + 1), k.secret, c.p + 1, now)
    out[k.provider].added++
  }
})()
console.log('backup: awic-before-keys-' + stamp + '.db, user_version', db.pragma('user_version', { simple: true }))
for (const [p, r] of Object.entries(out)) console.log(p + ': ' + r.added + ' added, ' + r.skipped + ' already there; pool now ' + count.get(p).n)
db.close()
`)
