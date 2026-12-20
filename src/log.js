import pino from 'pino'
import { config } from './config.js'

export const log = pino({
  level: config.logLevel,
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  // never let secrets reach the logs, even by accident
  redact: ['apiKey', '*.apiKey', 'password', '*.password', 'key', 'secret', '*.secret', '*.GEMINI_API_KEY'],
})
