/**
 * Dev Proxy — Cloudflare Worker
 *
 * Replaces paid Claude/Perplexity APIs with free Groq (Llama 3.3 70B) + Tavily search.
 * Used in DEV mode via the toggle pill in Wandr and Spyke.
 *
 * Routes:
 *   POST /anthropic/v1/messages       → Groq (Llama 3.3 70B), handles tool loop + streaming
 *   POST /perplexity/chat/completions → Groq (OpenAI passthrough)
 *   GET  /stats                       → Tavily quota info
 *
 * Secrets (set via: npx wrangler secret put <NAME>):
 *   GROQ_API_KEY
 *   TAVILY_API_KEY
 */

const GROQ_MODEL   = 'llama-3.3-70b-versatile'
const GROQ_URL     = 'https://api.groq.com/openai/v1/chat/completions'
const TAVILY_URL   = 'https://api.tavily.com/search'
const TAVILY_LIMIT = 1000

const ALLOWED_ORIGINS = [
  'https://danforthhh.github.io',
  'http://localhost:5173',
  'http://localhost:4173',
  'http://localhost:3000',
]

// ─── CORS ─────────────────────────────────────────────────────────────────────

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : null
  if (!allowed) return null
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  }
}

function withCors(response, cors) {
  if (!cors) return response
  const headers = new Headers(response.headers)
  for (const [k, v] of Object.entries(cors)) headers.set(k, v)
  return new Response(response.body, { status: response.status, headers })
}

function jsonResponse(data, cors, status = 200) {
  const headers = { 'Content-Type': 'application/json', ...(cors ?? {}) }
  return new Response(JSON.stringify(data), { status, headers })
}

// ─── Format translation helpers ───────────────────────────────────────────────

function extractSystemPrompt(body) {
  const sys = body.system
  if (!sys) return ''
  if (typeof sys === 'string') return sys
  return sys.filter(b => b.type === 'text').map(b => b.text).join('\n')
}

function flattenContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content)
  return content.map(block => {
    if (block.type === 'text') return block.text
    if (block.type === 'image') return '[Image attached — vision not available in DEV mode]'
    if (block.type === 'document') return '[PDF attached — not available in DEV mode]'
    if (block.type === 'tool_use') return `[Tool call: ${block.name}(${JSON.stringify(block.input)})]`
    if (block.type === 'tool_result') {
      const text = Array.isArray(block.content)
        ? block.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
        : String(block.content ?? '')
      return `[Tool result]\n${text}`
    }
    return ''
  }).filter(Boolean).join('\n')
}

function toGroqMessages(systemPrompt, messages) {
  const result = []
  if (systemPrompt) result.push({ role: 'system', content: systemPrompt })
  for (const msg of messages) {
    result.push({ role: msg.role, content: flattenContent(msg.content) })
  }
  return result
}

function buildAnthropicResponse(text) {
  return {
    id: `msg_dev_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    model: GROQ_MODEL,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  }
}

// ─── Groq call ────────────────────────────────────────────────────────────────

async function callGroq(messages, maxTokens, groqKey, stream = false, retries = 3) {
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${groqKey}`,
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages,
      max_tokens: Math.min(maxTokens, 8192), // Groq cap
      stream,
    }),
  })

  // Rate-limited — wait the exact time Groq tells us, then retry
  if (res.status === 429 && retries > 0) {
    const retryAfter = Math.min(parseFloat(res.headers.get('retry-after') ?? '2'), 30) // cap at 30s max
    const waitMs = Math.ceil(retryAfter * 1000) + 300 // small buffer
    await new Promise(r => setTimeout(r, waitMs))
    return callGroq(messages, maxTokens, groqKey, stream, retries - 1)
  }

  if (!res.ok) {
    const err = await res.text()
    throw new Error(`Groq error ${res.status}: ${err}`)
  }
  return res
}

// ─── Web search (Tavily → DuckDuckGo fallback) ────────────────────────────────

async function incrementStat(env, field) {
  if (!env.STATS) return
  try {
    const now   = new Date()
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    const key   = `stats:${month}`
    const cur   = (await env.STATS.get(key, 'json')) ?? { tavilySearches: 0, ddgSearches: 0, totalRequests: 0 }
    cur[field] = (cur[field] ?? 0) + 1
    await env.STATS.put(key, JSON.stringify(cur), { expirationTtl: 60 * 60 * 24 * 40 }) // 40 days
  } catch { /* non-fatal */ }
}

async function tavilySearch(query, tavilyKey, env) {
  if (!tavilyKey) return null
  try {
    const res = await fetch(TAVILY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: tavilyKey, query, max_results: 5 }),
    })
    if (!res.ok) return null
    const data = await res.json()
    await incrementStat(env, 'tavilySearches')
    return (data.results ?? []).map(r => ({ title: r.title, url: r.url, snippet: r.content ?? '' }))
  } catch { return null }
}

