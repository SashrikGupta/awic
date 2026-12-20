// Import API keys from a .env-style file into the key pools (data/awic.db), skipping duplicates.
//   node src/tools/importKeys.js .env          (local)
//   node src/tools/importKeys.js - < keys.env   (from stdin, e.g. into the VM container)
// Reads lines like  GEMINI_KEY_COLLECTION = '["k1", "k2"]'  or  GROQ_API_KEY=k1,k2 .
// Variable name → pool: GEMINI*KEY* → gemini, GROQ* → groq, OPEN(_)ROUTER* → openrouter,
// ELEVEN(_)LABS* → elevenlabs, POLLINATIONS* → pollinations. Prints counts only, never keys.
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { initDb, closeDb } from '../db.js'
import { addKey, listKeys } from '../repos/keys.js'

const POOLS = [
  [/^GEMINI/, 'gemini'],
  [/^GROQ/, 'groq'],
  [/^OPEN_?ROUTER/, 'openrouter'],
  [/^ELEVEN_?LABS/, 'elevenlabs'],
  [/^POLLINATIONS/, 'pollinations'],
]

/** [{ name, provider, secrets: [] }] from .env text. */
export function parseKeyFile(text) {
  const out = []
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
    if (!m || !/KEY/i.test(m[1])) continue
    const provider = POOLS.find(([re]) => re.test(m[1].toUpperCase()))?.[1]
    if (!provider) continue
    let raw = m[2]
    if (/^(['"]).*\1$/.test(raw)) raw = raw.slice(1, -1)
    let secrets
    try {
      const v = JSON.parse(raw)
      secrets = Array.isArray(v) ? v : [v]
    } catch {
      secrets = raw.split(',')
    }
    secrets = secrets.map((s) => String(s ?? '').trim()).filter(Boolean)
    if (secrets.length) out.push({ name: m[1], provider, secrets })
  }
  return out
}

async function main() {
  const src = process.argv[2]
  if (!src) {
    console.error('usage: node src/tools/importKeys.js <file | ->')
    process.exit(2)
  }
  const text = src === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(src, 'utf8')
  initDb(path.join(config.dataDir, 'awic.db'))
  try {
    for (const { name, provider, secrets } of parseKeyFile(text)) {
      let added = 0
      let skipped = 0
      for (const secret of secrets) {
        const n = listKeys(provider).length + 1
        const r = addKey(provider, { secret, label: `${provider} ${n}` })
        if (r.error) skipped++
        else added++
      }
      console.log(`${name} → ${provider}: ${added} added, ${skipped} skipped (already there or invalid); pool now has ${listKeys(provider).length}`)
    }
  } finally {
    closeDb()
  }
}

if (/importKeys\.js$/.test(process.argv[1] || '')) await main()
