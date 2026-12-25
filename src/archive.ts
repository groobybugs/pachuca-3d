import { FetchSource, PMTiles, type RangeResponse } from 'pmtiles';

/**
 * Chrome atiende en fila las lecturas por rango de una misma URL: 16 pedazos tardaban 700 ms en vez de 160.
 * Con una dirección por pedazo salen en paralelo, y el mapa y el trabajador comparten la copia guardada.
 */
class RangeSource extends FetchSource {
  constructor(private readonly base: string) {
    super(base);
  }

  getKey(): string {
    return this.base;
  }

  getBytes(offset: number, length: number, signal?: AbortSignal, etag?: string): Promise<RangeResponse> {
    // FetchSource lee this.url antes de su primera espera, así que cada llamada usa la suya.
    this.url = `${this.base}?r=${offset}-${length}`;
    return super.getBytes(offset, length, signal, etag);
  }
}

export function openArchive(url: string): PMTiles {
  return new PMTiles(new RangeSource(url));
}
