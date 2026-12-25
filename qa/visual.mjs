#!/usr/bin/env node
/**
 * Automated visual and performance checker for the Pachuca atlas.
 *
 * Drives the installed `playwright-cli` binary through child_process using a
 * dedicated named session (`qa-visual`, headless). No external dependencies.
 *
 * Usage:
 *   node qa/visual.mjs --url http://127.0.0.1:4199/ --out DIR
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_VIEWS_PATH = path.join(SCRIPT_DIR, 'visual-views.json');
const CLI = process.env.PLAYWRIGHT_CLI || 'playwright-cli';
const SESSION = 'qa-visual';
const SESSION_ARGS = [`-s=${SESSION}`];
const PLAZA = [-98.7318009, 20.1275717];
const DISTRICT_ZOOM = 16;
const DISTRICT_RADIUS_M = 400;
const DESKTOP_VIEWPORT = { width: 1280, height: 720 };

function parseArgs(argv) {
  const args = { url: null, out: null, views: DEFAULT_VIEWS_PATH, timeout: 45000 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log('Uso: node qa/visual.mjs --url URL --out DIR [--views FILE] [--timeout MS]');
      process.exit(0);
    } else if (arg === '--url') {
      args.url = argv[++i];
    } else if (arg === '--out') {
      args.out = argv[++i];
    } else if (arg === '--views') {
      args.views = path.resolve(argv[++i]);
    } else if (arg === '--timeout') {
      args.timeout = Number(argv[++i]);
    } else {
      throw new Error(`Argumento desconocido: ${arg}`);
    }
  }
  if (!args.url || !args.out) {
    throw new Error('Faltan --url y/o --out. Uso: node qa/visual.mjs --url http://127.0.0.1:4199/ --out DIR');
  }
  if (!Number.isFinite(args.timeout) || args.timeout < 1000) {
    throw new Error('--timeout debe ser un numero de milisegundos >= 1000');
  }
  return args;
}

function runRaw(args, { cwd, timeout = 30000 } = {}) {
  const res = spawnSync(CLI, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: process.env,
  });
  if (res.error) {
    throw new Error(`No se pudo ejecutar ${CLI} (${args.join(' ')}): ${res.error.message}`);
  }
  return res;
}

function rawErrorMessage(args, res) {
  const out = (res.stdout || '').trim();
  const err = (res.stderr || '').trim();
  return `playwright-cli ${args.join(' ')} fallo (exit ${res.status ?? 'null'}, signal ${res.signal ?? 'none'}): ${err || out || '(sin salida)'}`;
}

function runCliJson(args, { cwd, timeout = 30000 } = {}) {
  const fullArgs = [...SESSION_ARGS, '--json', ...args];
  const res = runRaw(fullArgs, { cwd, timeout });
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  if (!stdout) {
    if (res.status !== 0) throw new Error(rawErrorMessage(args, res));
    return undefined;
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    throw new Error(
      `Respuesta JSON invalida de playwright-cli ${args[0]}: ${err.message}\nstdout: ${stdout.slice(0, 800)}\nstderr: ${stderr.slice(0, 800)}`,
    );
  }
  if (parsed && (parsed.isError || parsed.error)) {
    const msg = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message || JSON.stringify(parsed.error);
    throw new Error(`playwright-cli ${args[0]} error: ${msg}`);
  }
  if (res.status !== 0) throw new Error(rawErrorMessage(args, res));
  return parsed?.result;
}

function unwrapResult(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (/^[\[{"]/.test(trimmed) || /^(?:true|false|null|-?\d)/.test(trimmed)) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

function evalPage(fn, arg, { cwd, timeout = 60000 } = {}) {
  const code = arg === undefined
    ? `(${fn.toString()})()`
    : `(${fn.toString()})(${JSON.stringify(arg)})`;
  return unwrapResult(runCliJson(['eval', code], { cwd, timeout }));
}

function runCode(code, { cwd, timeout = 90000 } = {}) {
  return unwrapResult(runCliJson(['run-code', code], { cwd, timeout }));
}

function haversineMeters(a, b) {
  const R = 6371008.8;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLon = toRad(b[0] - a[0]);
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/* -------------------------------------------------------------------------- */
/* In-page functions (serialized and sent to playwright-cli eval/run-code)     */
/* -------------------------------------------------------------------------- */

function initScriptFn() {
  const qa = { errors: [], longTasks: [], firstIdle: null, _attached: false };
  window.__qa = qa;
  const originalError = console.error.bind(console);
  console.error = (...args) => {
    try {
      const message = args
        .map((a) => {
          try {
            if (typeof a === 'string') return a;
            if (a && typeof a.stack === 'string') return a.stack;
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        })
        .join(' ');
      qa.errors.push({ kind: 'console.error', message });
    } catch {
      /* noop */
    }
    return originalError(...args);
  };
  window.addEventListener('error', (event) => {
    qa.errors.push({
      kind: 'error',
      message: event?.message || String(event?.error || 'window error'),
    });
  });
  window.addEventListener('unhandledrejection', (event) => {
    let message;
    try {
      message = event?.reason?.stack || event?.reason?.message || String(event?.reason);
    } catch {
      message = 'unhandledrejection';
    }
    qa.errors.push({ kind: 'unhandledrejection', message });
  });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration > 50) {
          qa.longTasks.push({ startTime: entry.startTime, duration: entry.duration });
        }
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {
    /* PerformanceObserver longtask not available */
  }
  const attach = () => {
    const atlas = window.__atlas;
    if (atlas && atlas.map && !qa._attached) {
      qa._attached = true;
      atlas.map.on('idle', () => {
        if (qa.firstIdle == null) qa.firstIdle = performance.now();
      });
      return;
    }
    if (!qa._attached) setTimeout(attach, 15);
  };
  attach();
}

