import { defineConfig, type Plugin } from 'vite';

const LAZY_CHUNK_NAME = /(?:^|\/)(?:three|GLTFLoader|gltf-loader|finishes|vegetation|districtGeometry|treeGeometry)-[^/]+\.js$/;

const THREE_LITE = decodeURIComponent(new URL('./src/threeLite.ts', import.meta.url).pathname);

// src/ usa una parte de Three.js: con la lista de src/threeLite.ts el empaquetador descarta lo demás.
const threeLite: Plugin = {
  name: 'three-lite',
  enforce: 'pre',
  resolveId(id, importer) {
    if (id !== 'three' || !importer) return null;
    const from = importer.replace(/\\/g, '/');
    return from.includes('/src/') && !from.includes('/node_modules/') && from !== THREE_LITE ? THREE_LITE : null;
  },
};

export default defineConfig({
  base: './',
  plugins: [threeLite],
  server: {
    port: 4188,
    strictPort: true,
    host: '127.0.0.1',
  },
  preview: {
    port: 4188,
    strictPort: true,
    host: '127.0.0.1',
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
    modulePreload: {
      resolveDependencies(_filename, deps) {
        // Never eagerly preload lazy 3D chunks from the entry or other chunks.
        return deps.filter((dep) => !LAZY_CHUNK_NAME.test(dep));
      },
    },
    rollupOptions: {
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (norm.includes('/maplibre-gl/')) return 'maplibre';
          if (norm.includes('/three/examples/jsm/loaders/GLTFLoader.js')) return 'GLTFLoader';
          if (norm.endsWith('/src/threeLite.ts')) return 'three';
          if (norm.includes('/node_modules/three/') || norm.includes('/node_modules/.pnpm/three@')) return 'three';
          return undefined;
        },
      },
    },
  },
});
