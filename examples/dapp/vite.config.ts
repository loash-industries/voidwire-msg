import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig, loadEnv, type Plugin } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));

/**
 * GET /voidwire/search?q=… forwards to the voidwire.xyz entity search with the
 * API key added here, in the dev server. The key comes from VOIDWIRE_KEY in
 * the environment or in .env.local (git-ignored) and never reaches the browser.
 * Only the search route is forwarded.
 */
function voidwireSearch(key: string | undefined): Plugin {
  return {
    name: 'voidwire-search',
    configureServer(server) {
      server.middlewares.use('/voidwire/search', async (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (!key) {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: 'no_key', reason: 'Set VOIDWIRE_KEY in examples/dapp/.env.local and restart the dev server.' }));
          return;
        }
        const q = new URL(req.url ?? '', 'http://x').searchParams.get('q') ?? '';
        try {
          const r = await fetch(`https://api.voidwire.xyz/explore/v1/search?q=${encodeURIComponent(q)}`, { headers: { 'x-api-key': key } });
          res.statusCode = r.status;
          res.end(await r.text());
        } catch (e) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: 'upstream', reason: e instanceof Error ? e.message : String(e) }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // '' loads every variable, not just VITE_*. Only VITE_* ones are exposed to the app.
  const env = { ...loadEnv(mode, root, ''), ...process.env };
  return {
    plugins: [react(), voidwireSearch(env.VOIDWIRE_KEY)],
    server: { port: 5173, strictPort: true },
    resolve: {
      // Resolve @voidwirexyz/msg-sdk to its TypeScript source (its "source" export) rather than its built dist/.
      conditions: ['source', ...defaultClientConditions],
      // One copy of the Mysten packages for the SDK and the app, so Transaction and keypair types match.
      dedupe: ['@mysten/sui', '@mysten/seal', '@mysten/bcs'],
    },
    optimizeDeps: {
      // zstd-wasm finds its .wasm next to itself through import.meta.url, which pre-bundling breaks.
      exclude: ['@bokuweb/zstd-wasm'],
    },
    build: { target: 'es2022' },
  };
});