function waitForAtlasAndIdleFn(maxMs) {
  return (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = performance.now();
    while (!window.__atlas) {
      if (performance.now() - t0 > maxMs) {
        const banner = document.getElementById('data-banner-text')?.textContent || '';
        throw new Error(
          `Timeout esperando window.__atlas tras ${Math.round(maxMs)} ms` +
            (banner ? ` (banner: ${banner})` : ` (title: ${document.title})`),
        );
      }
      await sleep(100);
    }
    const atlas = window.__atlas;
    if (!atlas.map) throw new Error('window.__atlas existe pero no expone .map');
    await new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        atlas.map.off('idle', onIdle);
      };
      const onIdle = () => {
        if (done) return;
        done = true;
        cleanup();
        if (window.__qa && window.__qa.firstIdle == null) window.__qa.firstIdle = performance.now();
        resolve();
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(
          new Error(
            `Timeout esperando map idle inicial tras ${Math.round(maxMs)} ms ` +
              `(loaded=${atlas.map.loaded()}, styleLoaded=${atlas.map.isStyleLoaded()})`,
          ),
        );
      }, maxMs);
      atlas.map.on('idle', onIdle);
      atlas.map.triggerRepaint();
    });
    const deadline = performance.now() + maxMs;
    while (
      atlas.districtLayer &&
      !atlas.districtLayer.ready &&
      !(typeof atlas.districtLayer.isFailed === 'function' && atlas.districtLayer.isFailed())
    ) {
      if (performance.now() > deadline) {
        throw new Error(`Timeout esperando districtLayer.ready tras ${Math.round(maxMs)} ms`);
      }
      await sleep(100);
    }
    const center = atlas.map.getCenter();
    const ds = atlas.districtLayer && typeof atlas.districtLayer.getRenderState === 'function'
      ? atlas.districtLayer.getRenderState()
      : null;
    const qa = window.__qa || {};
    return {
      hasAtlas: true,
      is3d: Boolean(atlas.is3d),
      detailMode: document.documentElement.dataset.atlasDetail === 'alturas' ? 'alturas' : 'fachadas',
      zoom: atlas.map.getZoom(),
      pitch: atlas.map.getPitch(),
      bearing: atlas.map.getBearing(),
      center: [center.lng, center.lat],
      viewport: { width: window.innerWidth, height: window.innerHeight },
      loaded: atlas.map.loaded(),
      styleLoaded: atlas.map.isStyleLoaded(),
      districtActive: Boolean(atlas.districtLayer && atlas.districtLayer.active),
      districtRenderStateActive: Boolean(ds && ds.active),
      districtReady: Boolean(atlas.districtLayer && atlas.districtLayer.ready),
      districtFailed: Boolean(
        atlas.districtLayer &&
          typeof atlas.districtLayer.isFailed === 'function' &&
          atlas.districtLayer.isFailed(),
      ),
      districtCoveredCount: ds && Array.isArray(ds.coveredIds) ? ds.coveredIds.length : 0,
      firstIdle: qa.firstIdle != null ? qa.firstIdle : null,
      errors: Array.isArray(qa.errors) ? qa.errors.slice() : [],
    };
  })();
}

function applyViewFn(spec) {
  return (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const atlas = window.__atlas;
    if (!atlas || !atlas.map) throw new Error('window.__atlas no esta disponible');
    const map = atlas.map;
    const want3d = spec.projection !== '2d';
    if (Boolean(atlas.is3d) !== want3d) {
      atlas.toggle3D();
      await sleep(750);
    }
    const wantFachadas = spec.mode !== 'alturas';
    const isFachadas = document.documentElement.dataset.atlasDetail !== 'alturas';
    if (isFachadas !== wantFachadas) {
      const btn = document.getElementById(wantFachadas ? 'btn-fachadas' : 'btn-alturas');
      if (!btn) throw new Error(`No se encontro boton de modo ${wantFachadas ? 'fachadas' : 'alturas'}`);
      btn.click();
      await sleep(150);
    }
    const timeoutMs = spec.timeoutMs || 25000;
    await new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        map.off('idle', onIdle);
      };
      const onIdle = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error(`Timeout: map no llego a idle para la vista ${spec.id} tras ${timeoutMs} ms`));
      }, timeoutMs);
      map.on('idle', onIdle);
      map.jumpTo({
        center: spec.center,
        zoom: spec.zoom,
        pitch: spec.pitch,
        bearing: spec.bearing,
      });
      map.triggerRepaint();
    });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const center = map.getCenter();
    const ds = atlas.districtLayer && typeof atlas.districtLayer.getRenderState === 'function'
      ? atlas.districtLayer.getRenderState()
      : null;
    const qa = window.__qa || {};
    return {
      is3d: Boolean(atlas.is3d),
      detailMode: document.documentElement.dataset.atlasDetail === 'alturas' ? 'alturas' : 'fachadas',
      zoom: map.getZoom(),
      pitch: map.getPitch(),
      bearing: map.getBearing(),
      center: [center.lng, center.lat],
      viewport: { width: window.innerWidth, height: window.innerHeight },
      loaded: map.loaded(),
      styleLoaded: map.isStyleLoaded(),
      districtActive: Boolean(atlas.districtLayer && atlas.districtLayer.active),
      districtRenderStateActive: Boolean(ds && ds.active),
      districtReady: Boolean(atlas.districtLayer && atlas.districtLayer.ready),
      districtFailed: Boolean(
        atlas.districtLayer &&
          typeof atlas.districtLayer.isFailed === 'function' &&
          atlas.districtLayer.isFailed(),
      ),
      districtCoveredCount: ds && Array.isArray(ds.coveredIds) ? ds.coveredIds.length : 0,
      errors: Array.isArray(qa.errors) ? qa.errors.slice() : [],
    };
  })();
}

