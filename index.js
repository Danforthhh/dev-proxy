/**
 * Local dev proxy — replaces paid Cloudflare Worker with free local stack.
 *
 * Routes:
 *   POST /anthropic/v1/messages      → Ollama (handles tool-use loop + streaming)
 *   POST /perplexity/chat/completions → Ollama (OpenAI → Ollama → OpenAI format)
 *   GET  /stats                       → Monthly Tavily search usage counter
 *
 * Web search: Tavily API (primary) → DuckDuckGo HTML (fallback)
 * LLM: Ollama with qwen2.5:7b (or OLLAMA_MODEL env var)
 */

'use strict';
require('dotenv').config();
const express  = require('express');
const cors     = require('cors');
const fs       = require('fs');
const path     = require('path');

// ─── Config ──────────────────────────────────────────────────────────────────

const PORT          = process.env.PORT         || 8788;
const OLLAMA_URL    = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
const OLLAMA_MODEL  = process.env.OLLAMA_MODEL    || 'qwen2.5:7b';
const TAVILY_KEY    = process.env.TAVILY_API_KEY  || '';
const TAVILY_LIMIT  = 1000;
const STATS_FILE    = path.join(__dirname, '.stats.json');

const ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'http://localhost:3000',
];

// ─── Tavily usage stats (persisted monthly) ──────────────────────────────────

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function firstDayNextMonth() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth() + 1, 1).toISOString().slice(0, 10);
}

let stats = { month: currentMonth(), tavilySearches: 0, ddgSearches: 0, totalRequests: 0 };

function loadStats() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    if (raw.month === currentMonth()) {
      stats = raw;
    } else {
      // New month — reset Tavily counter, keep session counters fresh
      stats = { month: currentMonth(), tavilySearches: 0, ddgSearches: 0, totalRequests: 0 };
      saveStats();
    }
  } catch { /* file doesn't exist yet — use defaults */ }
}

function saveStats() {
  fs.writeFileSync(STATS_FILE, JSON.stringify(stats), 'utf8');
}

loadStats();

// ─── Ollama helper ────────────────────────────────────────────────────────────

async function callOllamaChat({ messages, system, maxTokens = 8192, stream = false }) {
  const body = {
    model: OLLAMA_MODEL,
    messages: system
      ? [{ role: 'system', content: system }, ...messages]
      : messages,
    stream,
    options: {
      num_predict: maxTokens,
      num_ctx: 16384,
      temperature: 0.3,
    },
  };

  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Ollama error ${res.status}: ${err}`);
  }

  return res; // caller handles streaming or .json() as needed
}

// ─── Format translation helpers ──────────────────────────────────────────────

function translateSystemPrompt(body) {
  const sys = body.system;
  if (!sys) return '';
  if (typeof sys === 'string') return sys;
  // Array of content blocks (Spyke SDK sends [{type, text, cache_control}])
  return sys
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n');
}

async function translateMessages(messages) {
  const result = [];
  for (const msg of messages) {
    const { role, content } = msg;

    if (typeof content === 'string') {
      result.push({ role, content });
      continue;
    }

    if (!Array.isArray(content)) {
      result.push({ role, content: String(content) });
      continue;
    }

    const textParts = [];
    const images = [];

    for (const block of content) {
      if (block.type === 'text') {
        textParts.push(block.text);
      } else if (block.type === 'image' && block.source?.type === 'base64') {
        images.push(block.source.data);
      } else if (block.type === 'document' && block.source?.media_type === 'application/pdf') {
        try {
          const pdfParse = require('pdf-parse');
          const buf = Buffer.from(block.source.data, 'base64');
          const parsed = await pdfParse(buf);
          textParts.push(`[PDF Content]\n${parsed.text}`);
        } catch (e) {
          textParts.push(`[PDF Content — extraction failed: ${e.message}]`);
        }
      } else if (block.type === 'tool_use') {
        textParts.push(`[Tool Call: ${block.name}(${JSON.stringify(block.input)})]`);
      } else if (block.type === 'tool_result') {
        const resultText = Array.isArray(block.content)
          ? block.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
          : String(block.content ?? '');
        textParts.push(`[Tool Result]\n${resultText}`);
      }
    }

    const entry = { role, content: textParts.join('\n') };
    if (images.length > 0) entry.images = images;
    result.push(entry);
  }
  return result;
}

function buildAnthropicResponse(text) {
  return {
    id: `msg_local_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    model: OLLAMA_MODEL,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

// ─── Web search helpers ───────────────────────────────────────────────────────

async function tavilySearch(query) {
  if (!TAVILY_KEY) return null;
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: TAVILY_KEY, query, max_results: 5 }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.results ?? []).map(r => ({
      title:   r.title,
      url:     r.url,
      snippet: r.content ?? '',
    }));
  } catch { return null; }
}

