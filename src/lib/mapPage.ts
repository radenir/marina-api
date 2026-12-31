import { readFileSync } from 'fs';
import { join } from 'path';
import {
  PDFDocument, PDFOperator, PDFOperatorNames, StandardFonts, rgb,
  pushGraphicsState, popGraphicsState, setDashPattern, moveTo, lineTo, closePath, rectangle, clip, endPath, stroke,
  setFillingColor, setStrokingColor, setLineWidth,
  type Color, type PDFFont, type PDFPage,
} from 'pdf-lib';
import type { MedicalSummary } from './rmdMapper.js';
import { distanceKm, resolvePort, type Port } from './portIndex.js';
import { winAnsi } from './photoPages.js';

/**
 * The ship position page: a map of the waters around the ship and a world
 * overview, appended after the filled form of any template (like photoPages.ts,
 * it works on the finished PDF).
 *
 * Drawn from public/data/coastline.json (Natural Earth, built by
 * scripts/build-coastline.mjs), never from a map tile service: that would send
 * the position of a ship with a patient on board to a third party.
 */

export interface Position {
  lat: number;
  lon: number;
}

// ---------------------------------------------------------------------------
// Reading the position
// ---------------------------------------------------------------------------

/** Degrees, optional minutes, optional seconds → decimal; null when impossible. */
function toDecimal(parts: string, negative: boolean, max: number): number | null {
  const n = (parts.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  if (n.length < 1 || n.length > 3 || n.slice(1).some((v) => v >= 60)) return null;
  const value = n[0] + (n[1] ?? 0) / 60 + (n[2] ?? 0) / 3600;
  return value <= max ? (negative ? -value : value) : null;
}

/**
 * Parse a position: the app's "55.67610, 12.56830", or degrees with hemispheres
 * as spoken or written on the bridge ("55°40.6′N 12°34.1′E", "43 12 north,
 * 005 22 east", "N 51.92, E 4.47"). Null for anything else: a wrong dot on the
 * map is worse than no map.
 */
export function parsePosition(raw: unknown): Position | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  let lat: number | null = null;
  let lon: number | null = null;

  const plain = text.match(/^([+-]?\d{1,2}(?:\.\d+)?)°?\s*[,;\s]\s*([+-]?\d{1,3}(?:\.\d+)?)°?$/);
  if (plain) {
    lat = Number(plain[1]);
    lon = Number(plain[2]);
  } else {
    const t = text
      .toUpperCase()
      .replace(/\b(LATITUDE|LONGITUDE|LAT|LONG|LON)\b[.:]?/g, ' ')
      .replace(/DEGREES?|MINUTES?|SECONDS?|\bDEG\b|\bMIN\b|\bSEC\b|[°º'’′"”″]/g, ' ')
      .replace(/NORTH/g, 'N').replace(/SOUTH/g, 'S').replace(/EAST/g, 'E').replace(/WEST/g, 'W')
      // "55-40.6N" is a common way to write degrees and minutes.
      .replace(/(\d)-(?=\d)/g, '$1 ')
      .replace(/[,;/]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const num = '(\\d+(?:\\.\\d+)?(?: \\d+(?:\\.\\d+)?){0,2})';
    const after = t.match(new RegExp(`^${num} ?([NS]) ?${num} ?([EW])$`));
    const before = t.match(new RegExp(`^([NS]) ?${num} ?([EW]) ?${num}$`));
    if (after) {
      lat = toDecimal(after[1], after[2] === 'S', 90);
      lon = toDecimal(after[3], after[4] === 'W', 180);
    } else if (before) {
      lat = toDecimal(before[2], before[1] === 'S', 90);
      lon = toDecimal(before[4], before[3] === 'W', 180);
    }
  }

  if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  // Exactly 0, 0 is what a GPS without a fix reports, not where a ship is.
  if (lat === 0 && lon === 0) return null;
  return { lat, lon };
}

function shipPosition(summary: MedicalSummary): Position | null {
  // The seafarer form lets explicit keys win over the combined string; so here.
  const p = summary.latitude && summary.longitude
    ? parsePosition(`${summary.latitude}, ${summary.longitude}`)
    : parsePosition(summary.location);
  // The projection has no poles; past its edge the dot would be in the wrong place.
  return p && Math.abs(p.lat) < MAX_LAT ? p : null;
}

function degreesMinutes(p: Position): string {
  const part = (v: number, width: number, pos: string, neg: string) => {
    // Round first, so 59.96 minutes becomes the next degree and not 60.0'.
    const tenths = Math.round(Math.abs(v) * 600);
    return `${String(Math.floor(tenths / 600)).padStart(width, '0')}°${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}' ${v < 0 ? neg : pos}`;
  };
  return `${part(p.lat, 2, 'N', 'S')}, ${part(p.lon, 3, 'E', 'W')}`;
}

// ---------------------------------------------------------------------------
// Map data
// ---------------------------------------------------------------------------

interface Shape {
  /** Flat [lon, lat, lon, lat, ...] rings; for a border, one open line. */
  rings: number[][];
  west: number; south: number; east: number; north: number;
}
type Label = [name: string, lon: number, lat: number];
interface MapData { land: Shape[]; borders: Shape[]; countries: Label[]; cities: Label[] }

let DATA: MapData | null = null;

function shape(encoded: number[][], scale: number): Shape {
  const s: Shape = { rings: [], west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
  for (const ring of encoded) {
    const out: number[] = [];
    let x = 0;
    let y = 0;
    for (let i = 0; i < ring.length; i += 2) {
      x += ring[i];
      y += ring[i + 1];
      const lon = x / scale;
      const lat = y / scale;
      out.push(lon, lat);
      s.west = Math.min(s.west, lon);
      s.east = Math.max(s.east, lon);
      s.south = Math.min(s.south, lat);
      s.north = Math.max(s.north, lat);
    }
    s.rings.push(out);
  }
  return s;
}

function load(): MapData {
  if (DATA) return DATA;
  const raw = JSON.parse(readFileSync(join(process.cwd(), 'public/data/coastline.json'), 'utf8')) as {
    scale: number; land: number[][][]; borders: number[][]; countries: Label[]; cities: Label[];
  };
  DATA = {
    land: raw.land.map((rings) => shape(rings, raw.scale)),
    borders: raw.borders.map((line) => shape([line], raw.scale)),
    countries: raw.countries,
    cities: raw.cities,
  };
  return DATA;
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

/** Mercator, like a nautical chart. Both axes in degrees of longitude. */
const MAX_LAT = 84;
const mercY = (lat: number) => {
  const c = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  return (Math.log(Math.tan(Math.PI / 4 + (c * Math.PI) / 360)) * 180) / Math.PI;
};
const mercLat = (y: number) => (Math.atan(Math.exp((y * Math.PI) / 180)) * 360) / Math.PI - 90;

/** `lon` moved by whole turns to within half a turn of `near`. */
const unwrap = (lon: number, near: number) => lon - 360 * Math.round((lon - near) / 360);

interface Box { x: number; y: number; w: number; h: number }

/** A piece of the world in a box on the page. Longitudes may run past ±180. */
class View {
  readonly west: number;
  readonly bottom: number;
  constructor(readonly box: Box, readonly centreLon: number, centreY: number, readonly ptPerDeg: number) {
    this.west = centreLon - box.w / ptPerDeg / 2;
    this.bottom = centreY - box.h / ptPerDeg / 2;
  }
  get east() { return this.west + this.box.w / this.ptPerDeg; }
  get top() { return this.bottom + this.box.h / this.ptPerDeg; }
  x(lon: number) { return this.box.x + (lon - this.west) * this.ptPerDeg; }
  y(lat: number) { return this.box.y + (mercY(lat) - this.bottom) * this.ptPerDeg; }
  /** Whether a marker there fits in the box. */
  shows(p: Position): boolean {
    const [x, y] = this.at(p);
    const b = this.box;
    return x > b.x + 4 && x < b.x + b.w - 4 && y > b.y + 4 && y < b.y + b.h - 4;
  }
  at(p: Position): [number, number] { return [this.x(unwrap(p.lon, this.centreLon)), this.y(p.lat)]; }
}

/** Smallest span shown, so a ship at the quay still has recognisable coast around it. */
const MIN_SPAN_KM = 250;
const KM_PER_DEG = 111.2;

/** Whether any coast crosses or touches the view. */
function hasLand(view: View): boolean {
  const [south, north] = [mercLat(view.bottom), mercLat(view.top)];
  return load().land.some((s) => s.north > south && s.south < north && [-360, 0, 360].some((turn) =>
    s.rings[0].some((lon, i, ring) => i % 2 === 0 &&
      lon + turn > view.west && lon + turn < view.east && ring[i + 1] > south && ring[i + 1] < north)));
}

/** Hours of sailing drawn as rings around the ship; the longer ones are only listed. */
const REGION_HOURS = [6, 12, 24];
const LISTED_HOURS = [48];
interface Reach { hours: number; nm: number; ring: Position[] }

/** Points at `nm` from the ship in every direction; on a Mercator map this is not quite a circle. */
function reach(ship: Position, speed: number, hours: number): Reach {
  const nm = speed * hours;
  const d = (nm * 1.852) / 6371;
  const rad = Math.PI / 180;
  const [la, lo] = [ship.lat * rad, ship.lon * rad];
  const ring = Array.from({ length: 180 }, (_, i) => {
    const b = i * 2 * rad;
    const lat = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
    const lon = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(lat));
    return { lat: lat / rad, lon: lon / rad };
  });
  return { hours, nm, ring };
}

/** A ring around a pole cannot be drawn on this projection. */
const drawable = (r: Reach, ship: Position) => Math.abs(ship.lat) + (r.nm / 60) < MAX_LAT;

function onLand(p: Position): boolean {
  let inside = false;
  for (const s of load().land) {
    if (p.lat < s.south || p.lat > s.north) continue;
    const lon = unwrap(p.lon, (s.west + s.east) / 2);
    if (lon < s.west || lon > s.east) continue;
    for (const g of s.rings) {
      for (let i = 0, j = g.length - 2; i < g.length; j = i, i += 2) {
        if (g[i + 1] > p.lat !== g[j + 1] > p.lat &&
          lon < ((g[j] - g[i]) * (p.lat - g[i + 1])) / (g[j + 1] - g[i + 1]) + g[i]) inside = !inside;
      }
    }
  }
  return inside;
}

/** Fit the ship and the given ports, with room around them for labels. */
function regionView(box: Box, ship: Position, others: Position[], ring: Position[] = []): View {
  const lons = [ship.lon, ...others.map((p) => unwrap(p.lon, ship.lon))];
  const ys = [ship, ...others].map((p) => mercY(p.lat));
  const [w, e] = [Math.min(...lons), Math.max(...lons)];
  const [s, n] = [Math.min(...ys), Math.max(...ys)];
  // One Mercator unit is cos(lat) degrees of arc on the ground.
  const cos = Math.cos((Math.min(Math.abs(ship.lat), MAX_LAT) * Math.PI) / 180);
  const minSpan = MIN_SPAN_KM / (KM_PER_DEG * cos);
  const spanX = Math.max((e - w) * 1.5, minSpan * (box.w / box.h));
  const spanY = Math.max((n - s) * 1.5, minSpan);
  // The whole of the widest ring as well, with a little air.
  const ringX = ring.map((p) => unwrap(p.lon, ship.lon));
  const ringY = ring.map((p) => mercY(p.lat));
  const x0 = Math.min((w + e - spanX) / 2, ...ringX.map((v) => v + (v - ship.lon) * 0.05));
  const x1 = Math.max((w + e + spanX) / 2, ...ringX.map((v) => v + (v - ship.lon) * 0.05));
  const y0 = Math.min((s + n - spanY) / 2, ...ringY.map((v) => v + (v - mercY(ship.lat)) * 0.05));
  const y1 = Math.max((s + n + spanY) / 2, ...ringY.map((v) => v + (v - mercY(ship.lat)) * 0.05));
  let view = new View(box, (x0 + x1) / 2, (y0 + y1) / 2, Math.min(box.w / (x1 - x0), box.h / (y1 - y0)));
  // Empty sea tells the reader nothing: step back until there is a coast.
  while (!hasLand(view) && view.east - view.west < 90) {
    view = new View(box, view.centreLon, (y0 + y1) / 2, view.ptPerDeg / 1.5);
  }
  return view;
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

const NAVY = rgb(0.039, 0.294, 0.471);
const RED = rgb(0.78, 0.12, 0.12);
const GREY = rgb(0.25, 0.25, 0.25);
const SEA = rgb(0.87, 0.93, 0.97);
const LAND = rgb(0.95, 0.94, 0.89);
const COAST = rgb(0.55, 0.62, 0.66);
const BORDER = rgb(0.72, 0.7, 0.66);
const LABEL = rgb(0.42, 0.44, 0.46);
const WHITE = rgb(1, 1, 1);

/** Clip a projected polygon ring to the box, one side at a time (Sutherland-Hodgman). */
function clipRing(points: number[], b: Box): number[] {
  const sides: Array<[axis: 0 | 1, limit: number, sign: 1 | -1]> = [
    [0, b.x, 1], [0, b.x + b.w, -1], [1, b.y, 1], [1, b.y + b.h, -1],
  ];
  let ring = points;
  for (const [axis, limit, sign] of sides) {
    const out: number[] = [];
    for (let i = 0; i < ring.length; i += 2) {
      const j = (i + ring.length - 2) % ring.length;
      const a = (ring[j + axis] - limit) * sign;
      const c = (ring[i + axis] - limit) * sign;
      if (a >= 0 !== c >= 0) {
        const t = a / (a - c);
        out.push(ring[j] + t * (ring[i] - ring[j]), ring[j + 1] + t * (ring[i + 1] - ring[j + 1]));
      }
      if (c >= 0) out.push(ring[i], ring[i + 1]);
    }
    ring = out;
    if (ring.length < 6) return [];
  }
  return ring;
}

/** Drop points that would land within `min` points of the last one kept. */
function thin(points: number[], min: number): number[] {
  const out = points.slice(0, 2);
  for (let i = 2; i < points.length; i += 2) {
    const last = out.length - 2;
    if (Math.abs(points[i] - out[last]) + Math.abs(points[i + 1] - out[last + 1]) >= min) out.push(points[i], points[i + 1]);
  }
  return out;
}

/** Path operators for one ring, rounded so the page stays small. */
function path(points: number[]): PDFOperator[] {
  const r = (n: number) => Math.round(n * 100) / 100;
  const ops = [moveTo(r(points[0]), r(points[1]))];
  for (let i = 2; i < points.length; i += 2) ops.push(lineTo(r(points[i]), r(points[i + 1])));
  return ops;
}

function drawBase(page: PDFPage, view: View, reaches: Reach[] = []): void {
  const { box } = view;
  const { land, borders } = load();
  const [south, north] = [mercLat(view.bottom), mercLat(view.top)];

  page.pushOperators(
    pushGraphicsState(), rectangle(box.x, box.y, box.w, box.h), clip(), endPath(),
    setFillingColor(SEA), rectangle(box.x, box.y, box.w, box.h), PDFOperator.of(PDFOperatorNames.FillNonZero),
    // Under the land, so only the sea is tinted.
    ...[...reaches].sort((a, b) => b.nm - a.nm).flatMap((r) => {
      const pts = r.ring.flatMap((q) => [view.x(unwrap(q.lon, view.centreLon)), view.y(q.lat)]);
      // The sooner, the darker.
      const t = r.hours <= 6 ? 1 : r.hours <= 12 ? 0.67 : 0.4;
      return [
        setFillingColor(rgb(0.87 - 0.23 * t, 0.93 - 0.12 * t, 0.97 - 0.04 * t)), setStrokingColor(NAVY), setLineWidth(0.7),
        setDashPattern([3, 2], 0), ...path(pts), closePath(), PDFOperator.of(PDFOperatorNames.FillNonZeroAndStroke),
      ];
    }),
    setDashPattern([], 0),
    setFillingColor(LAND), setStrokingColor(COAST), setLineWidth(0.4),
  );

  // Every shape is tried one turn either way, so a map across the date line is whole.
  const visible = (shapes: Shape[], use: (projected: number[][]) => void) => {
    for (const turn of [-360, 0, 360]) {
      for (const s of shapes) {
        if (s.east + turn < view.west || s.west + turn > view.east || s.north < south || s.south > north) continue;
        // Specks: smaller than a third of a point either way.
        if ((s.east - s.west) * view.ptPerDeg < 0.3 && (s.north - s.south) * view.ptPerDeg < 0.3) continue;
        use(s.rings.map((ring) => {
          const out: number[] = [];
          for (let i = 0; i < ring.length; i += 2) out.push(view.x(ring[i] + turn), view.y(ring[i + 1]));
          return thin(out, 0.35);
        }));
      }
    }
  };

  // Clipped a little outside the box, so the cut edge is not stroked as coast.
  const outer: Box = { x: box.x - 3, y: box.y - 3, w: box.w + 6, h: box.h + 6 };
  visible(land, (rings) => {
    const ops = rings.map((r) => clipRing(r, outer)).filter((r) => r.length >= 6).flatMap((r) => [...path(r), closePath()]);
    // Even-odd, so the holes in a polygon (inland seas) stay sea.
    if (ops.length) page.pushOperators(...ops, PDFOperator.of(PDFOperatorNames.FillEvenOddAndStroke));
  });
  page.pushOperators(setStrokingColor(BORDER), setLineWidth(0.5));
  visible(borders, ([line]) => {
    if (line.length >= 4) page.pushOperators(...path(line), stroke());
  });
  page.pushOperators(popGraphicsState());
}

const frame = (page: PDFPage, b: Box) =>
  page.drawRectangle({ x: b.x, y: b.y, width: b.w, height: b.h, borderColor: NAVY, borderWidth: 0.8 });

/** Places text where nothing else is; what does not fit is left out. */
class Labels {
  private readonly taken: Box[] = [];
  constructor(private readonly page: PDFPage, private readonly box: Box) {}

  reserve(b: Box): void { this.taken.push(b); }

  private free(b: Box): boolean {
    const o = this.box;
    if (b.x < o.x + 2 || b.y < o.y + 2 || b.x + b.w > o.x + o.w - 2 || b.y + b.h > o.y + o.h - 2) return false;
    return !this.taken.some((t) => b.x < t.x + t.w && t.x < b.x + b.w && b.y < t.y + t.h && t.y < b.y + b.h);
  }

  /** Beside a marker: right, left, above, below, whichever is free first. */
  beside(x: number, y: number, gap: number, text: string, font: PDFFont, size: number, color: Color, plate = false): boolean {
    const w = font.widthOfTextAtSize(text, size) + 4;
    const h = size + 3;
    const spots: Box[] = [
      { x: x + gap, y: y - h / 2, w, h }, { x: x - gap - w, y: y - h / 2, w, h },
      { x: x - w / 2, y: y + gap, w, h }, { x: x - w / 2, y: y - gap - h, w, h },
    ];
    const spot = spots.find((s) => this.free(s));
    if (!spot) return false;
    this.draw(spot, text, font, size, color, plate);
    return true;
  }

  centred(x: number, y: number, text: string, font: PDFFont, size: number, color: Color): void {
    const w = font.widthOfTextAtSize(text, size) + 4;
    const spot = { x: x - w / 2, y: y - size / 2, w, h: size + 3 };
    if (this.free(spot)) this.draw(spot, text, font, size, color, false);
  }

  /** On a ring, at the first bearing that is free and at sea. */
  onRing(view: View, r: Reach, text: string, font: PDFFont, size: number): void {
    const w = font.widthOfTextAtSize(text, size) + 4;
    const h = size + 3;
    for (let k = 0; k < 90; k++) {
      // From north-west, alternating outwards.
      const i = (157 + (k % 2 ? -1 : 1) * Math.ceil(k / 2) + 180) % 180;
      const [x, y] = view.at(r.ring[i]);
      const spot = { x: x - w / 2, y: y - h / 2, w, h };
      if (!this.free(spot) || onLand(r.ring[i])) continue;
      this.draw(spot, text, font, size, NAVY, true);
      return;
    }
  }

  private draw(b: Box, text: string, font: PDFFont, size: number, color: Color, plate: boolean): void {
    this.reserve(b);
    if (plate) this.page.drawRectangle({ x: b.x, y: b.y, width: b.w, height: b.h, color: WHITE, opacity: 0.85 });
    this.page.drawText(text, { x: b.x + 2, y: b.y + 3, size, font, color });
  }
}

/** A round scale bar, true at the ship's latitude. */
function drawScaleBar(page: PDFPage, view: View, lat: number, font: PDFFont, labels: Labels): void {
  const cos = Math.cos((Math.min(Math.abs(lat), MAX_LAT) * Math.PI) / 180);
  const ptPerNm = view.ptPerDeg / (KM_PER_DEG * cos) * 1.852;
  const nm = [1000, 500, 200, 100, 50, 20, 10, 5].find((n) => n * ptPerNm <= 130) ?? 5;
  const w = nm * ptPerNm;
  const text = `${nm} nm (${Math.round(nm * 1.852)} km)`;
  const plate: Box = {
    x: view.box.x + 6, y: view.box.y + 6, w: Math.max(w, font.widthOfTextAtSize(text, 7)) + 12, h: 22,
  };
  labels.reserve(plate);
  page.drawRectangle({ x: plate.x, y: plate.y, width: plate.w, height: plate.h, color: WHITE, opacity: 0.85 });
  const [x, y] = [plate.x + 6, plate.y + 5];
  page.drawLine({ start: { x, y }, end: { x: x + w, y }, thickness: 1.2, color: NAVY });
  for (const tick of [x, x + w]) page.drawLine({ start: { x: tick, y: y - 2 }, end: { x: tick, y: y + 3 }, thickness: 1.2, color: NAVY });
  page.drawText(text, { x, y: y + 6, size: 7, font, color: GREY });
}

interface Marker { position: Position; label: string; ship: boolean }

function drawMarkers(page: PDFPage, view: View, markers: Marker[], bold: PDFFont, size: number, labels: Labels): void {
  const placed = markers.filter((m) => view.shows(m.position)).map((m) => ({ ...m, at: view.at(m.position) }));
  // All markers are reserved before any label, so no label covers a marker.
  for (const { at: [x, y] } of placed) labels.reserve({ x: x - 5, y: y - 5, w: 10, h: 10 });
  // Ship last, on top: at the quay it shares the spot with its port.
  for (const { at: [x, y], ship } of [...placed].reverse()) {
    if (ship) {
      page.drawCircle({ x, y, size: 5, color: RED, borderColor: WHITE, borderWidth: 1.2 });
    } else {
      page.drawRectangle({ x: x - 3.5, y: y - 3.5, width: 7, height: 7, color: NAVY, borderColor: WHITE, borderWidth: 1 });
    }
  }
  for (const { at: [x, y], label, ship } of placed) labels.beside(x, y, 7, label, bold, size, ship ? RED : NAVY, true);
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 40;
/** A destination further away than this is on the overview only; the nearest port is always on both. */
const REGION_MAX_KM = 800;

/** The index's own name: its aliases are as often archaic ("Danzig") as English. */
const portName = (p: Port) => winAnsi(p.unlocode ? `${p.name} (${p.unlocode})` : p.name);

/** For telling whether a city is the port already marked: "København" is the index's "Kobenhavn". */
const sameName = (s: string) =>
  winAnsi(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/ø/g, 'o').replace(/æ/g, 'ae').trim();

const cut = (s: string, font: PDFFont, size: number, room: number) => {
  let out = s;
  while (out && font.widthOfTextAtSize(out, size) > room) out = out.slice(0, -1);
  return out === s ? s : `${out.slice(0, -3)}...`;
};

async function drawMapPage(pdf: Buffer, summary: MedicalSummary, ship: Position, speed?: number | null): Promise<Buffer> {
  const doc = await PDFDocument.load(pdf);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage(A4);
  const [pageW, pageH] = A4;
  const width = pageW - 2 * MARGIN;

  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const ports = [
    { title: 'Nearest port', typed: text(summary.nearestPort), eta: text(summary.etaNearestPort) },
    { title: 'Destination port', typed: text(summary.destination), eta: text(summary.etaDestination) },
  ].filter((p) => p.typed).map((p) => ({ ...p, port: resolvePort(p.typed) }));

  let y = pageH - MARGIN - 13;
  page.drawText('Ship position', { x: MARGIN, y, size: 13, font: bold, color: NAVY });

  const row = (title: string, value: string) => {
    y -= 15;
    page.drawText(title, { x: MARGIN, y, size: 9, font: bold, color: GREY });
    page.drawText(cut(winAnsi(value), font, 9, width - 95), { x: MARGIN + 95, y, size: 9, font, color: GREY });
  };
  y -= 4;
  if (text(summary.shipName)) row('Ship', text(summary.shipName));
  row('Position', `${degreesMinutes(ship)}  (${ship.lat.toFixed(5)}, ${ship.lon.toFixed(5)})`);
  for (const { title, typed, eta, port } of ports) {
    row(title, [
      port ? `${portName(port)}, ${Math.round(distanceKm(ship, port) / 1.852)} nm in a straight line` : `${typed} (not shown on the map)`,
      eta && `ETA ${eta}`,
    ].filter(Boolean).join(', '));
  }

  const reaches = (hours: number[]) => (speed ? hours.map((h) => reach(ship, speed, h)).filter((r) => drawable(r, ship)) : []);
  if (speed) {
    row('Sailing range', `${[...REGION_HOURS, ...LISTED_HOURS].map((h) => `${h} h: ${h * speed} nm`).join(', ')} (cruise speed ${speed} knots)`);
  }

  // The same port as nearest and destination is one marker.
  const found = ports.flatMap((p) => (p.port ? [p.port] : []));
  const marked = found.filter((p, i) => found.findIndex((q) => q.id === p.id) === i);
  const markers: Marker[] = [
    { position: ship, label: winAnsi(text(summary.shipName)) || 'Ship', ship: true },
    ...marked.map((p) => ({ position: p, label: portName(p), ship: false })),
  ];

  const footer = MARGIN + 14;
  const worldH = 215;
  const world: Box = { x: MARGIN, y: footer + 6, w: width, h: worldH };
  const regionBottom = world.y + worldH + 14;
  const region: Box = { x: MARGIN, y: regionBottom, w: width, h: y - 12 - regionBottom };

  // Around the ship.
  const nearReach = reaches(REGION_HOURS);
  const near = regionView(region, ship, ports.flatMap(({ title, port }) =>
    port && (title === 'Nearest port' || distanceKm(ship, port) <= REGION_MAX_KM) ? [port] : []), nearReach.at(-1)?.ring);
  drawBase(page, near, nearReach);
  const nearLabels = new Labels(page, region);
  drawScaleBar(page, near, ship.lat, font, nearLabels);
  drawMarkers(page, near, markers, bold, 9, nearLabels);
  for (const r of nearReach) nearLabels.onRing(near, r, `${r.hours} h`, bold, 8);
  const { countries, cities } = load();
  for (const [name, lon, lat] of countries) {
    nearLabels.centred(...near.at({ lat, lon }), winAnsi(name.toUpperCase()), font, 8, LABEL);
  }
  let shown = 0;
  const portNames = new Set(marked.flatMap((p) => [p.name, ...(p.alt_name ?? '').split(';')]).map(sameName));
  for (const [name, lon, lat] of cities) {
    if (shown === 14) break;
    if (portNames.has(sameName(name)) || !near.shows({ lat, lon })) continue;
    const [cx, cy] = near.at({ lat, lon });
    if (!nearLabels.beside(cx, cy, 3, winAnsi(name), font, 7, LABEL)) continue;
    page.drawCircle({ x: cx, y: cy, size: 1.3, color: LABEL });
    shown++;
  }
  frame(page, region);

  // The world, centred on the ship so a Pacific crossing is not cut in two, and
  // moved north or south only when the ship would otherwise be off its edge.
  const scale = world.w / 360;
  const margin = world.h / scale / 2 - 10;
  const shipY = mercY(ship.lat);
  const overview = new View(world, ship.lon, Math.max(shipY - margin, Math.min(shipY + margin, mercY(12))), scale);
  drawBase(page, overview);
  drawMarkers(page, overview, markers, bold, 7, new Labels(page, world));
  frame(page, world);

  page.drawText(`For orientation only, not for navigation. Position as entered in the report.${speed ? ' Range in a straight line: land, route and weather not considered.' : ''} Map data: Natural Earth.`, {
    x: MARGIN, y: MARGIN, size: 7, font, color: LABEL,
  });

  return Buffer.from(await doc.save());
}

/**
 * Append the map when the report has a position that can be read; otherwise the
 * PDF is returned untouched. A failure here is logged and the report goes out
 * without the map: the coordinates are on the form either way, and a sick
 * seafarer's report must not wait for a picture of the sea.
 *
 * `speed` is the cruise speed in the officer's profile, in knots. With it the map
 * shows how far the ship can sail in 6, 12 and 24 hours, in a straight line;
 * without it there are no rings.
 */
export async function appendMapPage(pdf: Buffer, summary: MedicalSummary, speed?: number | null): Promise<Buffer> {
  try {
    const ship = shipPosition(summary);
    return ship ? await drawMapPage(pdf, summary, ship, speed) : pdf;
  } catch (err) {
    console.error('[mapPage] report sent without its map:', (err as Error).message);
    return pdf;
  }
}
