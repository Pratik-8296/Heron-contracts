import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// In development, proxy the API to the Compose entry point (override with HERON_API).
export default defineConfig(({ mode }) => {
  const target = loadEnv(mode, '.', 'HERON_').HERON_API || 'http://localhost:8080';
  return {
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target, changeOrigin: true },
      '/socket.io': { target, ws: true, changeOrigin: true },
    },
  },
  build: { sourcemap: false, chunkSizeWarningLimit: 800 },
  };
});
