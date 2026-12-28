import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

// Everything that needs a headless Chromium: `pnpm test:browser`.
// The deploy workflow runs only `pnpm test`, so these never block a deploy.
export default defineConfig({
  test: {
    projects: [
      {
        // ffmpeg.wasm 0.12 runs only in browsers, so its tests run inside the page.
        optimizeDeps: { exclude: ['@ffmpeg/ffmpeg'] },
        test: {
          name: 'in the page',
          include: ['tests/browser/**/*.test.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
      {
        // The built app with its service worker, opened from outside: only so can a test stop the server or reload.
        test: {
          name: 'built app',
          include: ['tests/built/**/*.test.ts'],
          // Vite builds a development version when NODE_ENV says `test`, and that has no service worker.
          env: { NODE_ENV: 'production' },
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
