// @ts-ignore El proyecto no instala los tipos de Node.
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import * as lite from '../src/threeLite';

describe('threeLite', () => {
  it('exporta todas las piezas de Three.js que usa src/', () => {
    const dir = new URL('../src/', import.meta.url);
    const used = new Set<string>();
    for (const file of fs.readdirSync(dir).filter((f: string) => f.endsWith('.ts') && f !== 'threeLite.ts')) {
      const text = fs.readFileSync(new URL(file, dir), 'utf8');
      const code = text.replace(/import\('three'\)\.\w+/g, ''); // Tipos: no llegan al navegador.
      for (const m of code.matchAll(/\.([A-Z]\w+)/g)) if (m[1] in THREE) used.add(m[1]);
      for (const m of code.matchAll(/import \{([^}]*)\} from 'three'/g)) {
        for (const name of m[1].split(',').map((n: string) => n.trim())) if (name in THREE) used.add(name);
      }
    }
    expect(used.size).toBeGreaterThan(20);
    expect([...used].filter((name) => !(name in lite))).toEqual([]);
  });
});