async function duckduckgoSearch(query, env) {
  try {
    const res = await fetch(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; dev-proxy/1.0)' } }
    )
    if (!res.ok) return []
    const html = await res.text()
    const results = []
    const titleRe  = /<a class="result__a"[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g
    const snippetRe = /<a class="result__snippet"[^>]*>([^<]+)<\/a>/g
    const titles   = [...html.matchAll(titleRe)].slice(0, 5)
    const snippets = [...html.matchAll(snippetRe)].slice(0, 5)
    for (let i = 0; i < titles.length; i++) {
      results.push({ title: titles[i][2].trim(), url: titles[i][1], snippet: snippets[i]?.[1]?.trim() ?? '' })
    }
    await incrementStat(env, 'ddgSearches')
    return results
  } catch { return [] }
}

async function webSearch(query, tavilyKey, env) {
  const results = await tavilySearch(query, tavilyKey, env)
  if (results && results.length > 0) return results
  return duckduckgoSearch(query, env)
}

async function webFetch(url) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; dev-proxy/1.0)' } })
    if (!res.ok) return `Error fetching ${url}: HTTP ${res.status}`
    const html = await res.text()
    return html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 8000)
  } catch (e) { return `Error: ${e.message}` }
}

// ─── Agentic tool-use loop ────────────────────────────────────────────────────

const TOOL_PROTOCOL = `TOOL PROTOCOL — YOU MUST FOLLOW THIS EXACTLY:
Before answering, search for real current data. To trigger a search, output this JSON alone on its own line:
{"__tool__":"web_search","query":"exact query here"}
To fetch a page:
{"__tool__":"web_fetch","url":"https://example.com"}
Rules:
- ALWAYS search before answering. Never guess or make up data.
- You may search multiple times to gather enough information.
- When done searching, write your FINAL ANSWER with NO tool markers in it.
- Tool markers must appear on their own line, not inside code blocks.`

function extractToolCalls(text) {
  const calls = []
  // Match bare JSON lines AND JSON inside markdown code fences
  const cleaned = text
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
  for (const line of cleaned.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('{') || !t.includes('__tool__')) continue
    try { const p = JSON.parse(t); if (p.__tool__ && (p.query || p.url)) calls.push(p) } catch {}
  }
  return calls
}

function stripToolMarkers(text) {
  return text.split('\n')
    .filter(line => {
      const t = line.trim()
      if (!t.startsWith('{') || !t.includes('__tool__')) return true
      try { return !JSON.parse(t).__tool__ } catch { return true }
    })
    .join('\n')
    .trim()
}

