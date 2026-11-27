import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// https://vite.dev/config/
export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  if (command === 'build' && mode === 'production') {
    const api = env.VITE_API_URL || '';
    if (!api) {
      // Not an error (the demo build is intentional for now), but never silent:
      // this is how the live site ended up without a backend.
      console.warn(
        '\n[elune] WARNING: VITE_API_URL is not set. This build runs in BROWSER-ONLY DEMO MODE:\n' +
          '        no backend, no database, no AI. Data stays in each visitor\'s browser.\n' +
          '        Set VITE_API_URL=https://<your-backend> in the hosting environment for a real deployment.\n'
      );
    } else if (/^http:\/\/(localhost|127\.0\.0\.1)/.test(api)) {
      console.warn(`\n[elune] WARNING: VITE_API_URL=${api} points at localhost; a deployed site cannot use it.\n`);
    } else if (!api.startsWith('https://')) {
      console.warn(`\n[elune] WARNING: VITE_API_URL=${api} is not HTTPS; browsers block it from an HTTPS page.\n`);
    }
  }
  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: 5173
    }
  };
});
