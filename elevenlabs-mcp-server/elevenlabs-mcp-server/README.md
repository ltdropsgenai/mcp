# elevenlabs-mcp-server (remote, for claude.ai web/mobile)

A tiny Cloudflare Worker that exposes ElevenLabs as a **remote MCP server** you can add
as a custom connector in claude.ai (web and mobile). The official
[elevenlabs/elevenlabs-mcp](https://github.com/elevenlabs/elevenlabs-mcp) only runs
locally (stdio) — this project gives you the hosted equivalent for the core tools.

**Tools**

| Tool | What it does |
|---|---|
| `elevenlabs_text_to_speech` | Text → MP3, returned as a 24h download link |
| `elevenlabs_list_voices` | Search voices on your account |
| `elevenlabs_get_voice` | Voice details + preview URL |
| `elevenlabs_sound_effect` | Text → sound effect MP3 (24h link) |
| `elevenlabs_speech_to_text` | Transcribe audio/video from a public URL (Scribe) |
| `elevenlabs_get_usage` | Plan tier + remaining character credits |

Generated audio is stored in Workers KV and served from the same worker at
`/audio/<id>.mp3`, expiring after 24 hours. Your API key never leaves the worker.

---

## Deploy (one time, ~5 minutes)

Prereqs: Node 18+, a free Cloudflare account, and your ElevenLabs API key
(elevenlabs.io → profile → API Keys; free tier = 10k credits/month).

```bash
# 1. Log in to Cloudflare
npx wrangler login

# 2. Create the KV namespace for audio storage
npx wrangler kv namespace create AUDIO
#    → copy the printed "id" into wrangler.jsonc, replacing REPLACE_WITH_YOUR_KV_NAMESPACE_ID

# 3. Set secrets
npx wrangler secret put ELEVENLABS_API_KEY
#    → paste your ElevenLabs API key when prompted

npx wrangler secret put MCP_TOKEN
#    → paste a long random string. Generate one with:
#      node -e "console.log(crypto.randomUUID() + crypto.randomUUID())"
#    This token becomes part of your connector URL — it's what stops
#    strangers from burning your ElevenLabs credits.

# 4. Deploy
npx wrangler deploy
#    → note the printed URL, e.g. https://elevenlabs-mcp-server.<you>.workers.dev
```

Your MCP endpoint is:

```
https://elevenlabs-mcp-server.<you>.workers.dev/mcp/<your MCP_TOKEN>
```

## Add to claude.ai

1. claude.ai → **Settings → Connectors** (requires a paid Claude plan)
2. **Add custom connector**
3. Name: `ElevenLabs` — Remote MCP server URL: the endpoint above
4. Add, then enable it in the tools menu of a chat

No OAuth screen will appear — auth is the secret token embedded in the URL.
Treat that URL like a password.

## Verify

```bash
curl -X POST "https://<worker>/mcp/<token>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

You should get back the six tools. Then in a chat: *"List my ElevenLabs voices."*

## Notes & limits

- **Costs**: TTS and sound effects consume ElevenLabs credits (~1 credit/character
  for TTS). `elevenlabs_get_usage` shows what's left.
- **Audio links expire after 24h** — download anything you want to keep.
- **TTS cap**: 5,000 characters per call; chunk longer scripts.
- **STT input**: must be a public URL (Dropbox/Drive direct links, your own hosting, etc.).
- **Rotating the token**: run `npx wrangler secret put MCP_TOKEN` again with a new
  value, redeploy is automatic, then update the connector URL in claude.ai.
- Free Workers plan limits (100k requests/day, 1GB KV) are far more than enough.

## Extending

All tools live in `src/index.ts` (`TOOLS` array + `callTool` switch). The ElevenLabs
API surface is large — voice cloning, dubbing, voice design, and conversational
agents can be added the same way: define the schema, add a case, deploy.
