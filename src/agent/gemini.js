// Direct Gemini generateContent calls (vision / JSON helpers that don't go through LangChain),
// on the Gemini key pool.
import * as settings from '../settings.js'
import { withKeyPool } from './keyPool.js'

/**
 * parts: Gemini content parts ({ text } | { inline_data: { mime_type, data } }).
 * Returns { text, usage: { input, output } }. HTTP errors carry err.status, so the pool can rotate.
 */
export async function geminiGenerate(parts, { json = false, maxOutputTokens = 1024, temperature = 0, timeoutMs = 60_000, model } = {}) {
  const base = (settings.get('GEMINI_BASE_URL') || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '')
  const name = model || settings.get('GEMINI_MODEL')
  return withKeyPool('gemini', async (key) => {
    const res = await fetch(`${base}/v1beta/models/${encodeURIComponent(name)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key.secret },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { ...(json ? { responseMimeType: 'application/json' } : {}), temperature, maxOutputTokens },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(`Gemini ${res.status}: ${String(body?.error?.message || '').slice(0, 300)}`)
      err.status = res.status
      throw err
    }
    return {
      text: (body?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(''),
      finishReason: body?.candidates?.[0]?.finishReason || body?.promptFeedback?.blockReason || null,
      usage: { input: body?.usageMetadata?.promptTokenCount ?? null, output: body?.usageMetadata?.candidatesTokenCount ?? null },
    }
  })
}
