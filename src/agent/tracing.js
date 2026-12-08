// LangSmith tracing driven by the Settings tab (not env vars), so keys can change
// at runtime. Returns callbacks to pass to graph.invoke.
import { LangChainTracer } from '@langchain/core/tracers/tracer_langchain'
import { Client } from 'langsmith'
import * as settings from '../settings.js'
import { log } from '../log.js'

let cached = { sig: null, client: null }

function client() {
  const apiKey = settings.get('LANGSMITH_API_KEY')
  const apiUrl = settings.get('LANGSMITH_ENDPOINT')
  const sig = `${apiKey}|${apiUrl}`
  if (cached.sig !== sig) cached = { sig, client: new Client({ apiKey, apiUrl }) }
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
