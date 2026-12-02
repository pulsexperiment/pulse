import { defineConfig, loadEnv, type Plugin } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');

  // Local development against a remote engine that does not allow this origin:
  // set DEV_API_PROXY to the engine's URL and VITE_API_BASE to this dev server.
  const proxyTarget = env.DEV_API_PROXY;

  // Share cards need an absolute image URL. Netlify and Vercel both expose the
  // site's address at build time, so this usually needs no configuration.
  const siteUrl = (
    env.VITE_SITE_URL ||
    env.URL ||
    (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : '')
  ).replace(/\/+$/, '');

  // Without an engine the page shows simulated numbers, which search engines
  // should not index.
  const simulated = !env.VITE_API_BASE;

  const head: Plugin = {
    name: 'pulse-head',
    transformIndexHtml(html) {
      return html
        .replaceAll('__SITE_URL__', siteUrl)
        .replace('<!-- robots -->', simulated ? '<meta name="robots" content="noindex" />' : '');
    },
  };

  return {
    plugins: [head],
    server: {
      port: 5173,
      proxy: proxyTarget ? { '/api': { target: proxyTarget, changeOrigin: true } } : undefined,
    },
    build: {
      target: 'es2022',
      cssMinify: true,
      // Built files are named name.hash.ext. The earlier name-hash.ext addresses are retired:
      // the edge once cached a wrong answer under some of them for a year.
      rollupOptions: {
        output: {
          entryFileNames: 'assets/[name].[hash].js',
          chunkFileNames: 'assets/[name].[hash].js',
          assetFileNames: 'assets/[name].[hash][extname]',
        },
      },
    },
  };
});