function getQaErrorsFn() {
  const qa = window.__qa || {};
  return { errors: Array.isArray(qa.errors) ? qa.errors.slice() : [] };
}

function loadMetricsFn() {
  const nav = performance.getEntriesByType('navigation')[0] || null;
  const resources = performance.getEntriesByType('resource');
  const sizeOf = (entry) => {
    if (!entry) return 0;
    if (typeof entry.transferSize === 'number' && entry.transferSize > 0) return entry.transferSize;
    if (typeof entry.encodedBodySize === 'number' && entry.encodedBodySize > 0) return entry.encodedBodySize;
    if (typeof entry.decodedBodySize === 'number' && entry.decodedBodySize > 0) return entry.decodedBodySize;
    return 0;
  };
  const all = [nav, ...resources].filter(Boolean);
  const transferredBytes = all.reduce((sum, entry) => sum + sizeOf(entry), 0);
  const byType = {};
  for (const entry of resources) {
    const key = entry.initiatorType || 'other';
    byType[key] = (byType[key] || 0) + 1;
  }
  const qa = window.__qa || {};
  return {
    requests: all.length,
    resourceRequests: resources.length,
    transferredBytes,
    transferredKB: Math.round((transferredBytes / 1024) * 10) / 10,
    timeToFirstIdleMs: qa.firstIdle != null ? Math.round(qa.firstIdle * 10) / 10 : null,
    domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd * 10) / 10 : null,
    loadEventMs: nav ? Math.round(nav.loadEventEnd * 10) / 10 : null,
    byInitiatorType: byType,
  };
}

function benchmarkSweepFn(durationMs) {
  return (async () => {
    const atlas = window.__atlas;
    if (!atlas || !atlas.map) throw new Error('window.__atlas no esta disponible para benchmark');
    const map = atlas.map;
    const canvas = map.getCanvas();
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    let renderer = 'unknown';
    let vendor = 'unknown';
    let isSwiftShader = false;
    if (gl) {
      try {
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
        vendor = String(dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR));
      } catch {
        renderer = 'unknown';
        vendor = 'unknown';
      }
      isSwiftShader = /swiftshader/i.test(renderer);
    }
    const TRIANGLES = 0x0004;
    const TRIANGLE_STRIP = 0x0005;
    const TRIANGLE_FAN = 0x0006;
    const triFor = (mode, count) => {
      if (!Number.isFinite(count) || count <= 0) return 0;
      if (mode === TRIANGLES) return count / 3;
      if (mode === TRIANGLE_STRIP || mode === TRIANGLE_FAN) return Math.max(0, count - 2);
      return 0;
    };
    const stats = { drawCalls: 0, triangles: 0 };
    const originals = {};
    let instrumented = false;
    if (gl) {
      for (const method of ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced']) {
        if (typeof gl[method] === 'function') {
          originals[method] = gl[method];
        }
      }
      try {
        for (const method of Object.keys(originals)) {
          gl[method] = function patchedDraw(...args) {
            const mode = args[0];
            let count = 0;
            let instances = 1;
            if (method === 'drawElements') count = args[1];
            else if (method === 'drawArrays') count = args[2];
            else if (method === 'drawElementsInstanced') {
              count = args[1];
              instances = args[4] ?? 1;
            } else if (method === 'drawArraysInstanced') {
              count = args[2];
              instances = args[3] ?? 1;
            }
            stats.drawCalls += 1;
            stats.triangles += triFor(mode, count) * (Number.isFinite(instances) ? instances : 1);
            return originals[method].apply(gl, args);
          };
        }
        instrumented = Object.keys(originals).length > 0;
      } catch {
        instrumented = false;
        for (const method of Object.keys(originals)) {
          try {
            gl[method] = originals[method];
          } catch {
            /* noop */
          }
        }
      }
    }
    const origin = [-98.7318009, 20.1275717];
    const frames = [];
    let renderCount = 0;
    const onRender = () => {
      renderCount += 1;
    };
    map.on('render', onRender);
    const sweepStart = performance.now();
    let last = null;
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error(`Timeout en benchmark de camara tras ${durationMs + 12000} ms`));
        }, durationMs + 12000);
        function tick(now) {
          if (settled) return;
          if (last !== null) frames.push(now - last);
          last = now;
          const elapsed = now - sweepStart;
          if (elapsed >= durationMs) {
            settled = true;
            clearTimeout(timer);
            resolve();
            return;
          }
          const t = elapsed / durationMs;
          const ang = t * Math.PI * 2 * 1.5;
          const lng = origin[0] + Math.cos(ang) * 0.0011;
          const lat = origin[1] + Math.sin(ang) * 0.00095;
          map.jumpTo({
            center: [lng, lat],
            zoom: 17.2 + 0.8 * Math.sin(ang * 2),
            pitch: 55 + 8 * Math.sin(ang),
            bearing: ((ang * 180) / Math.PI) % 360,
          });
          requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    } finally {
      map.off('render', onRender);
      if (gl) {
        for (const method of Object.keys(originals)) {
          try {
            gl[method] = originals[method];
          } catch {
            /* noop */
          }
        }
      }
    }
    const sweepEnd = performance.now();
    const qa = window.__qa || {};
    const longTasks = (Array.isArray(qa.longTasks) ? qa.longTasks : [])
      .filter((entry) => entry.startTime >= sweepStart && entry.startTime <= sweepEnd)
      .map((entry) => ({
        startTimeMs: Math.round(entry.startTime * 10) / 10,
        durationMs: Math.round(entry.duration * 10) / 10,
      }));
    const sorted = [...frames].sort((a, b) => a - b);
    const percentile = (p) => {
      if (sorted.length === 0) return null;
      const idx = (sorted.length - 1) * p;
      const lo = Math.floor(idx);
      const hi = Math.ceil(idx);
      if (lo === hi) return sorted[lo];
      return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
    };
    const p50 = percentile(0.5);
    const p95 = percentile(0.95);
    const round = (v, d = 2) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
    const renderedFrames = renderCount > 0 ? renderCount : frames.length;
    const fps = p50 && p50 > 0 ? 1000 / p50 : null;
    return {
      durationMs,
      framesMeasured: frames.length,
      renderedFrames: renderCount,
      p50FrameMs: round(p50),
      p95FrameMs: round(p95),
      minFrameMs: sorted.length ? round(sorted[0]) : null,
      maxFrameMs: sorted.length ? round(sorted[sorted.length - 1]) : null,
      fpsFromP50: round(fps, 2),
      jsLongTasksOver50ms: longTasks.length,
      jsLongTasks: longTasks,
      drawCallsTotal: Math.round(stats.drawCalls),
      trianglesTotal: Math.round(stats.triangles),
      drawCallsPerFrame: renderedFrames > 0 ? round(stats.drawCalls / renderedFrames, 1) : null,
      trianglesPerFrame: renderedFrames > 0 ? round(stats.triangles / renderedFrames, 1) : null,
      drawCallInstrumented: instrumented,
      webgl: {
        renderer,
        vendor,
        isSwiftShader,
        fpsNote: isSwiftShader
          ? 'WebGL renderer is SwiftShader (software). FPS is NOT representative of a real GPU; no FPS assertion is applied.'
          : null,
      },
    };
  })();
}

