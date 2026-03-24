# dev-proxy — Free local AI stack for Wandr & Spyke

Replaces paid Cloudflare Worker API calls with free local alternatives during development. Switch between DEV and PROD using the pill toggle in each app's UI — no restart required.

## Free stack
| Component | Tool | Cost |
|-----------|------|------|
| LLM inference | [Ollama](https://ollama.com) — `qwen2.5:7b` | Free, local, unlimited |
| Web search (primary) | [Tavily](https://app.tavily.com) | Free tier: 1000/month |
| Web search (fallback) | DuckDuckGo HTML scraping | Free, no key needed |

## Prerequisites

1. **Node.js 18+** — proxy uses native `fetch` (no node-fetch)
2. **Ollama** — install and pull the model:
   ```bash
   winget install Ollama.Ollama
   ollama pull qwen2.5:7b
   ```
3. **Tavily API key** (optional but recommended) — sign up at https://app.tavily.com
   - Free tier: 1000 searches/month
   - Without a key, DuckDuckGo HTML scraping is used as fallback

## Setup

```bash
cd /c/Code/dev-proxy
npm install
cp .env.example .env
# Edit .env — add your BRAVE_API_KEY if you have one
node index.js
```

The proxy starts on **port 8788** (port 8787 is reserved for Wrangler dev — avoids conflict).

For auto-restart during proxy development:
```bash
node --watch index.js
```

## Usage

1. Start Ollama: it runs in the background after `winget install`
2. Start the proxy: `node index.js`
3. Open Wandr or Spyke in the browser
4. Click the **☁ PROD** pill in the top-right corner — it turns **🔧 DEV**
5. All AI calls now route through the proxy. Switch back anytime — no restart needed.

The pill shows live search usage: **`🔧 DEV · 42/2000 🔍 · resets Apr 1`**

## Routes

| Route | Purpose |
|-------|---------|
| `POST /anthropic/v1/messages` | Wandr (multimodal) + Spyke (tool-use loop, streaming) |
| `POST /perplexity/chat/completions` | Wandr chat & travel search |
| `GET  /stats` | Monthly Brave search counter + reset date |

## How web search works in DEV mode

Spyke's research spokes use Claude's native `web_search` tool (a multi-turn loop). Since Ollama doesn't support Anthropic tool-use natively, the proxy simulates it:

1. Injects a search protocol into the system prompt
2. Parses `{"__tool__":"web_search","query":"..."}` markers from Ollama's response
3. Executes real Brave / DuckDuckGo searches
4. Injects results back as context — loops up to 10 iterations
5. Returns a single completed response to the app

Result quality is lower than Claude Sonnet + native web tools, but good enough for iteration.

## DEV vs PROD quality

| Feature | DEV (Ollama `qwen2.5:7b`) | PROD (Claude) |
|---------|---------------------------|---------------|
| JSON accuracy | Good | Excellent |
| Nuanced analysis | Moderate | Excellent |
| Web search quality | Real results via Brave/DDG | Real results via Claude web tools |
| Speed | Fast (local) | Fast (API) |
| Cost | Free | Per-token |

Use DEV for rapid iteration and structural testing. Switch to PROD to validate final quality.

## Monthly search budget

- **1000 Tavily searches/month** free (resets 1st of each month)
- Each Spyke full analysis ≈ 5–20 searches across 3 spokes
- Usage tracked in `.stats.json` (persists across proxy restarts, auto-resets monthly)
- DuckDuckGo kicks in automatically when Tavily quota is exhausted or key is missing
