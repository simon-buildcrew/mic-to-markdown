import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// GitHub Pages serves the app under /<repo name>/.
export default defineConfig({
  base: '/mic-to-markdown/',
  // Pre-bundling breaks the path to ffmpeg.wasm's worker file on the dev server.
  optimizeDeps: { exclude: ['@ffmpeg/ffmpeg'] },
  build: { rolldownOptions: { input: ['index.html', 'device-test.html'] } },
  plugins: [
    VitePWA({
      // A new version waits until the user accepts it; `autoUpdate` would reload a tab that is transcribing.
      registerType: 'prompt',
      // src/app/updates.ts registers the worker and offers the new version.
      injectRegister: false,
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,wasm}'],
        // The ffmpeg core is 32 MB.
        maximumFileSizeToCacheInBytes: 40 * 1024 * 1024,
      },
      manifest: {
        name: 'Mic-to-Markdown',
        short_name: 'Mic to MD',
        description: 'Turns microphone recordings into Markdown transcripts.',
        lang: 'en',
        display: 'standalone',
        // The page's light background, see index.html.
        theme_color: '#f6f6f4',
        background_color: '#f6f6f4',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
    }),
  ],
});
