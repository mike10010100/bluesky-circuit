import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  resolve: {
    alias: [{ find: /^zod$/, replacement: 'zod/v3' }],
  },
  server: {
    host: true,
    port: 5173,
    allowedHosts: true,
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          three: ['three'],
          atproto: ['@atproto/oauth-client-browser'],
        },
      },
    },
  },
});
