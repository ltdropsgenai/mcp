/**
 * elevenlabs-mcp-server — remote MCP server for claude.ai (web/mobile)
 *
 * Stateless MCP over Streamable HTTP, deployed as a Cloudflare Worker.
 * - Your ElevenLabs API key lives server-side as a Worker secret.
 * - Generated audio (TTS / sound effects) is stored in Workers KV and
 *   served back as a clickable URL that expires after 24 hours.
 * - The MCP endpoint is protected by a secret token in the URL path:
 *     https://<worker>.workers.dev/mcp/<MCP_TOKEN>
 */

export interface Env {
  ELEVENLABS_API_KEY: string;
  MCP_TOKEN: string;
  AUDIO: KVNamespace;
}

const EL_BASE = "https://api.elevenlabs.io";
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const AUDIO_TTL_SECONDS = 86400; // 24h
const DEFAULT_VOICE_ID = "21m00Tcm4TlvDq8ikWAM"; // "Rachel" (ElevenLabs premade)
const DEFAULT_TTS_MODEL = "eleven_multilingual_v2";

/* ------------------------------------------------------------------ */
/* Tool definitions                                                    */
/* ------------------------------------------------------------------ */

const TOOLS = [
  {
    name: "elevenlabs_text_to_speech",
    description:
      "Convert text to lifelike speech using ElevenLabs. Returns a downloadable MP3 URL (valid 24h). " +
      "Use elevenlabs_list_voices first if you need a specific voice; otherwise a default narrator voice is used. " +
      "Costs ElevenLabs credits (~1 credit per character).",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "The text to convert to speech (max ~5,000 characters per call).",
        },
        voice_id: {
          type: "string",
          description: `ElevenLabs voice ID. Defaults to "${DEFAULT_VOICE_ID}" (Rachel, neutral female narrator).`,
        },
        model_id: {
          type: "string",
          description:
            `TTS model. Defaults to "${DEFAULT_TTS_MODEL}". Other options: "eleven_turbo_v2_5" (faster/cheaper), "eleven_v3" (most expressive, if enabled on the account).`,
        },
        stability: {
          type: "number",
          description: "0–1. Lower = more expressive/variable, higher = more monotone/consistent. Default 0.5.",
        },
        similarity_boost: {
          type: "number",
          description: "0–1. How closely to adhere to the original voice. Default 0.75.",
        },
        style: {
          type: "number",
          description: "0–1. Style exaggeration. Default 0. Higher values cost more latency.",
        },
        speed: {
          type: "number",
          description: "Playback speed multiplier, 0.7–1.2. Default 1.0.",
        },
        language_code: {
          type: "string",
          description: "Optional ISO 639-1 language code hint (e.g. 'es', 'fr'). Only supported by some models.",
        },
      },
      required: ["text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "elevenlabs_list_voices",
    description:
      "List/search voices available on the connected ElevenLabs account (premade, cloned, and library voices that were added). " +
      "Returns voice_id, name, labels (accent, age, gender, use case) and preview URL for each.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Optional search term (name, accent, description...)." },
        page_size: { type: "number", description: "Max voices to return (1–100). Default 30." },
      },
      required: [],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "elevenlabs_get_voice",
    description: "Get full details for one voice by voice_id, including settings and preview URL.",
    inputSchema: {
      type: "object",
      properties: {
        voice_id: { type: "string", description: "The voice ID to look up." },
      },
      required: ["voice_id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "elevenlabs_sound_effect",
    description:
      "Generate a sound effect from a text description (e.g. 'rain on a tin roof', 'retro game coin pickup'). " +
      "Returns a downloadable MP3 URL (valid 24h). Costs ElevenLabs credits.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Description of the sound effect to generate." },
        duration_seconds: {
          type: "number",
          description: "Optional duration in seconds (0.5–22). If omitted, the model picks a natural length.",
        },
        prompt_influence: {
          type: "number",
          description: "0–1. Higher = follows the prompt more literally. Default 0.3.",
        },
      },
      required: ["text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "elevenlabs_speech_to_text",
    description:
      "Transcribe speech from an audio or video file using ElevenLabs Scribe. Provide a publicly accessible URL to the media file. " +
      "Returns the transcript with language detection.",
    inputSchema: {
      type: "object",
      properties: {
        audio_url: {
          type: "string",
          description: "Public HTTPS URL of the audio/video file to transcribe (mp3, wav, mp4, m4a, webm...).",
        },
        language_code: {
          type: "string",
          description: "Optional ISO 639-1 hint (e.g. 'en', 'es'). Auto-detected if omitted.",
        },
        diarize: {
          type: "boolean",
          description: "If true, annotate which speaker is talking. Default false.",
        },
      },
      required: ["audio_url"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "elevenlabs_get_usage",
    description:
      "Get the ElevenLabs subscription status for the connected account: plan tier, characters used vs. limit, and reset date. " +
      "Use this to check remaining credits before large TTS jobs.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

/* ------------------------------------------------------------------ */
/* ElevenLabs API helpers                                              */
/* ------------------------------------------------------------------ */

async function elFetch(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("xi-api-key", env.ELEVENLABS_API_KEY);
  return fetch(`${EL_BASE}${path}`, { ...init, headers });
}

async function elError(res: Response): Promise<string> {
  let detail = "";
  try {
    const body: any = await res.json();
    detail = typeof body?.detail === "string" ? body.detail : JSON.stringify(body?.detail ?? body);
  } catch {
    detail = await res.text().catch(() => "");
  }
  let hint = "";
  if (res.status === 401) hint = " Hint: the ELEVENLABS_API_KEY secret on the worker is missing or invalid.";
  if (res.status === 402 || detail.includes("quota")) hint = " Hint: the ElevenLabs account may be out of credits — check elevenlabs_get_usage.";
  if (res.status === 422) hint = " Hint: check parameter values (voice_id, model_id, ranges).";
  return `ElevenLabs API error ${res.status}: ${detail}${hint}`;
}

async function storeAudio(env: Env, requestUrl: URL, bytes: ArrayBuffer, kind: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.AUDIO.put(`audio:${id}`, bytes, {
    expirationTtl: AUDIO_TTL_SECONDS,
    metadata: { kind, created: Date.now() },
  });
  return `${requestUrl.origin}/audio/${id}.mp3`;
}

/* ------------------------------------------------------------------ */
/* Tool implementations                                                */
/* ------------------------------------------------------------------ */

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});
const fail = (message: string): ToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

async function callTool(env: Env, requestUrl: URL, name: string, args: any): Promise<ToolResult> {
  switch (name) {
    case "elevenlabs_text_to_speech": {
      const text = String(args?.text ?? "").trim();
      if (!text) return fail("Parameter 'text' is required and cannot be empty.");
      if (text.length > 5000) return fail(`Text is ${text.length} characters; max is 5,000 per call. Split it into chunks.`);

      const voiceId = args?.voice_id || DEFAULT_VOICE_ID;
      const body: any = {
        text,
        model_id: args?.model_id || DEFAULT_TTS_MODEL,
        voice_settings: {
          stability: clamp(args?.stability, 0, 1, 0.5),
          similarity_boost: clamp(args?.similarity_boost, 0, 1, 0.75),
          style: clamp(args?.style, 0, 1, 0),
          speed: clamp(args?.speed, 0.7, 1.2, 1.0),
        },
      };
      if (args?.language_code) body.language_code = args.language_code;

      const res = await elFetch(env, `/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) return fail(await elError(res));

      const bytes = await res.arrayBuffer();
      const url = await storeAudio(env, requestUrl, bytes, "tts");
      return ok({
        audio_url: url,
        expires: "24 hours",
        format: "mp3 44.1kHz 128kbps",
        characters_used: text.length,
        voice_id: voiceId,
        model_id: body.model_id,
        note: "Share this link with the user so they can listen/download. Download promptly — the link expires.",
      });
    }

    case "elevenlabs_list_voices": {
      const params = new URLSearchParams();
      if (args?.search) params.set("search", String(args.search));
      params.set("page_size", String(clamp(args?.page_size, 1, 100, 30)));
      const res = await elFetch(env, `/v2/voices?${params}`);
      if (!res.ok) return fail(await elError(res));
      const data: any = await res.json();
      const voices = (data?.voices ?? []).map((v: any) => ({
        voice_id: v.voice_id,
        name: v.name,
        category: v.category,
        labels: v.labels,
        description: v.description || undefined,
        preview_url: v.preview_url || undefined,
      }));
      return ok({ total: data?.total_count ?? voices.length, voices });
    }

    case "elevenlabs_get_voice": {
      if (!args?.voice_id) return fail("Parameter 'voice_id' is required.");
      const res = await elFetch(env, `/v1/voices/${encodeURIComponent(args.voice_id)}`);
      if (!res.ok) return fail(await elError(res));
      return ok(await res.json());
    }

    case "elevenlabs_sound_effect": {
      const text = String(args?.text ?? "").trim();
      if (!text) return fail("Parameter 'text' is required and cannot be empty.");
      const body: any = { text, prompt_influence: clamp(args?.prompt_influence, 0, 1, 0.3) };
      if (args?.duration_seconds != null) body.duration_seconds = clamp(args.duration_seconds, 0.5, 22, 5);
      const res = await elFetch(env, "/v1/sound-generation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) return fail(await elError(res));
      const bytes = await res.arrayBuffer();
      const url = await storeAudio(env, requestUrl, bytes, "sfx");
      return ok({ audio_url: url, expires: "24 hours", prompt: text });
    }

    case "elevenlabs_speech_to_text": {
      const audioUrl = String(args?.audio_url ?? "").trim();
      if (!/^https?:\/\//i.test(audioUrl)) return fail("Parameter 'audio_url' must be a public http(s) URL.");
      const media = await fetch(audioUrl);
      if (!media.ok) return fail(`Could not download audio from URL (HTTP ${media.status}). Make sure the link is public.`);
      const blob = await media.blob();
      if (blob.size > 95 * 1024 * 1024) return fail("File is larger than ~95MB; please use a smaller file.");

      const form = new FormData();
      form.set("model_id", "scribe_v1");
      form.set("file", blob, "audio");
      if (args?.language_code) form.set("language_code", String(args.language_code));
      if (args?.diarize) form.set("diarize", "true");

      const res = await elFetch(env, "/v1/speech-to-text", { method: "POST", body: form });
      if (!res.ok) return fail(await elError(res));
      const data: any = await res.json();
      return ok({ language: data?.language_code, language_probability: data?.language_probability, text: data?.text, words: undefined });
    }

    case "elevenlabs_get_usage": {
      const res = await elFetch(env, "/v1/user/subscription");
      if (!res.ok) return fail(await elError(res));
      const s: any = await res.json();
      return ok({
        tier: s?.tier,
        characters_used: s?.character_count,
        character_limit: s?.character_limit,
        characters_remaining:
          typeof s?.character_limit === "number" && typeof s?.character_count === "number"
            ? s.character_limit - s.character_count
            : undefined,
        resets: s?.next_character_count_reset_unix
          ? new Date(s.next_character_count_reset_unix * 1000).toISOString()
          : undefined,
        voice_slots_used: s?.voice_slots_used,
        voice_limit: s?.voice_limit,
      });
    }

    default:
      return fail(`Unknown tool: ${name}`);
  }
}

function clamp(value: any, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}

/* ------------------------------------------------------------------ */
/* MCP protocol (stateless Streamable HTTP, JSON responses)            */
/* ------------------------------------------------------------------ */

function jsonRpcResult(id: any, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    headers: { "Content-Type": "application/json" },
  });
}

function jsonRpcError(id: any, code: number, message: string, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function handleMcp(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") {
    // No server-initiated streams / sessions in stateless mode.
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }

  let msg: any;
  try {
    msg = await request.json();
  } catch {
    return jsonRpcError(null, -32700, "Parse error: body must be JSON", 400);
  }
  if (Array.isArray(msg)) {
    return jsonRpcError(null, -32600, "Batch requests are not supported", 400);
  }

  const { id, method, params } = msg ?? {};

  // Notifications get a 202 with no body.
  if (id === undefined || id === null) {
    return new Response(null, { status: 202 });
  }

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const version = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
      return jsonRpcResult(id, {
        protocolVersion: version,
        capabilities: { tools: {} },
        serverInfo: { name: "elevenlabs-mcp-server", version: "1.0.0" },
        instructions:
          "Remote ElevenLabs connector: text-to-speech, voice search, sound effects, transcription, and usage checks. " +
          "Generated audio is returned as a temporary URL valid for 24 hours.",
      });
    }
    case "ping":
      return jsonRpcResult(id, {});
    case "tools/list":
      return jsonRpcResult(id, { tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments ?? {};
      try {
        const result = await callTool(env, url, name, args);
        return jsonRpcResult(id, result);
      } catch (err: any) {
        return jsonRpcResult(id, fail(`Unexpected server error: ${err?.message ?? String(err)}`));
      }
    }
    case "resources/list":
      return jsonRpcResult(id, { resources: [] });
    case "prompts/list":
      return jsonRpcResult(id, { prompts: [] });
    default:
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

/* ------------------------------------------------------------------ */
/* Worker entry                                                        */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Serve stored audio: /audio/<uuid>.mp3
    const audioMatch = url.pathname.match(/^\/audio\/([0-9a-f-]{36})\.mp3$/i);
    if (audioMatch) {
      const bytes = await env.AUDIO.get(`audio:${audioMatch[1]}`, "arrayBuffer");
      if (!bytes) return new Response("Audio not found or expired (links last 24 hours).", { status: 404 });
      return new Response(bytes, {
        headers: {
          "Content-Type": "audio/mpeg",
          "Content-Disposition": `inline; filename="elevenlabs-${audioMatch[1].slice(0, 8)}.mp3"`,
          "Cache-Control": "public, max-age=3600",
        },
      });
    }

    // MCP endpoint, gated by secret path token: /mcp/<MCP_TOKEN>
    if (url.pathname === `/mcp/${env.MCP_TOKEN}` && env.MCP_TOKEN) {
      return handleMcp(request, env, url);
    }

    if (url.pathname === "/") {
      return new Response("elevenlabs-mcp-server is running. MCP endpoint is at /mcp/<token>.", { status: 200 });
    }

    return new Response("Not found", { status: 404 });
  },
};
