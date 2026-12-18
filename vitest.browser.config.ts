import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

// ffmpeg.wasm 0.12 runs only in browsers, so its tests run in headless Chromium: `pnpm test:browser`.
// The deploy workflow runs only `pnpm test`, so these never block a deploy.
export default defineConfig({
  optimizeDeps: { exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util'] },
  test: {
    include: ['tests/browser/**/*.test.ts'],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
    },
  },
});