async function duckduckgoSearch(query) {
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; dev-proxy/1.0)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const results = [];
    const titleRe = /<a class="result__a"[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g;
    const snippetRe = /<a class="result__snippet"[^>]*>([^<]+)<\/a>/g;
    const titles   = [...html.matchAll(titleRe)].slice(0, 5);
    const snippets = [...html.matchAll(snippetRe)].slice(0, 5);
    for (let i = 0; i < titles.length; i++) {
      results.push({
        title:   titles[i][2].trim(),
        url:     titles[i][1],
        snippet: snippets[i]?.[1]?.trim() ?? '',
      });
    }
    return results;
  } catch { return []; }
}

async function webSearch(query) {
  const tavilyResults = await tavilySearch(query);
  if (tavilyResults && tavilyResults.length > 0) {
    stats.tavilySearches++;
    saveStats();
    return tavilyResults;
  }
  console.log(`[proxy] Tavily unavailable, falling back to DDG for: "${query}"`);
  stats.ddgSearches++;
  saveStats();
  return duckduckgoSearch(query);
}

async function webFetch(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; dev-proxy/1.0)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return `Error fetching ${url}: HTTP ${res.status}`;
    const html = await res.text();
    return html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 8000);
  } catch (e) { return `Error fetching ${url}: ${e.message}`; }
}

function formatSearchResults(hits) {
  return hits.map((h, i) => `[${i + 1}] ${h.title}\nURL: ${h.url}\n${h.snippet}`).join('\n\n');
}

// ─── Agentic tool-use loop (for Spyke web-search requests) ───────────────────

const TOOL_PROTOCOL = `
TOOL PROTOCOL: When you need to search the web, output on its own line:
{"__tool__":"web_search","query":"your search query here"}
When you need to fetch a URL:
{"__tool__":"web_fetch","url":"https://example.com"}
You may emit multiple tool markers. After I return results, continue your analysis.
Do NOT include tool markers in your final answer.
`.trim();

function extractToolCalls(text) {
  const calls = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{') || !t.includes('__tool__')) continue;
    try {
      const parsed = JSON.parse(t);
      if (parsed.__tool__) calls.push(parsed);
    } catch { /* not valid JSON */ }
  }
  return calls;
}

function stripToolMarkers(text) {
  return text.split('\n')
    .filter(line => {
      const t = line.trim();
      if (!t.startsWith('{') || !t.includes('__tool__')) return true;
      try { return !JSON.parse(t).__tool__; } catch { return true; }
    })
    .join('\n')
    .trim();
}

async function runToolLoop(systemPrompt, ollamaMessages, maxTokens) {
  const systemWithTools = [TOOL_PROTOCOL, systemPrompt].filter(Boolean).join('\n\n');
  const messages = [...ollamaMessages]; // local copy to avoid mutating caller's array
  let finalText = '';

  for (let i = 0; i < 10; i++) {
    const res = await callOllamaChat({ messages, system: systemWithTools, maxTokens, stream: false });
    const data = await res.json();
    const assistantText = data.message?.content ?? '';

    const toolCalls = extractToolCalls(assistantText);

    if (toolCalls.length === 0) {
      finalText = stripToolMarkers(assistantText);
      break;
    }

    // Execute tool calls
    const toolResults = [];
    for (const call of toolCalls) {
      let result;
      if (call.__tool__ === 'web_search') {
        const hits = await webSearch(call.query ?? '');
        result = formatSearchResults(hits);
        console.log(`[proxy] web_search: "${call.query}" → ${hits.length} results (tavily=${stats.tavilySearches}, ddg=${stats.ddgSearches})`);
      } else if (call.__tool__ === 'web_fetch') {
        result = await webFetch(call.url ?? '');
        console.log(`[proxy] web_fetch: ${call.url}`);
      } else {
        result = `Unknown tool: ${call.__tool__}`;
      }
      toolResults.push({ label: call.query || call.url || call.__tool__, result });
    }

    // Append assistant turn (with markers stripped for readability)
    const partialText = stripToolMarkers(assistantText);
    if (partialText.trim()) {
      messages.push({ role: 'assistant', content: assistantText });
    }

    const resultsBlock = toolResults
      .map(r => `Search: "${r.label}"\nResults:\n${r.result}`)
      .join('\n\n---\n\n');

    messages.push({
      role: 'user',
      content: `[TOOL RESULTS]\n${resultsBlock}\n\nNow continue your analysis.`,
    });
  }

  return finalText;
}

// ─── Streaming: Ollama NDJSON → Anthropic SSE ────────────────────────────────

