#!/usr/bin/env node
// Parse GLBs with the real three.js GLTFLoader (image decode stubbed in Node)
// and compare decoded world-space triangles against a baseline directory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Texture, TextureLoader, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

globalThis.self = globalThis;
if (typeof URL.createObjectURL !== 'function') URL.createObjectURL = () => 'blob:stub';
if (typeof URL.revokeObjectURL !== 'function') URL.revokeObjectURL = () => {};

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, '..');
const currentRoot = path.join(project, 'public', 'landmarks');
const oldRoot = process.argv[2] || process.env.OLD_GLB_DIR || null;

// Replace only image decode; geometry/accessor/node parsing remains stock GLTFLoader.
TextureLoader.prototype.load = function stubLoad(_url, onLoad) {
  const texture = new Texture();
  texture.name = 'stub';
  texture.image = { width: 1, height: 1 };
  if (onLoad) onLoad(texture);
  return texture;
};

function makeLoader() {
  return new GLTFLoader();
}

function normalizeValue(attr, array, index, component) {
  const value = array[index * attr.itemSize + component];
  if (!attr.normalized) return value;
  const max = attr.array instanceof Int16Array ? 32767
    : attr.array instanceof Int8Array ? 127
    : attr.array instanceof Uint16Array ? 65535
    : 255;
  return attr.array instanceof Int8Array || attr.array instanceof Int16Array
    ? Math.max(value / max, -1)
    : value / max;
}

function trianglesFromScene(scene) {
  scene.updateMatrixWorld(true);
  const triangles = [];
  scene.traverse((child) => {
    if (!child.isMesh) return;
    const geom = child.geometry;
    const pos = geom.getAttribute('position');
    if (!pos) return;
    const index = geom.getIndex();
    const count = index ? index.count : pos.count;
    const v = new Vector3();
    const points = [];
    for (let i = 0; i < count; i++) {
      const vi = index ? index.getX(i) : i;
      v.set(
        normalizeValue(pos, pos.array, vi, 0),
        normalizeValue(pos, pos.array, vi, 1),
        normalizeValue(pos, pos.array, vi, 2),
      ).applyMatrix4(child.matrixWorld);
      points.push([v.x, v.y, v.z]);
    }
    for (let i = 0; i + 2 < points.length; i += 3) {
      triangles.push([points[i], points[i + 1], points[i + 2]]);
    }
  });
  return triangles;
}

async function parseGlb(file) {
  const data = fs.readFileSync(file);
  const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  const gltf = await makeLoader().parseAsync(ab, '');
  const triangles = trianglesFromScene(gltf.scene);
  const box = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  for (const tri of triangles) {
    for (const p of tri) {
      for (let k = 0; k < 3; k++) {
        box.min[k] = Math.min(box.min[k], p[k]);
        box.max[k] = Math.max(box.max[k], p[k]);
      }
    }
  }
  return { triangles, box, bytes: data.length };
}

function maxError(a, b) {
  if (a.length !== b.length) {
    throw new Error(`triangle count mismatch ${a.length} vs ${b.length}`);
  }
  let max = 0;
  let maxAt = null;
  for (let t = 0; t < a.length; t++) {
    for (let v = 0; v < 3; v++) {
      for (let k = 0; k < 3; k++) {
        const d = Math.abs(a[t][v][k] - b[t][v][k]);
        if (d > max) {
          max = d;
          maxAt = { tri: t, vertex: v, axis: k };
        }
      }
    }
  }
  return { max, maxAt };
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.glb')) out.push(full);
  }
  return out;
}

const files = walk(currentRoot).sort();
if (!files.length) {
  console.error('No GLB files found');
  process.exit(1);
}
let failed = false;
for (const file of files) {
  const rel = path.relative(currentRoot, file);
  const current = await parseGlb(file);
  const height = rel.startsWith('reloj-monumental') ? 40 : 33;
  const yOk = Math.abs(current.box.min[1]) <= 0.001 &&
    Math.abs(current.box.max[1] - height) <= 0.001;
  if (!yOk) {
    console.error(`FAIL ${rel} bounds y=${current.box.min[1]}..${current.box.max[1]} expected 0..${height}`);
    failed = true;
  }
  if (!oldRoot) {
    console.log(`OK ${rel} triangles=${current.triangles.length} bytes=${current.bytes} ` +
      `y=${current.box.min[1].toFixed(4)}..${current.box.max[1].toFixed(4)}`);
    continue;
  }
  const oldFile = path.join(oldRoot, rel);
  if (!fs.existsSync(oldFile)) {
    console.error(`FAIL ${rel} missing baseline ${oldFile}`);
    failed = true;
    continue;
  }
  const old = await parseGlb(oldFile);
  const err = maxError(old.triangles, current.triangles);
  const ok = err.max < 0.01 && yOk;
  if (!ok) failed = true;
  console.log(`${ok ? 'OK' : 'FAIL'} ${rel} triangles=${current.triangles.length} ` +
    `bytes=${old.bytes}->${current.bytes} (${(current.bytes / old.bytes * 100).toFixed(1)}%) ` +
    `y=${current.box.min[1].toFixed(4)}..${current.box.max[1].toFixed(4)} ` +
    `maxPosError=${(err.max * 1000).toFixed(3)} mm` +
    (err.maxAt ? ` at tri=${err.maxAt.tri} v=${err.maxAt.vertex} axis=${err.maxAt.axis}` : ''));
  if (err.max >= 0.01) {
    console.error(`  max position error ${err.max} m >= 0.01 m`);
  }
}
process.exit(failed ? 1 : 0);
