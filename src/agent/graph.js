// The LangGraph agent. Every run is traced to LangSmith when tracing is on; gating happens
// before the graph in runAgent.
//
//   route ──(leading image word, no library, no photo)──────────────► tools ─► END
//     └──► context ─► orchestrator ──(tool calls)──► tools ─► END
//                          └──(plain answer)──────────────────────────────► END
//
// The orchestrator (Gemini, one call per turn) sees a 5-layer context:
//   1. instructions: the chat's system prompt (or the global one) + tool rules
//   2. long-term memory: notes members explicitly asked it to remember (<= 1500 tokens)
//   3. reference library index: names + descriptions of the chat's images (max 3)
//   4. the last HISTORY_MESSAGES chat messages
//   5. the current message (+ the attached or quoted photo)
// and can answer in text, or call up to 3 tools (max 2 images) per turn:
//   generate_image (text-to-image), edit_image (image-to-image with the photo and/or library
//   images, max 4 inputs), update_memory (offered only when the user asked to remember/forget).
import fs from 'node:fs'
import { StateGraph, Annotation, START, END } from '@langchain/langgraph'
import { SystemMessage, HumanMessage } from '@langchain/core/messages'
import * as settings from '../settings.js'
import { log } from '../log.js'
import { recentMessages } from '../repos/messages.js'
import { listRefs, findRefs, tilesOf, findTile } from '../repos/library.js'
import { listNotes, addNote, deleteNote, hasMemoryIntent, memoryTokens, MEMORY_TOKEN_CAP } from '../repos/memory.js'
import { readImage, absMedia } from '../media/photos.js'
import { toJpeg } from '../media/images.js'
import { buildContext, buildUserText } from './prompt.js'
import { chatModel, withRetry, messageText, AgentError, AI_TIMEOUT_MS, toAgentError } from './llm.js'
import { generateImage, editAvailable, MAX_INPUT_IMAGES } from './image.js'
import { countImagesTodayUtc } from '../repos/aiCalls.js'
import { findImageRequest, looksLikeImageRequest } from '../whatsapp/trigger.js'

const logger = log.child({ mod: 'graph' })

export const MAX_TOOL_CALLS = 3
export const MAX_IMAGES_PER_TURN = 2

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
  // working
  history: v(),
  library: v(), // ref_images rows
  memory: v(), // memory_notes rows
  memoryTool: v(), // true when the user explicitly asked to remember / forget
  toolCalls: v(), // [{ name, args }]
  usage: v(),
  // output
  outputs: v(), // [{ type: 'text', text } | { type: 'image', file, caption }]
  calls: v(), // rows for ai_calls: [{ kind, model, status, error? }]
  error: v(), // AgentError when something failed (outputs may still hold earlier results)
})

const imagesOn = () => settings.get('IMAGE_PROVIDER') !== 'off'

function route(state) {
  // "imagine a cat on a bike": straight to the image model, no Gemini call. Only when there
  // is nothing the orchestrator could add (no library to pick from, no photo to edit).
  if (imagesOn() && !state.imagePath && !(state.chatId && listRefs(state.chatId).length)) {
    const prompt = findImageRequest(state.prompt, settings.getList('IMAGE_TRIGGER_WORDS'))
    if (prompt) return { toolCalls: [{ name: 'generate_image', args: { prompt } }] }
  }
  return { toolCalls: null }
}

function loadContext(state) {
  if (!state.chatId) return { history: '', library: [], memory: [], memoryTool: false }
  const rows = recentMessages(state.chatId, settings.get('HISTORY_MESSAGES'), state.excludeId || null)
  return {
    history: buildContext(rows, settings.get('MAX_CONTEXT_CHARS'), settings.get('REPLY_PREFIX')),
    library: listRefs(state.chatId),
    memory: listNotes(state.chatId),
    memoryTool: state.source !== 'cron' && hasMemoryIntent(state.prompt),
  }
}

// ---------- tools ----------

const captionParam = { type: 'string', description: 'Short caption to send with the image, in the language of the chat (max 15 words).' }

export const IMAGE_TOOL = {
  type: 'function',
  function: {
    name: 'generate_image',
    description:
      'Create a brand-new picture from a text description and send it to the chat. Call this whenever the user asks you to make, draw, generate, ' +
      'give or send an image, picture, photo, drawing, diagram, poster, logo or similar that does not need any existing image. ' +
      'Do not call it to describe or answer questions about an existing photo.',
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
        caption: captionParam,
      },
      required: ['prompt', 'caption'],
    },
  },
}

