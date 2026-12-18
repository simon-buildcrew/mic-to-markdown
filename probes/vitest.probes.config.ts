import { playwright } from '@vitest/browser-playwright';
import { dirname } from 'node:path';
import { defineConfig } from 'vitest/config';

// Runs probes/transcribe.probe.ts in headless Chromium, the way the app will run: the app's chunk planner,
// ffmpeg.wasm encoder and Gemini client, with the browser calling the API. Started by probes/run.sh, which
// passes the settings in PROBE_* variables. Not part of the test suite.

const env = process.env;
const audio = env.PROBE_AUDIO ?? '';

export default defineConfig({
  optimizeDeps: { exclude: ['@ffmpeg/ffmpeg'] },
  server: { fs: { allow: ['..', ...[audio && dirname(audio), env.PROBE_OUT].filter((d): d is string => !!d)] } },
  define: {
    __PROBE__: JSON.stringify({
      audio,
      out: env.PROBE_OUT ?? '',
      chunkSec: Number(env.PROBE_CHUNK_SEC ?? 840),
      overlapSec: Number(env.PROBE_OVERLAP_SEC ?? 8),
      firstChunk: Number(env.PROBE_FIRST_CHUNK ?? 0),
      maxChunks: Number(env.PROBE_MAX_CHUNKS ?? 1),
      maxAudioMin: Number(env.PROBE_MAX_AUDIO_MIN ?? 0),
      vocabulary: env.PROBE_VOCABULARY ? env.PROBE_VOCABULARY.split(',') : [],
      maxAttempts: Number(env.PROBE_MAX_ATTEMPTS ?? 4),
      live: env.PROBE_LIVE === '1',
      apiKey: env.PROBE_LIVE === '1' ? (env.GEMINI_PROBE_KEY ?? '') : '',
    }),
  },
  test: {
    root: dirname(new URL(import.meta.url).pathname) + '/..',
    include: ['probes/**/*.probe.ts'],
    testTimeout: 60 * 60 * 1000,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
    },
  },
});
