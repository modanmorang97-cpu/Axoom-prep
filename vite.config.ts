import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  const isCloudRunHosted = Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB);
  const disableHmr = process.env.DISABLE_HMR === 'true' || (isCloudRunHosted && process.env.DISABLE_HMR !== 'false');
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR and WS are disabled in AI Studio / Cloud Run hosted preview to prevent proxy WebSocket timeouts.
      hmr: disableHmr ? false : true,
      ws: disableHmr ? (false as const) : undefined,
      // Disable file watching when HMR is disabled to save CPU during edits.
      watch: disableHmr ? null : {},
    },
  };
});
