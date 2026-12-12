import fs from 'node:fs';
import { createRequire } from 'node:module';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The Manrope font files are bundled into assets/; the SIL Open Font
// License travels with them (OFL-1.1 condition 2), served at
// /assets/LICENSE-manrope.txt (see NOTICE). A missing file fails the build.
function fontLicense(): Plugin {
  const require = createRequire(import.meta.url);
  return {
    name: 'hangar-font-license',
    apply: 'build',
    generateBundle() {
      const source = fs.readFileSync(require.resolve('@fontsource-variable/manrope/LICENSE'), 'utf8');
      if (!source.includes('SIL Open Font License')) this.error('the Manrope LICENSE is not the OFL text');
      this.emitFile({ type: 'asset', fileName: 'assets/LICENSE-manrope.txt', source });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), fontLicense()],
  server: {
    // Dev: run the core on 54000 with HANGAR_PROXY_MODE=none.
    proxy: { '/api': 'http://127.0.0.1:54000' },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
