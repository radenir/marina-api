/**
 * Build public/data/coastline.json, the map data behind the ship position page
 * of the report PDF (src/lib/mapPage.ts).
 *
 * Source: Natural Earth 1:10m, public domain (naturalearthdata.com). Bundled so
 * a ship's position never leaves the server for a map tile service.
 *
 * Run: node scripts/build-coastline.mjs
 *
 * Coordinates are integers in 1/SCALE degrees, each ring or line stored as
 * [x0, y0, dx1, dy1, ...] with the later points relative to the one before.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson';
const OUT = join(process.cwd(), 'public', 'data', 'coastline.json');
const SCALE = 1000;
/** Points closer than this to the simplified line are dropped, degrees (~200 m). */
const TOLERANCE = 0.002;

async function features(name) {
  const res = await fetch(`${BASE}/${name}.geojson`);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return (await res.json()).features;
}

/** Douglas-Peucker, iterative: some rings have 100,000 points. */
function simplify(points) {
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = points[a];
    const dx = points[b][0] - ax;
    const dy = points[b][1] - ay;
    const len2 = dx * dx + dy * dy;
    let worst = 0;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const px = points[i][0] - ax;
      const py = points[i][1] - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > worst) { worst = d; at = i; }
    }
    if (worst > TOLERANCE) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

function encode(points) {
  const out = [];
  let px = 0;
  let py = 0;
  for (const [lon, lat] of simplify(points)) {
    const x = Math.round(lon * SCALE);
    const y = Math.round(lat * SCALE);
    if (out.length && x === px && y === py) continue;
    out.push(x - px, y - py);
    px = x;
    py = y;
  }
  return out;
}

const parts = (g, single) => (g.type === single ? [g.coordinates] : g.coordinates);

const [land, islands, borders, countries, places] = await Promise.all([
  features('ne_10m_land'),
  features('ne_10m_minor_islands'),
  features('ne_10m_admin_0_boundary_lines_land'),
  features('ne_50m_admin_0_countries'),
  features('ne_10m_populated_places_simple'),
]);

const round = (n) => Math.round(n * SCALE) / SCALE;
const data = {
  scale: SCALE,
  // One entry per polygon: outer ring first, then holes (the Caspian Sea is one).
  land: [...land, ...islands]
    .flatMap((f) => parts(f.geometry, 'Polygon'))
    .map((rings) => rings.map(encode).filter((r) => r.length >= 6))
    .filter((rings) => rings.length),
  borders: borders.flatMap((f) => parts(f.geometry, 'LineString')).map(encode).filter((l) => l.length >= 4),
  // [name, lon, lat], most important first.
  countries: countries
    .map((f) => f.properties)
    .sort((a, b) => a.LABELRANK - b.LABELRANK || b.POP_EST - a.POP_EST)
    .map((p) => [p.NAME_EN, round(p.LABEL_X), round(p.LABEL_Y)]),
  cities: places
    .map((f) => f.properties)
    .sort((a, b) => a.scalerank - b.scalerank || b.pop_max - a.pop_max)
    .map((p) => [p.name, round(p.longitude), round(p.latitude)]),
};

writeFileSync(OUT, JSON.stringify(data));
console.log(`Wrote ${OUT}: ${data.land.length} polygons, ${data.borders.length} borders, ` +
  `${data.countries.length} countries, ${data.cities.length} cities`);
