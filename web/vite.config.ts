import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import dotenv from 'dotenv';

// Read API_PORT from the project's .env so the dev proxy finds the API server.
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });
const apiTarget = `http://127.0.0.1:${process.env.API_PORT || 4100}`;

export default defineConfig({
  root: __dirname,
  plugins: [react()],
  server: {
    port: Number(process.env.WEB_PORT || 5180),
    strictPort: true,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: true },
      '/ws': { target: apiTarget.replace('http', 'ws'), ws: true },
    },
  },
  build: {
    outDir: 'dist', emptyOutDir: true, target: 'es2019',
    rollupOptions: {
      output: {
        // Large libraries get their own files: they change less often than the app, so browsers keep
        // them cached across updates, and the chart library loads only with the pages that draw charts.
        manualChunks(rawId) {
          const id = rawId.replace(/\\/g, '/');
          // App code: one file per page. Everything else is a library, including ids without a
          // node_modules path such as the bare "react/jsx-runtime" and Rollup's CommonJS helpers.
          if (/\/web\/(src\/|index\.html)/.test(id) && !id.includes('/node_modules/')) return undefined;
          // recharts and its whole dependency tree (react-smooth has its own nested copies).
          if (/\/node_modules\/(recharts|recharts-scale|react-smooth|react-resize-detector|victory-vendor|d3-[^/]+|internmap|decimal\.js-light|lodash|eventemitter3|fast-equals|reduce-css-calc|css-unit-converter|postcss-value-parser)\//.test(id)) return 'charts';
          if (/\/node_modules\/(@mui|@emotion|@popperjs|react-transition-group|stylis|hoist-non-react-statics)\//.test(id)) return 'mui';
          if (/\/node_modules\/qrcode-generator\//.test(id)) return undefined; // only the Settings page uses it
          // React, its JSX runtime and small shared helpers (react-is, prop-types, clsx, @babel/runtime).
          return 'vendor';
        },
      },
    },
  },
});
