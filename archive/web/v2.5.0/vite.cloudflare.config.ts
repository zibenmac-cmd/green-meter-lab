import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiTarget = process.env.VITE_API_TARGET || 'https://um-sdg-greenpower.pages.dev';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  css: { postcss: { plugins: [] } },
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        headers: {
          Origin: apiTarget,
        },
      },
    },
  },
});
