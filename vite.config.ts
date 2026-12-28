import { defineConfig } from 'vite';

// GitHub Pages serves the app under /<repo name>/.
export default defineConfig({
  base: '/mic-to-markdown/',
  // Pre-bundling breaks the path to ffmpeg.wasm's worker file on the dev server.
  optimizeDeps: { exclude: ['@ffmpeg/ffmpeg'] },
});
