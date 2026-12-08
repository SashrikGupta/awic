// Deployment-level config only. Everything the owner tunes (keys, prompts, limits,
// triggers) lives in the SQLite `settings` table and is edited from the web page.
import path from 'node:path'

try { process.loadEnvFile('.env') } catch { /* .env is optional */ }

process.env.TZ = 'Asia/Kolkata'

const env = process.env

export const TZ = 'Asia/Kolkata'

export const config = {
  webPassword: env.WEB_PASSWORD || '19092004',
  dataDir: path.resolve(env.DATA_DIR || './data'),
  webHost: env.WEB_HOST || '127.0.0.1',
  webPort: Number(env.WEB_PORT || 3000),
  cookieSecure: env.COOKIE_SECURE === 'true',
  // true only behind the Caddy proxy (public profile): login rate limits then use the real client IP
  trustProxy: env.TRUST_PROXY === 'true',
  logLevel: env.LOG_LEVEL || 'info',
  seedChatIds: (env.SEED_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
}

if (!Number.isInteger(config.webPort) || config.webPort <= 0) {
  console.error(`Invalid WEB_PORT: ${env.WEB_PORT}`)
  process.exit(1)
}