function editTool(hasPhoto, library) {
  const names = library.map((r) => {
    const t = tilesOf(r)
    return t.length ? `"${r.name}:<tile label>" (one subject of the ${r.name} collage, e.g. "${r.name}:${t[0].label}") or "${r.name}" (whole collage)` : `"${r.name}"`
  }).join(', ')
  const sources = [
    hasPhoto
      ? '"photo" = the picture attached to or quoted by this message. Include it ONLY when the user wants that picture changed ("make this…", "change his shirt", "add X to it"); for a new scene leave it out, even if the message replies to an earlier picture'
      : null,
    names ? `reference library: ${names}` : null,
  ].filter(Boolean).join('; ')
  return {
    type: 'function',
    function: {
      name: 'edit_image',
      description:
        'Make a picture FROM existing images: edit or restyle the photo in this message, or put people / characters / places / logos from the ' +
        'reference library into a new scene. The image model sees only the input images plus your prompt.',
      parameters: {
        type: 'object',
        properties: {
          images: {
            type: 'array',
            items: { type: 'string' },
            description:
              `Input images in order, max ${MAX_INPUT_IMAGES}, one per subject. Choices: ${sources}. ` +
              'For people or things from a collage, pass each one\'s own tile, never the whole collage, unless more than 4 subjects are needed.',
          },
          prompt: {
            type: 'string',
            description:
              'English instructions for the image model, referring to each input in curly braces exactly as you passed it. For a NEW scene, start with ' +
              'the scene, never with an input: "A brand-new wide cartoon illustration of <setting> with exactly <N> characters. On the left, the man ' +
              'from {org_people:Devam Patel} (<his hair, glasses, clothes from the library description>) <doing what, with what expression>; next to ' +
              'him the man from {org_people:Kshitij Trivedi} (...) ...; on the right the robot from {chaatbot} (...) .... Keep each character\'s face, ' +
              'hair, glasses and outfit exactly as in their reference, same art style." To change the attached photo itself, describe the change ' +
              'instead: "Change {photo} so that ...".',
          },
          caption: captionParam,
        },
        required: ['images', 'prompt', 'caption'],
      },
    },
  }
}

const MEMORY_TOOL = {
  type: 'function',
  function: {
    name: 'update_memory',
    description:
      "Save or delete a long-term note for this chat. Use it ONLY because the user explicitly asked you to remember / not forget something " +
      '(action "add") or to forget something (action "remove"). Never save anything on your own.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove'] },
        text: { type: 'string', description: 'For add: one short, self-contained fact in English, naming who / what it is about (max 300 characters).' },
        note_id: { type: 'integer', description: 'For remove: the number of the note to delete, from the memory list.' },
        reply: { type: 'string', description: 'Short confirmation to send in the chat, in the language of the chat.' },
      },
      required: ['action', 'reply'],
    },
  },
}

const ordinal = (i) => ['the first image', 'the second image', 'the third image', 'the fourth image'][i]

/** Context layers 1-3 as one system message. */
export function buildSystem(state, { canImage, canEdit }) {
  const parts = [state.systemPrompt || settings.get('SYSTEM_PROMPT')]
  if (canImage) {
    parts.push(
      'You can create images: when the user asks for a picture, drawing, diagram or any other image, call an image tool instead of replying in text. ' +
        'Never say you cannot make images. ' +
        (canEdit
          ? 'Use edit_image when the picture must use the photo in this message or anything from the reference library (people, places, logos). ' +
            'If anyone or anything from the reference library appears in the picture, you MUST use edit_image with their tiles, never generate_image. ' +
            'Use generate_image only for pictures with none of them. '
          : '') +
        `At most ${MAX_IMAGES_PER_TURN} images per message.`,
    )
  }
  const memory = state.memory || []
  if (memory.length) {
    parts.push(`Long-term memory of this chat (facts members asked you to remember; use them when relevant):\n${memory.map((n) => `[${n.id}] ${n.text}`).join('\n')}`)
  }
  if (state.memoryTool) {
    parts.push(
      `The user asked you to remember or forget something: call update_memory (add one short fact, or remove a note by its number). ` +
        `Memory holds ${MEMORY_TOKEN_CAP} tokens in total; ${memoryTokens(state.chatId)} are used.`,
    )
  }
  const library = state.library || []
  if (canEdit && library.length) {
    parts.push(
      `Reference library of this chat (pass these names to edit_image; you only see the descriptions, not the images):\n` +
        library.map((r) => {
          const tiles = tilesOf(r)
          const line = `- ${r.name}: ${r.description.replace(/\s+/g, ' ')}`
          return tiles.length ? `${line}\n  Single tiles, pass as "${r.name}:<label>": ${tiles.map((t) => t.label).join(', ')}` : line
        }).join('\n'),
    )
  }
  return parts.join('\n\n')
}

