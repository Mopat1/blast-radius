import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The API is served by FastAPI on the same origin in production.
// In development, proxy /api to a local uvicorn on :8000.
export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': 'http://127.0.0.1:8000', '/health': 'http://127.0.0.1:8000' } },
  build: {
    sourcemap: false,          // don't ship source maps to production
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 900,
  },
});