async function streamOllamaToAnthropic(ollamaRes, expressRes) {
  const msgId = `msg_local_${Date.now()}`;

  function sseEvent(eventType, data) {
    expressRes.write(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  sseEvent('message_start', {
    type: 'message_start',
    message: {
      id: msgId, type: 'message', role: 'assistant',
      content: [], model: OLLAMA_MODEL,
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });
  sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  sseEvent('ping', { type: 'ping' });

  const reader  = ollamaRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let outputTokens = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const chunk = JSON.parse(line);
          const text  = chunk.message?.content ?? '';
          if (text) {
            outputTokens++;
            sseEvent('content_block_delta', {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text },
            });
          }
          if (chunk.done) break;
        } catch { /* malformed chunk */ }
      }
    }
  } finally {
    reader.releaseLock();
  }

  sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 });
  sseEvent('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: outputTokens },
  });
  sseEvent('message_stop', { type: 'message_stop' });
  expressRes.end();
}

// ─── Express app ─────────────────────────────────────────────────────────────

const app = express();

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || ALLOWED_ORIGINS.includes(origin)) cb(null, true);
    else cb(new Error('CORS: origin not allowed'));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'anthropic-version', 'anthropic-beta', 'x-api-key'],
}));

app.use(express.json({ limit: '50mb' }));

// ─── GET /stats ───────────────────────────────────────────────────────────────

app.get('/stats', (_req, res) => {
  res.json({
    tavilySearches: stats.tavilySearches,
    ddgSearches:   stats.ddgSearches,
    totalRequests: stats.totalRequests,
    limit:         TAVILY_LIMIT,
    remaining:     Math.max(0, TAVILY_LIMIT - stats.tavilySearches),
    resetDate:     firstDayNextMonth(),
  });
});

// ─── POST /anthropic/v1/messages ─────────────────────────────────────────────

app.post('/anthropic/v1/messages', async (req, res) => {
  stats.totalRequests++;

  try {
    const body = req.body;
    const systemPrompt    = translateSystemPrompt(body);
    const ollamaMessages  = await translateMessages(body.messages ?? []);
    const maxTokens       = body.max_tokens ?? 8192;
    const isStreaming     = body.stream === true;

    // Detect web search tool requests
    const hasWebTools = (body.tools ?? []).some(t =>
      t.type === 'web_search_20260209' || t.type === 'web_fetch_20260209'
    );

    if (hasWebTools) {
      // Agentic loop — resolve all tool calls server-side, return single end_turn response
      const text = await runToolLoop(systemPrompt, ollamaMessages, maxTokens);
      return res.json(buildAnthropicResponse(text));
    }

    if (isStreaming) {
      // Set SSE headers before streaming starts
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');

      const ollamaRes = await callOllamaChat({ messages: ollamaMessages, system: systemPrompt, maxTokens, stream: true });
      return streamOllamaToAnthropic(ollamaRes, res);
    }

    // Simple non-streaming call
    const ollamaRes = await callOllamaChat({ messages: ollamaMessages, system: systemPrompt, maxTokens, stream: false });
    const data = await ollamaRes.json();
    return res.json(buildAnthropicResponse(data.message?.content ?? ''));

  } catch (err) {
    console.error('[proxy] /anthropic error:', err.message);
    return res.status(500).json({ error: { message: err.message, type: 'proxy_error' } });
  }
});

// ─── POST /perplexity/chat/completions (Wandr) ───────────────────────────────

app.post('/perplexity/chat/completions', async (req, res) => {
  stats.totalRequests++;

  try {
    const body = req.body;

    // Extract system message, pass the rest as messages
    let systemPrompt = '';
    const messages = [];
    for (const msg of (body.messages ?? [])) {
      if (msg.role === 'system') { systemPrompt = msg.content; }
      else { messages.push({ role: msg.role, content: msg.content }); }
    }

    const ollamaRes = await callOllamaChat({ messages, system: systemPrompt, maxTokens: body.max_tokens ?? 2048, stream: false });
    const data = await ollamaRes.json();
    const text = data.message?.content ?? '';

    return res.json({
      id: `chatcmpl_local_${Date.now()}`,
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });

  } catch (err) {
    console.error('[proxy] /perplexity error:', err.message);
    return res.status(500).json({ error: { message: err.message, type: 'proxy_error' } });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════════════╗
║  Dev Proxy running on http://localhost:${PORT}        ║
║  LLM: ${OLLAMA_MODEL.padEnd(43)}║
║  Tavily: ${TAVILY_KEY ? `key loaded (${stats.tavilySearches}/${TAVILY_LIMIT} used this month)` : 'no key — DuckDuckGo fallback only '}║
╚══════════════════════════════════════════════════════╝
  `.trim());
});
