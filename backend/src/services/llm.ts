import dotenv from 'dotenv';

dotenv.config();

// ── Provider config ───────────────────────────────────────────────────────────
// Points at any OpenAI-compatible /chat/completions endpoint. The default target
// is a local LM Studio server, so no API key and no network egress are required.
// The legacy DEEPSEEK_* names are still honoured as a fallback.

const RAW_BASE_URL =
  process.env.LLM_BASE_URL ??
  process.env.DEEPSEEK_BASE_URL ??
  'http://127.0.0.1:1234/v1';

// Accept both "http://host:1234" and "http://host:1234/v1" — normalise to the
// form that already carries the version segment.
const BASE_URL = RAW_BASE_URL.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1';

const API_KEY =
  process.env.LLM_API_KEY ??
  process.env.DEEPSEEK_API_KEY ??
  'lm-studio'; // LM Studio ignores the value, but the header must be present

export const MODEL =
  process.env.LLM_MODEL ??
  process.env.DEEPSEEK_MODEL ??
  'google/gemma-4-e4b';

const IS_LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)/i.test(BASE_URL);

if (!IS_LOCAL && API_KEY === 'lm-studio') {
  console.warn(
    `[llm] LLM_BASE_URL points at a remote host (${BASE_URL}) but no LLM_API_KEY is set.`
  );
}

console.log(`[llm] Provider: ${BASE_URL} · model: ${MODEL}`);

// ── Tuning constants ──────────────────────────────────────────────────────────

// Output ceiling. Sized for the loaded context window (64k on gemma-4-e4b) —
// this is only a cap, generation still stops at EOS.
const MAX_TOKENS_CAP     = Number(process.env.LLM_MAX_TOKENS ?? 8192);
const DEFAULT_MAX_TOKENS = MAX_TOKENS_CAP;

// Floor: tiny budgets (256, 300…) truncate constantly and waste attempts
// doubling back up.
const MIN_TOKENS   = Math.min(2048, MAX_TOKENS_CAP);
const MAX_ATTEMPTS = 4; // up to 3 token-doubling retries + 1 empty retry

// Local generation on a 4-bit quant is far slower than a hosted API — a long
// article can take several minutes, so the ceiling is generous by default.
const CHAT_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 600_000); // 10 min

// ── Types ─────────────────────────────────────────────────────────────────────

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

interface ChatChoice {
  message: {
    content: string | null;
  };
  finish_reason: 'stop' | 'length' | 'content_filter' | string | null;
}

interface ChatCompletionResponse {
  choices: ChatChoice[];
}

// ── Concurrency gate ──────────────────────────────────────────────────────────
// A local model runs on one GPU: requests are served effectively serially, so
// firing the pipeline's 20-wide triage batches at it just parks every request in
// LM Studio's queue until it times out. Cap in-flight requests instead of
// throttling requests-per-minute (a local server has no RPM limit).

const MAX_CONCURRENCY = Math.max(1, Number(process.env.LLM_MAX_CONCURRENCY ?? 1));

// llama.cpp / LM Studio divides the loaded context window evenly across parallel
// slots — it does NOT give each request the full window. With a 64768-token
// context and 12 slots, one request only gets ~5397 tokens of prompt+output.
// Overshooting that returns HTTP 400 "Context size has been exceeded", so track
// the budget and surface it in diagnostics rather than failing opaquely.
const CONTEXT_TOKENS = Number(process.env.LLM_CONTEXT_TOKENS ?? 64768);
const SLOT_TOKENS    = Math.floor(CONTEXT_TOKENS / MAX_CONCURRENCY);

console.log(
  `[llm] Concurrency: ${MAX_CONCURRENCY} · context ${CONTEXT_TOKENS} → ~${SLOT_TOKENS} tokens per slot`
);

/** Rough token estimate — good enough for budget warnings, not billing. */
function approxTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      chars += m.content.length;
    } else {
      for (const part of m.content) {
        if (part.type === 'text') chars += part.text.length;
      }
    }
  }
  return Math.ceil(chars / 3.2); // conservative for mixed Indonesian/English
}

let promptHighWater = 0;

class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.queue.push(resolve));
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next(); // hand the slot straight over — active count unchanged
    } else {
      this.active--;
    }
  }
}

const gate = new Semaphore(MAX_CONCURRENCY);

// ── Timeout helper ────────────────────────────────────────────────────────────

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`LLM request timed out after ${ms}ms (${label})`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── Core HTTP client ──────────────────────────────────────────────────────────

/**
 * Low-level HTTP call to the OpenAI-compatible chat completions endpoint.
 * Use chat() for all standard calls — it adds the concurrency gate, retry, and
 * automatic token-doubling on truncation.
 */