async function runToolLoop(systemPrompt, messages, maxTokens, groqKey, tavilyKey, env) {
  const systemWithTools = [TOOL_PROTOCOL, systemPrompt].filter(Boolean).join('\n\n')
  const groqMessages = toGroqMessages(systemWithTools, messages)
  let lastText = ''

  // Cap tokens per iteration — research tasks don't need full 8k output
  const iterTokens = Math.min(maxTokens, 2048)

  for (let i = 0; i < 6; i++) {
    const res  = await callGroq(groqMessages, iterTokens, groqKey, false)
    const data = await res.json()
    const text = data.choices?.[0]?.message?.content ?? ''
    lastText = text

    const toolCalls = extractToolCalls(text)
    if (toolCalls.length === 0) return stripToolMarkers(text)

    // Execute tool calls
    const toolResults = []
    for (const call of toolCalls) {
      let result
      if (call.__tool__ === 'web_search') {
        const hits = await webSearch(call.query ?? '', tavilyKey, env)
        result = hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.url}\n${h.snippet}`).join('\n\n')
      } else if (call.__tool__ === 'web_fetch') {
        result = await webFetch(call.url ?? '')
      } else {
        result = `Unknown tool: ${call.__tool__}`
      }
      toolResults.push({ label: call.query || call.url, result })
    }

    groqMessages.push({ role: 'assistant', content: text })
    const resultsBlock = toolResults.map(r => `Search: "${r.label}"\n${r.result}`).join('\n\n---\n\n')
    groqMessages.push({ role: 'user', content: `[TOOL RESULTS]\n${resultsBlock}\n\nNow write your FINAL ANSWER (no tool markers).` })
  }

  // Max iterations reached — return whatever the model last produced
  return stripToolMarkers(lastText)
}

// ─── Streaming: Groq SSE → Anthropic SSE ─────────────────────────────────────

function groqStreamToAnthropic(groqStream) {
  const msgId = `msg_dev_${Date.now()}`
  const encoder = new TextEncoder()

  function evt(type, data) {
    return encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  const { readable, writable } = new TransformStream()
  const writer = writable.getWriter()

  ;(async () => {
    await writer.write(evt('message_start', {
      type: 'message_start',
      message: { id: msgId, type: 'message', role: 'assistant', content: [], model: GROQ_MODEL, stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } },
    }))
    await writer.write(evt('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
    await writer.write(evt('ping', { type: 'ping' }))

    const reader  = groqStream.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let outputTokens = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const raw = trimmed.slice(5).trim()
          if (raw === '[DONE]') break
          try {
            const chunk   = JSON.parse(raw)
            const content = chunk.choices?.[0]?.delta?.content ?? ''
            if (content) {
              outputTokens++
              await writer.write(evt('content_block_delta', {
                type: 'content_block_delta', index: 0,
                delta: { type: 'text_delta', text: content },
              }))
            }
          } catch {}
        }
      }
    } finally {
      reader.releaseLock()
    }

    await writer.write(evt('content_block_stop', { type: 'content_block_stop', index: 0 }))
    await writer.write(evt('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } }))
    await writer.write(evt('message_stop', { type: 'message_stop' }))
    await writer.close()
  })()

  return readable
}

// ─── Main handler ─────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || ''
    const cors   = corsHeaders(origin)

    if (!cors && origin) return new Response('Forbidden', { status: 403 })
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors ?? {} })

    const url  = new URL(request.url)
    const path = url.pathname

    // ── GET /stats ────────────────────────────────────────────────────────────
    if (request.method === 'GET' && path === '/stats') {
      const now       = new Date()
      const month     = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
      const resetDate = new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString().slice(0, 10)
      const stored    = env.STATS ? await env.STATS.get(`stats:${month}`, 'json') : null
      const s         = stored ?? { tavilySearches: 0, ddgSearches: 0, totalRequests: 0 }
      return jsonResponse({ ...s, limit: TAVILY_LIMIT, remaining: TAVILY_LIMIT - s.tavilySearches, resetDate }, cors)
    }

    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 })

    const groqKey   = env.GROQ_API_KEY   ?? ''
    const tavilyKey = env.TAVILY_API_KEY ?? ''

    try {
      // ── POST /anthropic/v1/messages ─────────────────────────────────────────
      if (path === '/anthropic/v1/messages') {
        const body        = await request.json()
        const systemPrompt = extractSystemPrompt(body)
        const maxTokens   = body.max_tokens ?? 8192
        const isStreaming = body.stream === true
        const hasWebTools = (body.tools ?? []).some(t =>
          t.type === 'web_search_20260209' || t.type === 'web_fetch_20260209'
        )

        if (hasWebTools) {
          // Resolve tool loop server-side, return single end_turn response
          const text = await runToolLoop(systemPrompt, body.messages ?? [], maxTokens, groqKey, tavilyKey, env)
          return jsonResponse(buildAnthropicResponse(text), cors)
        }

        if (isStreaming) {
          const groqMessages = toGroqMessages(systemPrompt, body.messages ?? [])
          const groqRes      = await callGroq(groqMessages, maxTokens, groqKey, true)
          const stream       = groqStreamToAnthropic(groqRes.body)
          const headers      = {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            ...(cors ?? {}),
          }
          return new Response(stream, { headers })
        }

        // Simple non-streaming
        const groqMessages = toGroqMessages(systemPrompt, body.messages ?? [])
        const groqRes      = await callGroq(groqMessages, maxTokens, groqKey, false)
        const data         = await groqRes.json()
        const text         = data.choices?.[0]?.message?.content ?? ''
        return jsonResponse(buildAnthropicResponse(text), cors)
      }

      // ── POST /perplexity/chat/completions ───────────────────────────────────
      if (path === '/perplexity/chat/completions') {
        const body = await request.json()
        let system = ''
        const messages = []
        for (const msg of (body.messages ?? [])) {
          if (msg.role === 'system') system = msg.content
          else messages.push({ role: msg.role, content: msg.content })
        }
        const groqMessages = toGroqMessages(system, messages)
        const groqRes      = await callGroq(groqMessages, body.max_tokens ?? 2048, groqKey, false)
        const data         = await groqRes.json()
        const text         = data.choices?.[0]?.message?.content ?? ''
        return jsonResponse({
          id: `chatcmpl_dev_${Date.now()}`,
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }, cors)
      }

      return jsonResponse({ error: 'Not found' }, cors, 404)

    } catch (err) {
      return jsonResponse({ error: { message: err.message, type: 'proxy_error' } }, cors, 500)
    }
  },
}
