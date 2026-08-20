/**
 * Smoke test for the local LLM wiring.
 * Run: npm run llm:test   (from backend/)
 */
import { chat, parseJsonResponse, MODEL } from './src/services/llm';

async function main() {
  console.log(`\n── 1. Plain completion ───────────────────────────────`);
  const t0 = Date.now();
  const hello = await chat(
    [{ role: 'user', content: 'Reply with exactly: OK' }],
    { temperature: 0, maxTokens: 32 }
  );
  console.log(`   → ${JSON.stringify(hello)}  (${Date.now() - t0}ms)`);

  console.log(`\n── 2. Indonesian generation (pipeline's real workload) ─`);
  const t1 = Date.now();
  const id = await chat(
    [{
      role: 'user',
      content:
        'Tulis satu paragraf pendek (60 kata) dalam Bahasa Indonesia tentang ' +
        'rilis game baru. Jangan gunakan bahasa Inggris.',
    }],
    { temperature: 0.7, maxTokens: 512 }
  );
  console.log(`   → ${id.slice(0, 220)}…  (${Date.now() - t1}ms)`);

  console.log(`\n── 3. Structured JSON (scout/editor path) ─────────────`);
  const t2 = Date.now();
  const raw = await chat(
    [{
      role: 'user',
      content:
        'Classify this headline into one pillar: "Valorant Champions 2026 grand final recap".\n' +
        'Pillars: esports, videogame, entertainment, tech, streamer.\n' +
        'Respond with JSON only: {"pillar": "...", "confidence": 0.0}',
    }],
    { temperature: 0, maxTokens: 256 }
  );
  const parsed = parseJsonResponse<{ pillar: string; confidence: number }>(raw);
  console.log(`   raw    → ${JSON.stringify(raw)}`);
  console.log(`   parsed → ${JSON.stringify(parsed)}  (${Date.now() - t2}ms)`);

  console.log(`\n✅ ${MODEL} is wired up correctly.\n`);
}

main().catch((err) => {
  console.error(`\n❌ ${err.message}\n`);
  process.exit(1);
});