/* -------------------------------------------------------------------------- */
/* PNG analysis (no dependencies)                                             */
/* -------------------------------------------------------------------------- */

function analyzePng(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(sig)) {
    throw new Error('No es un PNG valido (firma incorrecta)');
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + length);
    pos += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (!width || !height) throw new Error('PNG sin dimensiones IHDR');
  if (bitDepth !== 8) throw new Error(`PNG bitDepth no soportado: ${bitDepth}`);
  if (interlace !== 0) throw new Error('PNG entrelazado no soportado');
  const channelsByType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) throw new Error(`PNG colorType no soportado: ${colorType}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) throw new Error('Datos PNG incompletos');
  const bpp = channels;
  let prev = Buffer.alloc(stride);
  let out = Buffer.alloc(stride);
  const sampleStep = Math.max(1, Math.floor(Math.sqrt((width * height) / 25000)));
  const colors = new Set();
  let samples = 0;
  let sum = 0;
  let sumSq = 0;
  let min = 255;
  let max = 0;
  let nonOpaque = 0;
  let fullyTransparent = 0;
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let i = 0; i < stride; i += 1) {
      const value = raw[rowStart + 1 + i];
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      let recon;
      if (filter === 0) recon = value;
      else if (filter === 1) recon = value + left;
      else if (filter === 2) recon = value + up;
      else if (filter === 3) recon = value + ((left + up) >> 1);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        recon = value + pr;
      } else {
        throw new Error(`Filtro PNG desconocido: ${filter}`);
      }
      out[i] = recon & 0xff;
    }
    if (y % sampleStep === 0) {
      for (let x = 0; x < width; x += sampleStep) {
        const idx = x * channels;
        let r;
        let g;
        let b;
        let a = 255;
        if (channels === 1) {
          r = g = b = out[idx];
        } else if (channels === 2) {
          r = g = b = out[idx];
          a = out[idx + 1];
        } else if (channels === 3) {
          r = out[idx];
          g = out[idx + 1];
          b = out[idx + 2];
        } else {
          r = out[idx];
          g = out[idx + 1];
          b = out[idx + 2];
          a = out[idx + 3];
        }
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        samples += 1;
        sum += luma;
        sumSq += luma * luma;
        if (luma < min) min = luma;
        if (luma > max) max = luma;
        if (a < 255) nonOpaque += 1;
        if (a === 0) fullyTransparent += 1;
        colors.add((r << 16) | (g << 8) | b);
      }
    }
    const tmp = prev;
    prev = out;
    out = tmp;
  }
  const mean = samples > 0 ? sum / samples : 0;
  const variance = samples > 0 ? Math.max(0, sumSq / samples - mean * mean) : 0;
  const stdLuma = Math.sqrt(variance);
  const transparentRatio = samples > 0 ? fullyTransparent / samples : 1;
  const blankReason = [];
  if (colors.size < 8) blankReason.push(`uniqueColors=${colors.size}<8`);
  if (stdLuma < 3) blankReason.push(`stdLuma=${stdLuma.toFixed(2)}<3`);
  if (transparentRatio > 0.98) blankReason.push(`transparentRatio=${transparentRatio.toFixed(2)}>0.98`);
  if (buf.length < 4000) blankReason.push(`bytes=${buf.length}<4000`);
  return {
    bytes: buf.length,
    width,
    height,
    colorType,
    samples,
    uniqueColors: colors.size,
    meanLuma: Math.round(mean * 100) / 100,
    stdLuma: Math.round(stdLuma * 100) / 100,
    lumaMin: Math.round(min * 100) / 100,
    lumaMax: Math.round(max * 100) / 100,
    nonOpaqueRatio: samples > 0 ? Math.round((nonOpaque / samples) * 1000) / 1000 : null,
    blank: blankReason.length > 0,
    blankReason: blankReason.join('; '),
  };
}

/* -------------------------------------------------------------------------- */
/* HTML helpers                                                               */
/* -------------------------------------------------------------------------- */

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildContactSheet(report) {
  const views = report.views || [];
  const badge = (ok, label) =>
    `<span class="badge ${ok ? 'ok' : 'fail'}">${escapeHtml(label)}</span>`;
  const benchmark = report.benchmark;
  const webgl = report.webgl || benchmark?.webgl || {};
  const cards = views
    .map((view) => {
      const assertions = view.assertions || {};
      const items = Object.entries(assertions)
        .map(
          ([key, entry]) =>
            `<li>${badge(Boolean(entry.pass), entry.pass ? 'PASS' : 'FAIL')} <code>${escapeHtml(key)}</code>${
              entry.applicable === false ? ' (no aplica)' : ''
            }: ${escapeHtml(entry.detail || '')}</li>`,
        )
        .join('');
      const img = view.screenshot
        ? `<a href="${escapeHtml(view.screenshot)}"><img loading="lazy" src="${escapeHtml(view.screenshot)}" alt="${escapeHtml(view.title || view.id)}"></a>`
        : '<div class="missing">Sin captura</div>';
      const state = view.state || {};
      const camera = state.center
        ? `z${Number(state.zoom).toFixed(2)} · pitch ${Number(state.pitch).toFixed(1)}° · bearing ${Number(state.bearing).toFixed(1)}° · [${Number(state.center[0]).toFixed(5)}, ${Number(state.center[1]).toFixed(5)}]`
        : '';
      const png = view.png
        ? `${view.png.width}x${view.png.height} · ${Math.round(view.png.bytes / 1024)} KB · ${view.png.uniqueColors} colores · std ${view.png.stdLuma}`
        : '';
      return `<article class="card ${view.ok ? 'card-ok' : 'card-fail'}" id="${escapeHtml(view.id)}">
  <header><h2>${escapeHtml(String(view.index ?? '').padStart(2, '0'))}. ${escapeHtml(view.title || view.id)}</h2>${badge(Boolean(view.ok), view.ok ? 'PASS' : 'FAIL')}</header>
  <p class="desc">${escapeHtml(view.description || '')}</p>
  ${img}
  <p class="meta">${escapeHtml(camera)}</p>
  <p class="meta">${escapeHtml(png)}</p>
  <ul class="checks">${items}</ul>
  ${view.error ? `<p class="error">${escapeHtml(view.error)}</p>` : ''}
</article>`;
    })
    .join('\n');
  const globalChecks = (report.globalAssertions || [])
    .map(
      (entry) =>
        `<li>${badge(Boolean(entry.pass), entry.pass ? 'PASS' : 'FAIL')} <code>${escapeHtml(entry.name)}</code>: ${escapeHtml(entry.detail || '')}</li>`,
    )
    .join('');
  const swWarning = webgl.isSwiftShader
    ? `<div class="warning"><strong>SwiftShader:</strong> ${escapeHtml(
        webgl.fpsNote || 'FPS is NOT representative of a real GPU.',
      )}</div>`
    : '';
  const longTasks = benchmark?.jsLongTasks?.length
    ? benchmark.jsLongTasks
        .map((t) => `${t.startTimeMs}ms (+${t.durationMs}ms)`)
        .join(', ')
    : 'none';
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QA visual Pachuca Atlas</title>
<style>
  :root { color-scheme: light; --ink:#2c241c; --muted:#6d6255; --paper:#f7f1e7; --card:#fffaf1; --ok:#2e6b45; --fail:#a5362b; --line:#ded2c0; }
  * { box-sizing: border-box; }
  body { margin:0; padding:24px; background:var(--paper); color:var(--ink); font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; }
  h1 { margin:0 0 8px; font-size:26px; }
  .summary { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; margin:18px 0 24px; }
  .panel { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; }
  .panel h3 { margin:0 0 8px; font-size:13px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }
  .panel p { margin:4px 0; font-size:14px; }
  .warning { background:#fff0d6; border:1px solid #d9a441; border-radius:10px; padding:12px 14px; margin:0 0 20px; }
  ul.checks { margin:10px 0 0; padding:0; list-style:none; font-size:13px; display:grid; gap:4px; }
  .badge { display:inline-block; padding:1px 7px; border-radius:999px; font-size:11px; font-weight:700; color:#fff; }
  .badge.ok { background:var(--ok); }
  .badge.fail { background:var(--fail); }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(360px,1fr)); gap:18px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px; overflow:hidden; }
  .card-fail { border-color:#dba39c; }
  .card header { display:flex; justify-content:space-between; align-items:center; gap:8px; }
  .card h2 { margin:0; font-size:16px; }
  .desc { color:var(--muted); font-size:13px; margin:8px 0; }
  .card img { width:100%; height:auto; display:block; border:1px solid var(--line); border-radius:8px; background:#ddd; }
  .meta { font-size:12px; color:var(--muted); margin:6px 0 0; word-break:break-word; }
  .missing { padding:48px 12px; text-align:center; border:1px dashed var(--fail); border-radius:8px; color:var(--fail); }
  .error { color:var(--fail); font-size:13px; }
  code { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; }
</style>
</head>
<body>
<h1>QA visual y de rendimiento · Pachuca Atlas</h1>
<p>URL: <code>${escapeHtml(report.url || '')}</code> · Generado: ${escapeHtml(report.generatedAt || '')} · Estado: ${badge(Boolean(report.ok), report.ok ? 'PASS' : 'FAIL')}</p>
${swWarning}
<div class="summary">
  <div class="panel"><h3>Benchmark camara</h3>
    <p>p50: <strong>${benchmark?.p50FrameMs ?? 'n/a'} ms</strong> · p95: <strong>${benchmark?.p95FrameMs ?? 'n/a'} ms</strong></p>
    <p>Frames: ${benchmark?.framesMeasured ?? 'n/a'} · FPS aprox: ${benchmark?.fpsFromP50 ?? 'n/a'}</p>
    <p>Long tasks &gt;50 ms: ${benchmark?.jsLongTasksOver50ms ?? 'n/a'} (${escapeHtml(longTasks)})</p>
  </div>
  <div class="panel"><h3>WebGL</h3>
    <p>${escapeHtml(webgl.renderer || 'unknown')}</p>
    <p>${escapeHtml(webgl.vendor || '')}</p>
    <p>SwiftShader: ${webgl.isSwiftShader ? 'SI - FPS no representativo' : 'no'}</p>
  </div>
  <div class="panel"><h3>Dibujo</h3>
    <p>Draw calls/frame: ${benchmark?.drawCallsPerFrame ?? 'n/a'}</p>
    <p>Triangulos/frame: ${benchmark?.trianglesPerFrame ?? 'n/a'}</p>
    <p>Total: ${benchmark?.drawCallsTotal ?? 'n/a'} draw calls · ${benchmark?.trianglesTotal ?? 'n/a'} triangulos</p>
  </div>
  <div class="panel"><h3>Carga</h3>
    <p>Peticiones: ${report.load?.requests ?? 'n/a'}</p>
    <p>Transferido: ${report.load?.transferredKB ?? 'n/a'} KB</p>
    <p>Primer idle: ${report.load?.timeToFirstIdleMs ?? 'n/a'} ms</p>
  </div>
</div>
<div class="panel" style="margin-bottom:20px"><h3>Asercciones globales</h3><ul class="checks">${globalChecks || '<li>Sin aserciones globales</li>'}</ul></div>
<div class="grid">
${cards}
</div>
</body>
</html>
`;
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });
  const viewsConfig = JSON.parse(fs.readFileSync(args.views, 'utf8'));
  if (!Array.isArray(viewsConfig) || viewsConfig.length === 0) {
    throw new Error(`Archivo de vistas vacio o invalido: ${args.views}`);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    url: args.url,
    outDir,
    session: SESSION,
    playwrightCli: CLI,
    ok: false,
    globalAssertions: [],
    failures: [],
    errors: [],
    load: null,
    webgl: null,
    benchmark: null,
    views: [],
  };

  let sessionOpened = false;
  let exitCode = 0;
  let currentViewport = { ...DESKTOP_VIEWPORT };
  let seenErrorCount = 0;

  const addGlobalAssertion = (name, pass, detail) => {
    report.globalAssertions.push({ name, pass: Boolean(pass), detail: detail || '' });
    if (!pass) report.failures.push(`${name}: ${detail || 'fallo'}`);
  };
  const addViewAssertion = (view, key, pass, detail, applicable = true) => {
    view.assertions[key] = { pass: Boolean(pass), detail: detail || '', applicable };
    if (applicable && !pass) {
      view.ok = false;
      report.failures.push(`${view.id}: ${key}: ${detail || 'fallo'}`);
    }
  };

  const resizeViewport = (width, height) => {
    if (currentViewport.width === width && currentViewport.height === height) return;
    runCliJson(['resize', String(width), String(height)], { cwd: outDir, timeout: 15000 });
    currentViewport = { width, height };
  };

  try {
    console.log(`[qa-visual] Abriendo sesion ${SESSION} (headless) para ${args.url}`);
    const openRes = runRaw([...SESSION_ARGS, 'open', 'about:blank', '--idle-timeout=1800000'], {
      cwd: outDir,
      timeout: 60000,
    });
    if (openRes.status !== 0) throw new Error(rawErrorMessage(['open'], openRes));
    sessionOpened = true;

    const navTimeout = Math.max(10000, args.timeout - 5000);
    const code = `async (page) => {
      await page.addInitScript(${initScriptFn.toString()});
      await page.goto(${JSON.stringify(args.url)}, { waitUntil: 'domcontentloaded', timeout: ${navTimeout} });
      return { navigated: true };
    }`;
    runCode(code, { cwd: outDir, timeout: args.timeout + 30000 });
    console.log('[qa-visual] Esperando window.__atlas y map idle...');
    const initialState = await evalPage(waitForAtlasAndIdleFn, args.timeout, {
      cwd: outDir,
      timeout: args.timeout + 15000,
    });
    report.initialState = {
      is3d: initialState.is3d,
      detailMode: initialState.detailMode,
      zoom: initialState.zoom,
      pitch: initialState.pitch,
      bearing: initialState.bearing,
      center: initialState.center,
      viewport: initialState.viewport,
      districtReady: initialState.districtReady,
      districtActive: initialState.districtActive,
      districtFailed: initialState.districtFailed,
      districtCoveredCount: initialState.districtCoveredCount,
      firstIdle: initialState.firstIdle,
    };
    addGlobalAssertion(
      'consoleErrorsOnLoad',
      initialState.errors.length === 0,
      initialState.errors.length === 0
        ? '0 errores de consola durante la carga inicial'
        : initialState.errors.map((e) => `${e.kind}: ${e.message}`).join(' | '),
    );
    seenErrorCount = initialState.errors.length;

    const loadMetrics = await evalPage(loadMetricsFn, undefined, { cwd: outDir, timeout: 30000 });
    if (loadMetrics.timeToFirstIdleMs == null && initialState.firstIdle != null) {
      loadMetrics.timeToFirstIdleMs = Math.round(initialState.firstIdle * 10) / 10;
    }
    report.load = loadMetrics;
    addGlobalAssertion(
      'timeToFirstIdleMeasured',
      loadMetrics.timeToFirstIdleMs != null && Number.isFinite(loadMetrics.timeToFirstIdleMs),
      loadMetrics.timeToFirstIdleMs != null
        ? `${loadMetrics.timeToFirstIdleMs} ms hasta primer idle`
        : 'no se pudo medir time to first idle',
    );

    for (let index = 0; index < viewsConfig.length; index += 1) {
      const spec = viewsConfig[index];
      if (!spec || !spec.id) throw new Error(`Vista ${index + 1} sin id`);
      const title = spec.title || spec.id;
      const viewport = spec.viewport || DESKTOP_VIEWPORT;
      const view = {
        index: index + 1,
        id: spec.id,
        title,
        description: spec.description || '',
        requestedCamera: {
          center: spec.center,
          zoom: spec.zoom,
          pitch: spec.pitch,
          bearing: spec.bearing,
          projection: spec.projection || '3d',
          mode: spec.mode || 'fachadas',
          viewport,
        },
        screenshot: null,
        png: null,
        state: null,
        expectedDistrictActive: false,
        distanceFromPlazaM: null,
        assertions: {},
        ok: true,
        error: null,
      };
      report.views.push(view);
      console.log(`[qa-visual] Vista ${index + 1}/${viewsConfig.length}: ${spec.id}`);
      try {
        resizeViewport(viewport.width, viewport.height);
        const state = await evalPage(
          applyViewFn,
          {
            id: spec.id,
            center: spec.center,
            zoom: spec.zoom,
            pitch: spec.pitch,
            bearing: spec.bearing,
            projection: spec.projection || '3d',
            mode: spec.mode || 'fachadas',
            timeoutMs: Math.min(25000, Math.max(10000, args.timeout)),
          },
          { cwd: outDir, timeout: Math.min(25000, Math.max(10000, args.timeout)) + 15000 },
        );
        view.state = state;
        const distanceM = haversineMeters(state.center, PLAZA);
        view.distanceFromPlazaM = Math.round(distanceM * 10) / 10;
        view.expectedDistrictActive = Boolean(
          state.is3d && state.zoom >= DISTRICT_ZOOM && distanceM <= DISTRICT_RADIUS_M,
        );
        if (view.expectedDistrictActive) {
          addViewAssertion(
            view,
            'districtLayerActive',
            state.districtActive === true,
            `is3d=${state.is3d}, zoom=${state.zoom.toFixed(2)}, distancia=${(Math.round(distanceM * 10) / 10)} m, active=${state.districtActive}, ready=${state.districtReady}, covered=${state.districtCoveredCount}`,
          );
        } else {
          const why = !state.is3d
            ? 'no es 3D'
            : state.zoom < DISTRICT_ZOOM
              ? `zoom ${state.zoom.toFixed(2)} < ${DISTRICT_ZOOM}`
              : `distancia ${(Math.round(distanceM * 10) / 10)} m > ${DISTRICT_RADIUS_M} m`;
          addViewAssertion(
            view,
            'districtLayerActive',
            true,
            `No aplica (${why}); active=${state.districtActive}`,
            false,
          );
        }

        const pngName = `${String(index + 1).padStart(2, '0')}-${String(spec.id).replace(/[^a-zA-Z0-9._-]/g, '_')}.png`;
        const pngPath = path.join(outDir, pngName);
        const shot = runRaw(
          [...SESSION_ARGS, 'screenshot', '--filename', pngPath, '--type', 'png'],
          { cwd: outDir, timeout: 45000 },
        );
        if (shot.status !== 0) throw new Error(rawErrorMessage(['screenshot'], shot));
        if (!fs.existsSync(pngPath)) throw new Error(`La captura no se escribio: ${pngPath}`);
        view.screenshot = pngName;

        const errorsNow = await evalPage(getQaErrorsFn, undefined, { cwd: outDir, timeout: 20000 });
        const allErrors = Array.isArray(errorsNow.errors) ? errorsNow.errors : [];
        const newErrors = allErrors.slice(seenErrorCount);
        seenErrorCount = allErrors.length;
        addViewAssertion(
          view,
          'noConsoleErrors',
          newErrors.length === 0,
          newErrors.length === 0
            ? '0 errores de consola nuevos'
            : newErrors.map((e) => `${e.kind}: ${e.message}`).join(' | '),
        );

        try {
          const png = analyzePng(pngPath);
          view.png = png;
          addViewAssertion(
            view,
            'screenshotNotBlank',
            !png.blank,
            `PNG ${png.width}x${png.height}, ${png.bytes} bytes, ${png.uniqueColors} colores, stdLuma=${png.stdLuma}` +
              (png.blank ? ` (${png.blankReason})` : ''),
          );
        } catch (pngErr) {
          addViewAssertion(view, 'screenshotNotBlank', false, `PNG invalido: ${pngErr.message}`);
        }
      } catch (viewErr) {
        view.ok = false;
        view.error = viewErr instanceof Error ? viewErr.message : String(viewErr);
        report.failures.push(`${spec.id}: ${view.error}`);
      }
    }

    // Restore desktop + 3D Fachadas before benchmark.
    resizeViewport(DESKTOP_VIEWPORT.width, DESKTOP_VIEWPORT.height);
    try {
      await evalPage(
        applyViewFn,
        {
          id: 'benchmark-prep',
          center: PLAZA,
          zoom: 17.5,
          pitch: 55,
          bearing: -14,
          projection: '3d',
          mode: 'fachadas',
          timeoutMs: Math.min(25000, Math.max(10000, args.timeout)),
        },
        { cwd: outDir, timeout: 45000 },
      );
    } catch (prepErr) {
      report.errors.push(`Benchmark prep fallo: ${prepErr.message}`);
    }

    console.log('[qa-visual] Benchmark de barrido de camara...');
    const benchmark = await evalPage(benchmarkSweepFn, 4000, { cwd: outDir, timeout: 60000 });
    report.benchmark = benchmark;
    report.webgl = benchmark.webgl;
    if (benchmark.webgl.isSwiftShader) {
      console.log('');
      console.log('WARNING: WebGL renderer is SwiftShader (software rasterizer).');
      console.log('FPS is NOT representative of a real GPU; no FPS threshold is being asserted.');
      console.log('No se falla por FPS.');
      console.log('');
    } else {
      console.log(`[qa-visual] WebGL renderer: ${benchmark.webgl.renderer}`);
    }
    console.log(
      `[qa-visual] p50=${benchmark.p50FrameMs} ms, p95=${benchmark.p95FrameMs} ms, ` +
        `longTasks>50ms=${benchmark.jsLongTasksOver50ms}, ` +
        `drawCalls/frame=${benchmark.drawCallsPerFrame}, triangles/frame=${benchmark.trianglesPerFrame}`,
    );
    if (loadMetrics) {
      console.log(
        `[qa-visual] Carga: ${loadMetrics.requests} peticiones, ${loadMetrics.transferredKB} KB, ` +
          `primer idle ${loadMetrics.timeToFirstIdleMs} ms`,
      );
    }

    report.ok = report.failures.length === 0 && report.errors.length === 0;
    if (!report.ok) exitCode = 1;
  } catch (fatalErr) {
    const message = fatalErr instanceof Error ? fatalErr.stack || fatalErr.message : String(fatalErr);
    report.errors.push(message);
    report.ok = false;
    exitCode = 1;
    console.error(`[qa-visual] ERROR FATAL: ${fatalErr instanceof Error ? fatalErr.message : fatalErr}`);
  } finally {
    if (sessionOpened) {
      try {
        const closeRes = runRaw([...SESSION_ARGS, 'close'], { cwd: outDir, timeout: 20000 });
        if (closeRes.status !== 0) {
          console.warn(`[qa-visual] Aviso al cerrar sesion: ${rawErrorMessage(['close'], closeRes)}`);
        } else {
          console.log(`[qa-visual] Sesion ${SESSION} cerrada.`);
        }
      } catch (closeErr) {
        console.warn(`[qa-visual] Aviso al cerrar sesion: ${closeErr.message}`);
      }
    }
    if (!report.ok) exitCode = 1;
    try {
      fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      fs.writeFileSync(path.join(outDir, 'index.html'), buildContactSheet(report), 'utf8');
    } catch (writeErr) {
      console.error(`[qa-visual] No se pudo escribir reporte: ${writeErr.message}`);
      exitCode = 1;
    }
    console.log(
      `[qa-visual] Resultado: ${report.ok ? 'PASS' : 'FAIL'} (${report.views.length} vistas, ` +
        `${report.failures.length} fallos, ${report.errors.length} errores). Salida: ${outDir}`,
    );
    for (const failure of report.failures) console.log(`  - ${failure}`);
    for (const error of report.errors) console.log(`  ! ${error}`);
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(`[qa-visual] ERROR NO CAPTURADO: ${err?.stack || err}`);
  process.exit(1);
});