async function orchestrator(state, config) {
  const text = buildUserText(state)
  const img = state.imagePath ? readImage(state.imagePath) : null
  const content = img
    ? [
        { type: 'text', text },
        { type: 'image_url', image_url: `data:${img.mimeType};base64,${img.data.toString('base64')}` },
      ]
    : text
  const canImage = imagesOn()
  const canEdit = canImage && editAvailable() && !!(img || state.library?.length)
  const tools = [
    ...(canImage ? [IMAGE_TOOL] : []),
    ...(canEdit ? [editTool(!!img, state.library || [])] : []),
    ...(state.memoryTool && state.chatId ? [MEMORY_TOOL] : []),
  ]
  const messages = [new SystemMessage(buildSystem(state, { canImage, canEdit })), new HumanMessage({ content })]

  // A clear "make an image" request forces a tool call (the lite model often just says
  // "Sure, I'll make it!" otherwise); everything else leaves the choice to the model.
  const force = canImage && looksLikeImageRequest(state.prompt)
  const res = await withRetry(({ withThinking }) => {
    const model = chatModel({ withThinking })
    const runnable = tools.length ? model.bindTools(tools, force ? { tool_choice: 'any' } : {}) : model
    return runnable.invoke(messages, { ...config, signal: AbortSignal.timeout(AI_TIMEOUT_MS) })
  })
  const usage = { input: res.usage_metadata?.input_tokens ?? null, output: res.usage_metadata?.output_tokens ?? null }

  const allowed = new Set(tools.map((t) => t.function.name))
  const toolCalls = (res.tool_calls || []).filter((c) => allowed.has(c.name)).map((c) => ({ name: c.name, args: c.args || {} }))
  if (toolCalls.length) return { toolCalls, usage }

  const reply = messageText(res).trim()
  if (!reply) throw new AgentError('blocked', 'Empty or blocked answer', { publicText: "Can't help with that one." })
  return {
    usage,
    outputs: [{ type: 'text', text: reply }],
    calls: [{ kind: 'text', model: settings.get('GEMINI_MODEL'), status: 'ok' }],
  }
}

/**
 * Inputs for edit_image, in order, max 4: "photo", a library name ("chaatbot" = whole image),
 * "entry:tile" ("org_people:Devam" = that subject's crop) or a bare tile label ("Devam").
 * Returns { buffers, names (each a list of aliases for the prompt's {braces}), used (for the log) }.
 */
async function resolveInputs(state, wanted) {
  const buffers = []
  const names = []
  const used = []
  const files = new Set()
  const library = state.library || listRefs(state.chatId)
  const list = (Array.isArray(wanted) ? wanted : [wanted]).map((n) => String(n || '').trim().replace(/^\{|\}$/g, '')).filter(Boolean)
  for (const raw of list) {
    if (buffers.length >= MAX_INPUT_IMAGES) break
    if (raw.toLowerCase() === 'photo') {
      const img = state.imagePath && !files.has('photo') ? readImage(state.imagePath) : null
      if (!img) continue
      files.add('photo')
      buffers.push((await toJpeg(img.data)).buffer)
      names.push(['photo'])
      used.push('photo')
      continue
    }
    let ref = null
    let tile = null
    const m = /^([^:]+):\s*(.+)$/.exec(raw)
    if (m) {
      // "entry:tile": that tile, else the same label in any entry; never the whole collage by mistake
      ;[ref] = findRefs(state.chatId, [m[1]])
      tile = ref ? findTile(ref, m[2]) : null
      if (!tile) ({ ref, tile } = findAnyTile(library, m[2]) || { ref: null, tile: null })
    } else {
      ;[ref] = findRefs(state.chatId, [raw])
      if (!ref) ({ ref, tile } = findAnyTile(library, raw) || {})
    }
    if (!ref) continue
    const file = tile ? tile.path : ref.path
    if (files.has(file)) continue
    try {
      buffers.push(fs.readFileSync(absMedia(file)))
    } catch (err) {
      logger.warn({ ref: ref.name, tile: tile?.label, err: err.message }, 'library image missing')
      continue
    }
    files.add(file)
    names.push(tile ? [raw, `${ref.name}:${tile.label}`, tile.label, tile.label.split(' ')[0]] : [raw, ref.name])
    used.push(tile ? `${ref.name}:${tile.label}` : ref.name)
  }
  return { buffers, names, used }
}

