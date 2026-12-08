// The LangGraph agent: route -> (context -> chat) | image. Every run is traced to
// LangSmith when tracing is on. Gating happens before the graph in runAgent.
import { StateGraph, Annotation, START, END } from '@langchain/langgraph'
import { SystemMessage, HumanMessage } from '@langchain/core/messages'
import * as settings from '../settings.js'
import { recentMessages } from '../repos/messages.js'
import { readImage } from '../media/photos.js'
import { buildContext, buildUserText } from './prompt.js'
import { chatModel, withRetry, messageText, AgentError, AI_TIMEOUT_MS } from './llm.js'
import { generateImage } from './image.js'
import { findImageRequest } from '../whatsapp/trigger.js'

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
  // working / output
  mode: v(), // 'chat' | 'image'
  imagePrompt: v(),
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

async function chat(state, config) {
  const text = buildUserText(state)
  const img = state.imagePath ? readImage(state.imagePath) : null
  const content = img
    ? [
        { type: 'text', text },
        { type: 'image_url', image_url: `data:${img.mimeType};base64,${img.data.toString('base64')}` },
      ]
    : text
  const messages = [new SystemMessage(settings.get('SYSTEM_PROMPT')), new HumanMessage({ content })]

  const res = await withRetry(({ withThinking }) =>
    chatModel({ withThinking }).invoke(messages, { ...config, signal: AbortSignal.timeout(AI_TIMEOUT_MS) }),
  )
  const reply = messageText(res).trim()
  if (!reply) throw new AgentError('blocked', 'Empty or blocked answer', { publicText: "Can't help with that one." })
  return {
    reply,
    model: settings.get('GEMINI_MODEL'),
    usage: { input: res.usage_metadata?.input_tokens ?? null, output: res.usage_metadata?.output_tokens ?? null },
  }
}

async function image(state) {
  const out = await generateImage(state.imagePrompt)
  return { imageFile: out.file, model: out.model, reply: state.imagePrompt.slice(0, 200) }
}

export const agentGraph = new StateGraph(AgentState)
  .addNode('route', route)
  .addNode('context', loadContext)
  .addNode('chat', chat)
  .addNode('image', image)
  .addEdge(START, 'route')
  .addConditionalEdges('route', (s) => (s.mode === 'image' ? 'image' : 'context'), ['image', 'context'])
  .addEdge('context', 'chat')
  .addEdge('chat', END)
  .addEdge('image', END)
  .compile()
