import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // Dev: run the core on 54000 with HANGAR_PROXY_MODE=none.
    proxy: { '/api': 'http://127.0.0.1:54000' },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