export async function createCompletion(params: {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;
}): Promise<ChatCompletionResponse> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model:       params.model,
        messages:    params.messages,
        temperature: params.temperature ?? 0.7,
        max_tokens:  params.max_tokens  ?? DEFAULT_MAX_TOKENS,
        stream:      false,
      }),
    });
  } catch (err) {
    const hint = IS_LOCAL
      ? ` Is the LM Studio server running at ${BASE_URL} with "${MODEL}" loaded?`
      : '';
    throw new Error(`LLM request to ${BASE_URL} failed: ${(err as Error).message}.${hint}`);
  }

  if (!res.ok) {
    const body = await res.text();
    if (/context size has been exceeded/i.test(body)) {
      const est = approxTokens(params.messages);
      throw new Error(
        `LLM context exceeded: prompt ≈${est} tokens but each parallel slot only ` +
        `holds ~${SLOT_TOKENS} (context ${CONTEXT_TOKENS} ÷ ${MAX_CONCURRENCY} concurrent). ` +
        `Lower LLM_MAX_CONCURRENCY, or raise the loaded context length in LM Studio.`
      );
    }
    throw new Error(`LLM API error ${res.status}: ${body}`);
  }

  return res.json() as Promise<ChatCompletionResponse>;
}

// ── High-level chat helper ────────────────────────────────────────────────────

/**
 * Send a chat completion request and return the text content.
 *
 * Automatic retry strategy:
 *   - finish_reason=length (truncated): doubles max_tokens and retries (up to MAX_TOKENS_CAP)
 *   - empty content: retries up to 3 times with the same token budget
 *   - timeout / API error: propagates immediately (caller's try/catch handles it)
 */
export async function chat(
  messages: ChatMessage[],
  opts: { temperature?: number; maxTokens?: number } = {}
): Promise<string> {
  let maxTokens = Math.min(
    Math.max(opts.maxTokens ?? DEFAULT_MAX_TOKENS, MIN_TOKENS),
    MAX_TOKENS_CAP
  );

  // Surface the largest prompt the pipeline actually produces, so the
  // concurrency/context budget can be tuned from data instead of guesswork.
  const est = approxTokens(messages);
  if (est > promptHighWater) {
    promptHighWater = est;
    const pct = Math.round((est / SLOT_TOKENS) * 100);
    console.log(`[llm] Largest prompt so far: ~${est} tokens (${pct}% of the ~${SLOT_TOKENS}-token slot)`);
    if (pct >= 80) {
      console.warn(`[llm] ⚠ Prompt is within 20% of the slot budget — lower LLM_MAX_CONCURRENCY.`);
    }
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    await gate.acquire();

    let response: ChatCompletionResponse;
    try {
      response = await withTimeout(
        createCompletion({
          model:       MODEL,
          messages,
          temperature: opts.temperature ?? 0.7,
          max_tokens:  maxTokens,
        }),
        CHAT_TIMEOUT_MS,
        `chat attempt ${attempt}`
      );
    } catch (err) {
      // Timeout or network error — propagate immediately, don't retry
      throw err;
    } finally {
      gate.release();
    }

    const choice       = response.choices[0];
    const content      = choice?.message?.content;
    const finishReason = choice?.finish_reason;

    // Truncated response — double the token budget and retry
    if (finishReason === 'length') {
      const next = Math.min(maxTokens * 2, MAX_TOKENS_CAP);
      console.warn(
        `[llm] Response truncated (finish_reason=length, tokens=${maxTokens}) — ` +
        `retrying with ${next} tokens (attempt ${attempt}/${MAX_ATTEMPTS})`
      );
      if (next === maxTokens) {
        // Already at cap — nothing more we can do
        throw new Error(
          `LLM response still truncated at max token cap (${MAX_TOKENS_CAP}). ` +
          `Raise LLM_MAX_TOKENS or shorten the prompt.`
        );
      }
      maxTokens = next;
      continue;
    }

    // Empty content — retry with the same settings
    if (!content || !content.trim()) {
      if (attempt < MAX_ATTEMPTS) {
        console.warn(
          `[llm] Empty response from ${MODEL} (attempt ${attempt}/${MAX_ATTEMPTS}) — retrying…`
        );
        continue;
      }
      throw new Error(`LLM returned empty response after ${attempt} attempt(s)`);
    }

    return content.trim();
  }

  throw new Error('LLM chat: exhausted all retry attempts');
}

// ── Image availability check ──────────────────────────────────────────────────

/**
 * Check whether an image URL is accessible (HTTP 2xx).
 * Relevance is evaluated downstream by the Editor's alt-text review.
 */
export async function evaluateImageRelevance(
  imageUrl: string,
  _topic:   string,
  _pillar:  string
): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeoutId  = setTimeout(() => controller.abort(), 5_000);
    const res = await fetch(imageUrl, { method: 'HEAD', signal: controller.signal });
    clearTimeout(timeoutId);
    return res.ok;
  } catch {
    return false;
  }
}

// ── JSON parsing helper ───────────────────────────────────────────────────────

/**
 * Parse a JSON response, stripping reasoning blocks and markdown code fences.
 * Small local models frequently wrap JSON in prose, so as a last resort the
 * outermost object/array span is extracted before giving up.
 */
export function parseJsonResponse<T>(raw: string): T {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned) as T;
  } catch (err) {
    const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim()) as T;
      } catch {
        /* fall through to the brace scan */
      }
    }

    const start = cleaned.search(/[{[]/);
    const end   = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'));
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    }

    throw err;
  }
}
