// LangSmith tracing driven by the Settings tab (not env vars), so keys can change
// at runtime. Returns callbacks to pass to graph.invoke.
import { LangChainTracer } from '@langchain/core/tracers/tracer_langchain'
import { Client } from 'langsmith'
import * as settings from '../settings.js'
import { log } from '../log.js'

let cached = { sig: null, client: null }

/** Replaces base64 data URLs anywhere in a trace payload with a short placeholder. */
export function stripImages(value) {
  if (typeof value === 'string') return value.startsWith('data:') && value.length > 200 ? `[image omitted, ${value.length} chars]` : value
  if (Array.isArray(value)) return value.map(stripImages)
  if (value && typeof value === 'object') {
    if (Buffer.isBuffer(value)) return `[binary omitted, ${value.length} bytes]`
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = stripImages(v)
    return out
  }
  return value
}

function client() {
  const apiKey = settings.get('LANGSMITH_API_KEY')
  const apiUrl = settings.get('LANGSMITH_ENDPOINT')
  const sig = `${apiKey}|${apiUrl}`
  if (cached.sig !== sig) {
    cached = {
      sig,
      client: new Client({
        apiKey,
        apiUrl,
        // pending traces are held in memory: never let a slow LangSmith eat the 512 MB container
        maxIngestMemoryBytes: 16 * 1024 * 1024,
        // photos are sent to Gemini as base64 data URLs; keep them out of traces (size + privacy)
        hideInputs: stripImages,
      }),
    }
  }
  return cached.client
}

export function tracingEnabled() {
  return settings.get('LANGSMITH_TRACING') && !!settings.get('LANGSMITH_API_KEY')
}

export function tracingCallbacks() {
  if (!tracingEnabled()) return []
  try {
    return [new LangChainTracer({ projectName: settings.get('LANGSMITH_PROJECT') || 'awic', client: client() })]
  } catch (err) {
    log.warn({ err: err.message }, 'LangSmith tracer unavailable')
    return []
  }
}

/** Flush pending trace batches on shutdown. */
export async function flushTraces() {
  try {
    await cached.client?.awaitPendingTraceBatches()
  } catch { /* best effort */ }
}