function findAnyTile(library, query) {
  for (const ref of library) {
    const tile = findTile(ref, query)
    if (tile) return { ref, tile }
  }
  return null
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** "{org_people:Devam}" / "{Devam}" -> "the first image"; unknown {x} lose their braces. names[i] is a name or a list of aliases. */
export function bindNames(prompt, names) {
  let out = String(prompt || '')
  names.forEach((n, i) => {
    const aliases = [...new Set((Array.isArray(n) ? n : [n]).filter(Boolean))].sort((a, b) => b.length - a.length)
    for (const a of aliases) out = out.replace(new RegExp(`\\{\\s*${escapeRe(a).replace(/:/g, '\\s*:\\s*')}\\s*\\}`, 'gi'), ordinal(i))
  })
  return out.replace(/\{([^{}]{1,60})\}/g, (_, x) => x.replace(/^[^:]*:\s*/, ''))
}

/**
 * Library subjects named in the user's message, in order of mention (max 4): tiles by full label or
 * first name ("Sana" -> "org_people:Sana Narmawala"), whole entries by name ("chaatbot").
 */
export function mentionedSubjects(text, library) {
  const t = ` ${String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `
  const found = []
  for (const ref of library || []) {
    const tiles = tilesOf(ref)
    if (!tiles.length) {
      const i = t.indexOf(` ${ref.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `)
      if (i >= 0) found.push({ key: ref.name, names: [ref.name], at: i })
      continue
    }
    for (const tile of tiles) {
      const first = tile.label.split(' ')[0]
      const at = [tile.label, first].filter((n) => n.length >= 3).map((n) => t.indexOf(` ${n.toLowerCase()} `)).filter((i) => i >= 0)
      if (at.length) found.push({ key: `${ref.name}:${tile.label}`, names: [tile.label, first], at: Math.min(...at) })
    }
  }
  return found.sort((a, b) => a.at - b.at).slice(0, MAX_INPUT_IMAGES)
}

/** "Sana Narmawala wearing …" -> "the character from {org_people:Sana Narmawala} wearing …" (first mention of each). */
function namesToBraces(prompt, subjects) {
  let out = String(prompt || '')
  for (const s of subjects) {
    for (const n of [...s.names].sort((a, b) => b.length - a.length)) {
      const re = new RegExp(`\\b${escapeRe(n)}\\b`, 'i')
      if (re.test(out)) {
        out = out.replace(re, `the character from {${s.key}}`)
        break
      }
    }
  }
  return out
}

function memoryCall(state, args) {
  const reply = String(args.reply || '').trim().slice(0, 300)
  if (args.action === 'remove') {
    const removed = deleteNote(args.note_id, state.chatId)
    return removed ? reply || 'Done, forgotten.' : "I couldn't find that in my memory."
  }
  const r = addNote(state.chatId, String(args.text || '').slice(0, 300), state.senderName)
  if (r.error === 'full') return `My memory for this chat is full (${MEMORY_TOKEN_CAP} tokens). Ask me to forget something first, or the owner can clear notes on the dashboard.`
  if (r.error) return "I couldn't save that, say it again in one short line."
  return reply || 'Got it, I will remember that.'
}

async function tools(state) {
  const outputs = []
  const calls = []
  let error = null
  let images = 0
  let memoryUsed = false
  const madeNow = { image: 0, edit: 0 }

  for (let call of (state.toolCalls || []).slice(0, MAX_TOOL_CALLS)) {
    let args = call.args || {}
    if (call.name === 'update_memory') {
      if (!state.memoryTool) continue // never offered = never applied
      memoryUsed = true
      outputs.push({ type: 'text', text: memoryCall(state, args) })
      continue
    }
    if (error || images >= MAX_IMAGES_PER_TURN) continue
    images++

    // safeguard: a text-to-image call for a picture of library people / characters becomes image-to-image
    if (call.name === 'generate_image' && editAvailable() && state.chatId) {
      const subjects = mentionedSubjects(state.prompt, state.library || listRefs(state.chatId))
      if (subjects.length) {
        logger.info({ chatId: state.chatId, subjects: subjects.map((s) => s.key) }, 'generate_image switched to edit_image (library subjects named)')
        call = { name: 'edit_image', args: { ...args, images: subjects.map((s) => s.key), prompt: namesToBraces(args.prompt, subjects) } }
        args = call.args
      }
    }

    let edit = call.name === 'edit_image' && editAvailable()
    let inputs = { buffers: [], names: [], used: [] }
    if (edit) {
      inputs = await resolveInputs(state, args.images)
      if (!inputs.buffers.length) edit = false // nothing usable: make it from text alone
    }
    const kind = edit ? 'edit' : 'image'
    let prompt = (edit ? bindNames(args.prompt, inputs.names) : bindNames(args.prompt, [])).trim().slice(0, 2000)
    // A new scene from library references: klein copies the first input unless the prompt opens by
    // asking for a brand-new picture with a fixed number of characters (tested on the founders grid).
    if (edit && inputs.used.length && !inputs.used.includes('photo') && !/^a brand-new/i.test(prompt)) {
      const n = inputs.used.length
      const words = ['', 'one', 'two', 'three', 'four']
      prompt = (n > 1
        ? `A brand-new wide illustration with exactly ${words[n]} characters together in one scene, one from each reference image. `
        : 'A brand-new illustration of the character from the first image in a new scene. ') + prompt
    }
    // library references are framed tiles with names and speech bubbles: never copy those into the picture
    if (edit && inputs.used.some((u) => u !== 'photo') && !/speech bubble|borders?|frames?/i.test(prompt)) {
      prompt = `${prompt} Do not include any picture frames, borders, text or speech bubbles from the reference images.`.slice(0, 2000)
    }
    const detail = `${edit ? `inputs: ${inputs.used.join(', ')} | ` : ''}prompt: ${prompt}`
    const caption = String(args.caption || '').trim()
    if (!prompt) continue

    // daily caps (UTC day, like Cloudflare's free Neurons), checked before any paid call
    const cap = settings.get(edit ? 'EDIT_DAILY_CAP' : 'IMAGE_DAILY_CAP')
    if (countImagesTodayUtc(Date.now(), kind) + madeNow[kind] >= cap) {
      error = new AgentError('image_capped', `Daily ${edit ? 'image-to-image' : 'image'} cap reached (${cap})`, {
        publicText: `Daily ${edit ? 'photo edit' : 'image'} limit reached. Back after 05:30 IST!`,
      })
      calls.push({ kind: 'text', model: settings.get('GEMINI_MODEL'), status: 'image_capped', error: error.message })
      continue
    }
    madeNow[kind]++
    try {
      const out = await generateImage(prompt, { inputs: inputs.buffers })
      // no caption: the text-to-image prompt reads fine; an edit prompt ("the first image…") does not
      outputs.push({ type: 'image', file: out.file, caption: (caption || (edit ? '✨' : prompt)).slice(0, 200) })
      calls.push({ kind, model: out.model, status: 'ok', detail })
      logger.info({ chatId: state.chatId, kind, detail: detail.slice(0, 600) }, 'image made')
    } catch (err) {
      error = toAgentError(err)
      calls.push({ kind, model: `image/${settings.get('IMAGE_PROVIDER')}`, status: error.status, error: error.message, detail })
    }
  }

  if (!outputs.length && !error) error = new AgentError('blocked', 'No usable tool call', { publicText: "Couldn't make that one, try rewording it." })
  // the Gemini call itself, when no image row stands for it
  if (!calls.length) {
    calls.push(outputs.length
      ? { kind: memoryUsed ? 'memory' : 'text', model: settings.get('GEMINI_MODEL'), status: 'ok' }
      : { kind: 'text', model: settings.get('GEMINI_MODEL'), status: error.status, error: error.message })
  }
  return { outputs, calls, error }
}

export const agentGraph = new StateGraph(AgentState)
  .addNode('route', route)
  .addNode('context', loadContext)
  .addNode('orchestrator', orchestrator)
  .addNode('tools', tools)
  .addEdge(START, 'route')
  .addConditionalEdges('route', (s) => (s.toolCalls?.length ? 'tools' : 'context'), ['tools', 'context'])
  .addEdge('context', 'orchestrator')
  .addConditionalEdges('orchestrator', (s) => (s.toolCalls?.length ? 'tools' : END), ['tools', END])
  .addEdge('tools', END)
  .compile()
