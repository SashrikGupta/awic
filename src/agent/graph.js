// The LangGraph agent: route -> (context -> chat [-> image]) | image. Every run is traced
// to LangSmith when tracing is on. Gating happens before the graph in runAgent.
// Image requests: a leading image word ("imagine …") goes straight to `image`; anything
// else reaches `chat`, where Gemini can call the generate_image tool (it sees the quoted
// photo, so "make a diagram of this" works) and the run continues to `image`.
import { StateGraph, Annotation, START, END } from '@langchain/langgraph'
import { SystemMessage, HumanMessage } from '@langchain/core/messages'
import * as settings from '../settings.js'
import { recentMessages } from '../repos/messages.js'
import { readImage } from '../media/photos.js'
import { buildContext, buildUserText } from './prompt.js'
import { chatModel, withRetry, messageText, AgentError, AI_TIMEOUT_MS } from './llm.js'
import { generateImage } from './image.js'
import { countImagesTodayUtc } from '../repos/aiCalls.js'
import { findImageRequest, looksLikeImageRequest } from '../whatsapp/trigger.js'

const v = () => Annotation()

export const AgentState = Annotation.Root({
  // input
  source: v(),
  chatId: v(),
  prompt: v(),
  senderName: v(),
  quotedText: v(),
  imagePath: v(),
  imageNote: v(),
  excludeId: v(),
  systemPrompt: v(), // the chat's own prompt or the global one (set by runAgent)
  // working / output
  mode: v(), // 'chat' | 'image'
  imagePrompt: v(),
  imageCaption: v(),
  history: v(),
  reply: v(),
  imageFile: v(),
  model: v(),
  usage: v(),
})

function route(state) {
  if (settings.get('IMAGE_PROVIDER') !== 'off') {
    const imagePrompt = findImageRequest(state.prompt, settings.getList('IMAGE_TRIGGER_WORDS'))
    if (imagePrompt) return { mode: 'image', imagePrompt }
  }
  return { mode: 'chat' }
}

function loadContext(state) {
  if (!state.chatId) return { history: '' }
  const rows = recentMessages(state.chatId, settings.get('HISTORY_MESSAGES'), state.excludeId || null)
  return { history: buildContext(rows, settings.get('MAX_CONTEXT_CHARS'), settings.get('REPLY_PREFIX')) }
}

export const IMAGE_TOOL = {
  type: 'function',
  function: {
    name: 'generate_image',
    description:
      'Create a new picture and send it to the chat. Call this whenever the user asks you to make, draw, generate, give or send ' +
      'an image, picture, photo, drawing, diagram, poster, logo or similar. Do not call it to describe or answer questions about an existing photo.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'Detailed English description of the image to create: subject, layout, style, colours. If the user refers to a photo or ' +
            'earlier messages ("this", "the above"), describe the relevant content here, because the image model cannot see them. ' +
            'Keep any words to appear in the image few and short.',
        },
        caption: { type: 'string', description: 'Short caption to send with the image, in the language of the chat (max 15 words).' },
      },
      required: ['prompt'],
    },
  },
}

const IMAGE_TOOL_NOTE =
  'You can create images: when the user asks for a picture, drawing, diagram or any other image, call the generate_image tool ' +
  'instead of replying in text. Never say you cannot make images.'

async function chat(state, config) {
  const text = buildUserText(state)
  const img = state.imagePath ? readImage(state.imagePath) : null
  const content = img
    ? [
        { type: 'text', text },
        { type: 'image_url', image_url: `data:${img.mimeType};base64,${img.data.toString('base64')}` },
      ]
    : text
  const imagesOn = settings.get('IMAGE_PROVIDER') !== 'off'
  const system = (state.systemPrompt || settings.get('SYSTEM_PROMPT')) + (imagesOn ? `\n\n${IMAGE_TOOL_NOTE}` : '')
  const messages = [new SystemMessage(system), new HumanMessage({ content })]

  // A clear "make an image" request forces the tool call (the lite model often just says
  // "Sure, I'll make it!" otherwise); everything else leaves the choice to the model.
  const forceImage = imagesOn && looksLikeImageRequest(state.prompt)
  const res = await withRetry(({ withThinking }) => {
    const model = chatModel({ withThinking })
    const runnable = imagesOn ? model.bindTools([IMAGE_TOOL], forceImage ? { tool_choice: 'any' } : {}) : model
    return runnable.invoke(messages, { ...config, signal: AbortSignal.timeout(AI_TIMEOUT_MS) })
  })
  const usage = { input: res.usage_metadata?.input_tokens ?? null, output: res.usage_metadata?.output_tokens ?? null }

  const call = imagesOn && (res.tool_calls || []).find((c) => c.name === 'generate_image')
  // no fallback to the raw prompt: if Gemini declines to make an image, its text answer stands
  const imagePrompt = String(call?.args?.prompt || '').trim()
  if (imagePrompt) {
    return { mode: 'image', imagePrompt, imageCaption: String(call?.args?.caption || '').trim(), usage }
  }

  const reply = messageText(res).trim()
  if (!reply) throw new AgentError('blocked', 'Empty or blocked answer', { publicText: "Can't help with that one." })
  return { reply, model: settings.get('GEMINI_MODEL'), usage }
}

async function image(state) {
  // Daily image cap (UTC day, like Cloudflare's free Neurons), checked before any paid call.
  // Its error counts as a normal call ('image_capped'), since Gemini may already have run.
  const cap = settings.get('IMAGE_DAILY_CAP')
  if (countImagesTodayUtc() >= cap) {
    throw new AgentError('image_capped', `Daily image cap reached (${cap})`, { publicText: 'Daily image limit reached. Back after 05:30 IST!' })
  }
  try {
    const out = await generateImage(state.imagePrompt.slice(0, 2000))
    return { imageFile: out.file, model: out.model, reply: (state.imageCaption || state.imagePrompt).slice(0, 200) }
  } catch (err) {
    err.kind = 'image' // a failed attempt still counts toward the image cap
    err.model = `image/${settings.get('IMAGE_PROVIDER')}`
    throw err
  }
}

export const agentGraph = new StateGraph(AgentState)
  .addNode('route', route)
  .addNode('context', loadContext)
  .addNode('chat', chat)
  .addNode('image', image)
  .addEdge(START, 'route')
  .addConditionalEdges('route', (s) => (s.mode === 'image' ? 'image' : 'context'), ['image', 'context'])
  .addEdge('context', 'chat')
  .addConditionalEdges('chat', (s) => (s.mode === 'image' ? 'image' : END), ['image', END])
  .addEdge('image', END)
  .compile()
