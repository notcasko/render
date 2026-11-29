import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  base: './',
  plugins: [
    react(),
    tailwindcss(),
  ],
  server: {
    port: 5173,
    host: true,
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    include: ['unity-asset-reader', 'unity-asset-reader-texture'],
    exclude: ['@jsquash/webp'],
  },
});
