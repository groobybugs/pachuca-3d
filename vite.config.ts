import { defineConfig } from 'vite';

const LAZY_CHUNK_NAME = /(?:^|\/)(?:three|GLTFLoader|gltf-loader|finishes|vegetation|districtGeometry|treeGeometry)-[^/]+\.js$/;

export default defineConfig({
  base: './',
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
          if (norm.includes('/node_modules/three/') || norm.includes('/node_modules/.pnpm/three@')) return 'three';
          return undefined;
        },
      },
    },
  },
});
