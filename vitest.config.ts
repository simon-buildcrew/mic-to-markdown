import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // File names carry local wall-clock time, so tests pin a zone with daylight saving time.
    env: { TZ: 'Europe/Berlin' },
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/browser/**', 'tests/built/**'],
  },
});
