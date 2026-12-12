// Tile meshing: decoded tile + terrain grid -> typed arrays for three.js BufferGeometry.
// Pure functions with no three.js dependency, so they run in the tile worker (and in Node tests).
import earcut from 'earcut';
import { clearRoadway } from '../shared/roadway.js';
import { AREA, SPORT, BARRIER, MATERIAL, BFLAG } from '../shared/tileformat.js';
import { sampleGrid, latticeHeight } from '../shared/terrain.js';
import { KIND, CAT, WALL, GROUND, WET } from './constants.js';
import { buildTower } from './tower.js';
import { createDraper } from './drape.js';
import { decalMesh } from './decals.js';
import { channelMesh } from './channels.js';

// ---------------------------------------------------------------- helpers
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lin = (rgb) => rgb.map(srgbToLinear);

function hash3(a, b, c) {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(c | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

class Buf {
  constructor(n = 4096) { this.a = new Float32Array(n); this.n = 0; }
  push(...v) {
    if (this.n + v.length > this.a.length) { const b = new Float32Array(Math.max(this.a.length * 2, this.n + v.length)); b.set(this.a); this.a = b; }
    for (let i = 0; i < v.length; i++) this.a[this.n++] = v[i];
  }
  get length() { return this.n; }
  done() { return this.a.slice(0, this.n); }
}

function groundNormal(grid, x, z) {
  const e = grid.step;
  const dx = (sampleGrid(grid, x + e, z) - sampleGrid(grid, x - e, z)) / (2 * e);
  const dz = (sampleGrid(grid, x, z + e) - sampleGrid(grid, x, z - e)) / (2 * e);
  const l = Math.hypot(dx, 1, dz);
  return [-dx / l, 1 / l, -dz / l];
}

// Triangulates rings of Float32Array [x, z, ...] -> list of triangles [[x, z] x 3], counter-clockwise from above.
function triangulate(rings) {
  const flat = [], holes = [];
  for (let r = 0; r < rings.length; r++) {
    if (r > 0) holes.push(flat.length / 2);
    for (const v of rings[r]) flat.push(v);
  }
  const idx = earcut(flat, holes, 2), tris = [];
  for (let i = 0; i < idx.length; i += 3) {
    const a = [flat[idx[i] * 2], flat[idx[i] * 2 + 1]], b = [flat[idx[i + 1] * 2], flat[idx[i + 1] * 2 + 1]], c = [flat[idx[i + 2] * 2], flat[idx[i + 2] * 2 + 1]];
    // counter-clockwise seen from above (x east, -z north) <=> (b - a) x (c - a) < 0 in x/z
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    tris.push(cross < 0 ? [a, b, c] : [a, c, b]);
  }
  return tris;
}

// ---------------------------------------------------------------- terrain
// cut: the channels' (src/world/channels.js): the pieces of a triangle left standing over them, null where none is
// under it. A triangle cut is replaced by its pieces, flat with it.
// inner (src/shared/cuttings.js, a graded cut): the triangles to lay inside what was cut out of one, [[x, y, z, nx, ny, nz] x 3, ...]:
// the cut's floor and banks are the ground, drawn as the ground is.
export function terrainMesh(grid, tx, tz, tileSize, cut = null, inner = null) {
  const seg = Math.ceil(tileSize / grid.step), n = seg + 1, d = tileSize / seg;
  const pos = new Float32Array(n * n * 3), nor = new Float32Array(n * n * 3), idx = new Uint16Array(seg * seg * 6);
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const x = tx * tileSize + i * d, z = tz * tileSize + j * d, k = (j * n + i) * 3;
      pos[k] = x; pos[k + 1] = sampleGrid(grid, x, z); pos[k + 2] = z;
      const [nx, ny, nz] = groundNormal(grid, x, z);
      nor[k] = nx; nor[k + 1] = ny; nor[k + 2] = nz;
    }
  let o = 0;
  for (let j = 0; j < seg; j++)
    for (let i = 0; i < seg; i++) {
      const a = j * n + i, b = a + 1, c = a + n, e = c + 1;
      idx[o++] = a; idx[o++] = c; idx[o++] = b; idx[o++] = b; idx[o++] = c; idx[o++] = e;
    }
  if (!cut) return { position: pos, normal: nor, index: idx };
  // the triangles over a channel, cut: each piece's corners take the height and normal of the triangle there
  const keep = [], extraPos = [], extraNor = [];
  let next = n * n;
  for (let t = 0; t < idx.length; t += 3) {
    const v = [idx[t], idx[t + 1], idx[t + 2]], P = v.map((q) => [pos[q * 3], pos[q * 3 + 2]]);
    const pieces = cut(P);
    if (!pieces) { keep.push(...v); continue; }
    if (inner) for (const [a, b, c] of inner(P)) {
      // (wound to face up; each corner [x, y, z, its normal])
      const up = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]) < 0;
      for (const q of up ? [a, c, b] : [a, b, c]) { extraPos.push(q[0], q[1], q[2]); extraNor.push(q[3], q[4], q[5]); keep.push(next++); }
    }
    const det = (P[1][0] - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (P[1][1] - P[0][1]);
    for (const piece of pieces) {
      const base = next;
      for (const [x, z] of piece) {
        const w1 = ((x - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (z - P[0][1])) / det;
        const w2 = ((P[1][0] - P[0][0]) * (z - P[0][1]) - (x - P[0][0]) * (P[1][1] - P[0][1])) / det, w0 = 1 - w1 - w2;
        extraPos.push(x, w0 * pos[v[0] * 3 + 1] + w1 * pos[v[1] * 3 + 1] + w2 * pos[v[2] * 3 + 1], z);
        for (let c = 0; c < 3; c++) extraNor.push(w0 * nor[v[0] * 3 + c] + w1 * nor[v[1] * 3 + c] + w2 * nor[v[2] * 3 + c]);
        next++;
      }
      // a fan over the piece, wound as the triangle was (its whole area's sign: the first corners can lie in a line)
      let area = 0;
      for (let k = 0; k < piece.length; k++) { const a = piece[k], b = piece[(k + 1) % piece.length]; area += a[0] * b[1] - b[0] * a[1]; }
      const flip = Math.sign(area) !== Math.sign(det);
      for (let k = 1; k + 1 < piece.length; k++) keep.push(base, flip ? base + k + 1 : base + k, flip ? base + k : base + k + 1);
    }
  }
  const P2 = new Float32Array(next * 3), N2 = new Float32Array(next * 3);
  P2.set(pos); P2.set(extraPos, n * n * 3); N2.set(nor); N2.set(extraNor, n * n * 3);
  return { position: P2, normal: N2, index: next > 65535 ? Uint32Array.from(keep) : Uint16Array.from(keep) };
}

// ---------------------------------------------------------------- road surfaces
// Lifted above the terrain by kind so detailed areas draw over the plain road outline; sidewalks and
// islands stand a kerb's height above the carriageway. Colours tint the ground textures.
const ROAD_STYLE = {
  [AREA.ROAD]: { lift: 0.04, color: lin([0.4, 0.4, 0.41]), layer: GROUND.ASPHALT },
  [AREA.BEACH]: { lift: 0.03, color: lin([0.84, 0.76, 0.6]), layer: GROUND.SAND }, // (dry sand reflects about half the light: at 0.93 it glared white)
  [AREA.CARRIAGEWAY]: { lift: 0.06, color: lin([0.36, 0.36, 0.38]), layer: GROUND.ASPHALT },
  [AREA.SIDEWALK]: { lift: 0.2, color: lin([0.63, 0.61, 0.58]), layer: GROUND.PAVERS, kerb: true },
  [AREA.ISLAND]: { lift: 0.22, color: lin([0.36, 0.47, 0.27]), layer: GROUND.GRASS, kerb: true },
  [AREA.OTHER]: { lift: 0.05, color: lin([0.45, 0.45, 0.45]), layer: GROUND.CONCRETE },
  [AREA.PARK]: { lift: 0.015, color: lin([0.4, 0.5, 0.28]), layer: GROUND.GRASS },
  // (a wood in a park over it, and a path or a pitch in a park a full centimetre or two over it: at the same
  // height, or half a centimetre apart, they fought for the depth beyond a few hundred metres, a speckle)
  [AREA.WOOD]: { lift: 0.025, color: lin([0.3, 0.4, 0.23]), layer: GROUND.GRASS },
  [AREA.PITCH]: { lift: 0.025, color: lin([0.63, 0.56, 0.43]), layer: GROUND.CONCRETE },
  [AREA.WATER]: { lift: 0.08, color: lin([0.12, 0.3, 0.32]), layer: GROUND.WATER },
  [AREA.MARK_WHITE]: { lift: 0.15, color: lin([0.9, 0.9, 0.87]), layer: GROUND.CONCRETE },
  [AREA.MARK_YELLOW]: { lift: 0.15, color: lin([0.88, 0.66, 0.12]), layer: GROUND.CONCRETE },
  [AREA.PATH]: { lift: 0.035, color: lin([0.7, 0.68, 0.63]), layer: GROUND.CONCRETE },
  [AREA.STEPS]: { lift: 0.05, color: lin([0.6, 0.6, 0.58]), layer: GROUND.PAVERS },
  [AREA.PARKING]: { lift: 0.03, color: lin([0.36, 0.36, 0.37]), layer: GROUND.ASPHALT },
  [AREA.TACTILE]: { lift: 0.24, color: lin([0.92, 0.74, 0.1]), layer: GROUND.PAVERS },   // on top of the sidewalk
  [AREA.POOL]: { lift: 0.06, color: lin([0.3, 0.62, 0.74]), layer: GROUND.WATER },
  [AREA.PLAZA]: { lift: 0.21, color: lin([0.66, 0.64, 0.6]), layer: GROUND.PAVERS },
};
// variants selected by the area's code
const UNPAVED_PATH = { lift: 0.035, color: lin([0.62, 0.55, 0.42]), layer: GROUND.CONCRETE };
const SEA = { lift: 0.08, color: lin([0.07, 0.33, 0.44]), layer: GROUND.WATER };                 // the Atlantic and the bay
const ADOQUINES = { lift: 0.06, color: lin([0.4, 0.45, 0.5]), layer: GROUND.COBBLE };            // Old San Juan's blue cobbles (a grey-blue: slag glazed in the furnace)
const COURTS = {
  [SPORT.TENNIS]: { lift: 0.03, color: lin([0.22, 0.42, 0.36]), layer: GROUND.CONCRETE },
  [SPORT.TURF]: { lift: 0.03, color: lin([0.3, 0.5, 0.25]), layer: GROUND.GRASS },
  [SPORT.DIRT]: { lift: 0.03, color: lin([0.6, 0.48, 0.34]), layer: GROUND.CONCRETE },
};
const styleOf = (a) => (a.kind === AREA.PITCH && COURTS[a.code]) || (a.kind === AREA.PATH && a.code === 1 && UNPAVED_PATH)
  || (a.kind === AREA.WATER && a.code === 1 && SEA) || (a.kind === AREA.CARRIAGEWAY && a.code === 1 && ADOQUINES) || ROAD_STYLE[a.kind] || ROAD_STYLE[AREA.OTHER];
// barriers: [height, width (0 = a thin panel), colour, layer]
const BARRIERS = {
  [BARRIER.FENCE]: [1.3, 0, lin([0.5, 0.52, 0.53]), GROUND.CONCRETE],
  [BARRIER.WALL]: [1.8, 0.2, lin([0.72, 0.71, 0.68]), GROUND.CONCRETE],
  [BARRIER.RETAINING]: [2.2, 0.3, lin([0.6, 0.6, 0.58]), GROUND.CONCRETE],
  [BARRIER.HEDGE]: [1.3, 0.8, lin([0.22, 0.36, 0.17]), GROUND.GRASS],
  [BARRIER.GUARD_RAIL]: [0.8, 0, lin([0.86, 0.86, 0.84]), GROUND.CONCRETE],
  [BARRIER.CITY_WALL]: [4.5, 2.2, lin([0.74, 0.66, 0.5]), GROUND.CONCRETE],   // La Muralla: sandstone, ochre-washed
};
const isPaint = (a) => a.kind === AREA.MARK_WHITE || a.kind === AREA.MARK_YELLOW;
const KERB = { color: lin([0.68, 0.68, 0.66]), layer: GROUND.CONCRETE, foot: 0.03 };
// Maximum segment length for vertical walls (ground layers use the shared terrain triangulation).
const DRAPE_EDGE = 6;

// surface(x, z, deck): the height roads lie on — the terrain, or a bridge deck (src/shared/decks.js).
// walls: bridge parapets as rows of [x1, z1, x2, z2, deck].
// cut (src/world/channels.js): the ground cover is taken out from over the channels (not the streets: where one
// crosses a channel, the channel stops at it).
const CUT = new Set([AREA.PARK, AREA.WOOD, AREA.OTHER, AREA.PITCH, AREA.BEACH, AREA.PATH, AREA.PLAZA, AREA.PARKING, AREA.STEPS]);
// ground: a draper on the terrain alone, for what never stands on a bridge — the water, the beach, the woods: a deck's
// corridor holds everything in it at the deck's level (src/shared/decks.js), and had raised the lagoon under a bridge
// at street level up to the deck, drawn over its road (0.08 m up to the carriageway's 0.06: the lane lines, kerbs and
// islands stood out of it)
const LOW = (a, style) => style.layer === GROUND.WATER || a.kind === AREA.BEACH || a.kind === AREA.WOOD;
// the paving taken out of the carriageways (clear: src/shared/carriage.js carriageLookup), its kerbs with it
const CLEAR = new Set([AREA.SIDEWALK, AREA.ISLAND, AREA.TACTILE, AREA.PLAZA]);
export function roadMesh(areas, grid, surface, walls = [], drape = createDraper(grid, surface), cut = null, ground = null, clear = null) {
  const pos = new Buf(), nor = new Buf(), col = new Buf(), lay = new Buf();
  let deck = -1; // deck of the parapet being meshed
  const emit = (p, style, on = drape) => {
    const y = (p.y ?? on.height(p[0], p[1])) + style.lift; // (y: the draper's own, in a tile with a cutting: drape.js)
    pos.push(p[0], y, p[1]); nor.push(...groundNormal(grid, p[0], p[1])); col.push(...style.color); lay.push(style.layer);
  };
  // Vertical walls are independent of the ground-layer triangulation.
  const long = (p, q) => (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 > DRAPE_EDGE * DRAPE_EDGE;
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  // Vertical kerb face; its caller splits it at the same boundaries as the sidewalk above it.
  const kerb = (x0, z0, x1, z1, lift) => {
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (len < 1e-8) return;
    const n = [-(z1 - z0) / len, 0, (x1 - x0) / len];
    const ga = drape.height(x0, z0), gb = drape.height(x1, z1);
    const quad = [[x0, ga + KERB.foot, z0], [x1, gb + KERB.foot, z1], [x1, gb + lift, z1], [x0, ga + KERB.foot, z0], [x1, gb + lift, z1], [x0, ga + lift, z0]];
    for (const p of quad) { pos.push(...p); nor.push(...n); col.push(...KERB.color); lay.push(KERB.layer); }
  };
  // Bridge parapet: a wall from below the deck to a metre above it, visible from both sides.
  const parapet = (x0, z0, x1, z1) => {
    const len = Math.hypot(x1 - x0, z1 - z0);
    if (long([x0, z0], [x1, z1])) { const [mx, mz] = mid([x0, z0], [x1, z1]); parapet(x0, z0, mx, mz); parapet(mx, mz, x1, z1); return; }
    const n = [-(z1 - z0) / len, 0, (x1 - x0) / len], ya = surface(x0, z0, deck), yb = surface(x1, z1, deck);
    const a = [x0, ya - 1.7, z0], b = [x1, yb - 1.7, z1], c = [x1, yb + 1.05, z1], d = [x0, ya + 1.05, z0];
    for (const [quad, sign] of [[[a, b, c, a, c, d], 1], [[b, a, d, b, d, c], -1]])
      for (const p of quad) { pos.push(...p); nor.push(n[0] * sign, 0, n[2] * sign); col.push(...KERB.color); lay.push(KERB.layer); }
  };
  // A barrier standing on the ground: a thin panel seen from both sides, or a box with a top for hedges and walls.
  const barrier = (x0, z0, x1, z1, type) => {
    if (long([x0, z0], [x1, z1])) { const [mx, mz] = mid([x0, z0], [x1, z1]); barrier(x0, z0, mx, mz, type); barrier(mx, mz, x1, z1, type); return; }
    const [h, w, color, layer] = BARRIERS[type] ?? BARRIERS[BARRIER.FENCE];
    const len = Math.hypot(x1 - x0, z1 - z0) || 1, nx = -(z1 - z0) / len, nz = (x1 - x0) / len;
    const face = (ox, oz, sign) => {
      const ax = x0 + nx * ox, az = z0 + nz * oz, bx = x1 + nx * ox, bz = z1 + nz * oz, ya = sampleGrid(grid, x0, z0), yb = sampleGrid(grid, x1, z1);
      const a = [ax, ya - 0.2, az], b = [bx, yb - 0.2, bz], c = [bx, yb + h, bz], d = [ax, ya + h, az];
      for (const p of sign > 0 ? [a, b, c, a, c, d] : [b, a, d, b, d, c]) { pos.push(...p); nor.push(nx * sign, 0, nz * sign); col.push(...color); lay.push(layer); }
      return [d, c];
    };
    const [d1, c1] = face(w / 2, w / 2, 1), [d2, c2] = face(-w / 2, -w / 2, -1);
    if (w) for (const p of [d2, c2, c1, d2, c1, d1]) { pos.push(...p); nor.push(0, 1, 0); col.push(...color); lay.push(layer); }
  };
  // The expressway's median barrier (src/shared/roadway.js medianBarriers): concrete, its foot wide and its top
  // narrow, standing on the road as drawn (in a cutting, on its floor).
  const JERSEY = [[0.3, -0.1], [0.3, 0.08], [0.17, 0.33], [0.1, 0.81]], JERSEY_COLOR = lin([0.66, 0.65, 0.62]);
  const jersey = (x0, z0, x1, z1) => {
    const len = Math.hypot(x1 - x0, z1 - z0) || 1, nx = -(z1 - z0) / len, nz = (x1 - x0) / len, ya = drape.height(x0, z0), yb = drape.height(x1, z1);
    const put = (p, n) => { pos.push(...p); nor.push(...n); col.push(...JERSEY_COLOR); lay.push(GROUND.CONCRETE); };
    for (const sign of [1, -1]) {
      for (let k = 0; k + 1 < JERSEY.length; k++) {
        const [w0, h0] = JERSEY[k], [w1, h1] = JERSEY[k + 1], sl = Math.hypot(w0 - w1, h1 - h0) || 1, n = [nx * sign * (h1 - h0) / sl, (w0 - w1) / sl, nz * sign * (h1 - h0) / sl];
        const a = [x0 + nx * sign * w0, ya + h0, z0 + nz * sign * w0], b = [x1 + nx * sign * w0, yb + h0, z1 + nz * sign * w0], c = [x1 + nx * sign * w1, yb + h1, z1 + nz * sign * w1], d = [x0 + nx * sign * w1, ya + h1, z0 + nz * sign * w1];
        for (const p of sign > 0 ? [a, b, c, a, c, d] : [b, a, d, b, d, c]) put(p, n);
      }
    }
    const [wt, ht] = JERSEY.at(-1), a = [x0 - nx * wt, ya + ht, z0 - nz * wt], b = [x1 - nx * wt, yb + ht, z1 - nz * wt], c = [x1 + nx * wt, yb + ht, z1 + nz * wt], d = [x0 + nx * wt, ya + ht, z0 + nz * wt];
    for (const p of [a, b, c, a, c, d]) put(p, [0, 1, 0]);
  };
  for (let i = 0; i < walls.length; i += 5) {
    deck = walls[i + 4];
    if (deck === -BARRIER.JERSEY) jersey(walls[i], walls[i + 1], walls[i + 2], walls[i + 3]);
    else if (deck < 0) barrier(walls[i], walls[i + 1], walls[i + 2], walls[i + 3], -deck);
    else parapet(walls[i], walls[i + 1], walls[i + 2], walls[i + 3]);
  }
  // (the road's plain outline is drawn only in a tile without carriageways: elsewhere the carriageways, sidewalks and
  // islands over it cover all but 0.01% of it, measured over a fifth of the city's tiles, and it was a fifth of the
  // tiles' road triangles, drawn and hidden, and 2 cm under the carriageway it fought with it for the depth far off.
  // The lifts under the paving, liftRaster, still have it.)
  const outline = !areas.some((a) => a.kind === AREA.CARRIAGEWAY);
  for (const a of areas) {
    if (a.kind === AREA.ROAD && !outline) continue;
    const style = styleOf(a), cutting = cut && CUT.has(a.kind) ? cut : clear && CLEAR.has(a.kind) ? clear.cut : null, on = ground && LOW(a, style) ? ground : drape;
    const kept = clear && CLEAR.has(a.kind) ? (x0, z0, x1, z1) => !clear.inside((x0 + x1) / 2, (z0 + z1) / 2) : null;
    for (const rings of a.polygons) {
      for (const [p, q, r] of triangulate(rings)) on.triangle(p, q, r, (a, b, c) => {
        const pieces = cutting ? cutting([a, b, c]) : null;
        if (!pieces) { emit(a, style, on); emit(b, style, on); emit(c, style, on); return; }
        for (const piece of pieces) for (let k = 1; k + 1 < piece.length; k++) { emit(piece[0], style, on); emit(piece[k], style, on); emit(piece[k + 1], style, on); }
      });
      if (style.kerb) for (const ring of rings) {
        const n = ring.length / 2;
        for (let k = 0; k < n; k++) drape.segment(
          [ring[k * 2], ring[k * 2 + 1]], [ring[((k + 1) % n) * 2], ring[((k + 1) % n) * 2 + 1]],
          (a, b) => { if (!kept || kept(a[0], a[1], b[0], b[1])) kerb(a[0], a[1], b[0], b[1], style.lift); });
      }
    }
  }
  return { position: pos.done(), normal: nor.done(), color: col.done(), aLayer: lay.done() };
}

// ---------------------------------------------------------------- buildings
// Usage code (PLATEAU's codes, see tools/pipeline/buildings.mjs) -> facade category.
// Warehouses and works (431 transport and storage, 441 factories, 452 utilities) of one or two storeys, and the big
// low boxes of commerce (a mall, a supermarket: 5,000 m2 and more, three storeys at most, under 22 m): sheds, their
// walls blank but for a band of high windows and the loading doors (the office window grid had made the port's
// warehouses office blocks). Anything taller keeps its windows: offices are often mapped as 431 too.
function category(usage, height, seed, area = 0, storeys = 1) {
  if (usage === 411 || usage === 415) return CAT.HOUSE;
  if (usage === 412) return CAT.APARTMENT;
  if (usage === 413 || usage === 414) return CAT.MIXED;
  if ((usage === 431 || usage === 441 || usage === 452) && storeys <= 2 && height < 15) return CAT.INDUSTRIAL;
  if (usage >= 401 && usage <= 404 && area > 5000 && height < 22 && (storeys <= 3 || area > 20000)) return CAT.INDUSTRIAL;
  if (usage >= 401 && usage <= 404) return height > 45 || (height > 24 && seed < 0.25) ? CAT.GLASS : CAT.COMMERCIAL;
  if (usage >= 421 && usage <= 454) return CAT.PUBLIC;
  // unknown (461): low buildings read as houses, taller ones as apartments or offices
  return height < 9 ? CAT.HOUSE : seed < 0.5 ? CAT.APARTMENT : CAT.COMMERCIAL;
}

// San Juan wall finishes per category: [r, g, b, texture layer]. Concrete everywhere, plastered and painted:
// pastel houses, white and cream condominium towers, the stronger colours of mixed streets.
// (WALL.TILE holds smooth stucco, see tools/assets/fetch_textures.mjs.)
const PALETTE = {
  [CAT.HOUSE]: [
    [0.93, 0.9, 0.8, WALL.PLASTER], [0.96, 0.86, 0.6, WALL.PLASTER], [0.78, 0.9, 0.8, WALL.PLASTER], [0.76, 0.86, 0.94, WALL.PLASTER],
    [0.96, 0.8, 0.7, WALL.PLASTER], [0.94, 0.78, 0.82, WALL.PLASTER], [0.96, 0.95, 0.92, WALL.TILE], [0.86, 0.84, 0.8, WALL.TILE],
    [0.98, 0.9, 0.5, WALL.TILE], [0.68, 0.86, 0.74, WALL.TILE], [0.86, 0.74, 0.9, WALL.PLASTER], [0.98, 0.72, 0.52, WALL.PLASTER],
  ],
  [CAT.APARTMENT]: [
    [0.95, 0.94, 0.9, WALL.TILE], [0.93, 0.89, 0.8, WALL.TILE], [0.88, 0.86, 0.82, WALL.CONCRETE], [0.96, 0.9, 0.78, WALL.TILE],
    [0.86, 0.9, 0.94, WALL.TILE], [0.95, 0.85, 0.76, WALL.PLASTER], [0.8, 0.88, 0.84, WALL.PLASTER],
  ],
  [CAT.MIXED]: [
    [0.95, 0.79, 0.3, WALL.PLASTER], [0.91, 0.66, 0.43, WALL.PLASTER], [0.47, 0.76, 0.8, WALL.PLASTER], [0.6, 0.77, 0.61, WALL.PLASTER],
    [0.88, 0.48, 0.37, WALL.PLASTER], [0.77, 0.56, 0.64, WALL.PLASTER], [0.31, 0.56, 0.75, WALL.PLASTER], [0.95, 0.88, 0.69, WALL.PLASTER],
  ],
  [CAT.COMMERCIAL]: [
    [0.9, 0.89, 0.86, WALL.TILE], [0.74, 0.74, 0.73, WALL.CONCRETE], [0.94, 0.9, 0.8, WALL.TILE], [0.56, 0.58, 0.6, WALL.CONCRETE],
    [0.84, 0.78, 0.68, WALL.PLASTER], [0.92, 0.92, 0.91, WALL.CONCRETE], [0.82, 0.88, 0.9, WALL.TILE],
  ],
  [CAT.PUBLIC]: [[0.95, 0.93, 0.87, WALL.PLASTER], [0.93, 0.85, 0.66, WALL.PLASTER], [0.86, 0.86, 0.84, WALL.CONCRETE], [0.85, 0.74, 0.6, WALL.PLASTER]],
  [CAT.GLASS]: [[0.5, 0.53, 0.56, WALL.CONCRETE], [0.62, 0.63, 0.64, WALL.CONCRETE], [0.32, 0.35, 0.38, WALL.CONCRETE]],
  [CAT.INDUSTRIAL]: [[0.82, 0.82, 0.8, WALL.SIDING], [0.72, 0.74, 0.76, WALL.SIDING], [0.86, 0.84, 0.78, WALL.CONCRETE], [0.6, 0.66, 0.72, WALL.SIDING],
    [0.9, 0.88, 0.82, WALL.CONCRETE], [0.78, 0.74, 0.66, WALL.SIDING]],
};
// Zinc and painted metal roofs, on the few houses that have a pitched roof at all (most are flat concrete).
const PITCHED_ROOFS = [[0.55, 0.56, 0.57], [0.42, 0.44, 0.46], [0.62, 0.24, 0.2], [0.24, 0.42, 0.32], [0.66, 0.64, 0.6], [0.3, 0.36, 0.5]];
// Flat roofs as San Juan's are from the air: most coated against the sun and the rain in white or a pale grey
// elastomeric, others bare grey concrete, some painted the red of tile, a few green or a weathered blue.
// a flat roof's tone, the same for a building near (its full mesh) and far (blockMesh): no change as it comes in
const roofRnd = (i, tx, tz) => { let k = 0; return () => hash3(i * 31 + 517 + k++, tx * 13 + 5, tz * 17 + 3); };
function flatRoofColour(r) {
  const k = r();
  if (k < 0.42) { const g = 0.74 + 0.14 * r(); return [g, g, g * 0.98]; }       // coated: white, off-white
  if (k < 0.78) { const g = 0.5 + 0.18 * r(); return [g, g, g * 0.97]; }        // bare concrete
  if (k < 0.88) return [0.6 + 0.08 * r(), 0.33 + 0.05 * r(), 0.27];             // painted the red of tile
  if (k < 0.95) return [0.4, 0.5, 0.42];                                         // green
  return [0.44, 0.51, 0.58];                                                     // a weathered blue
}
// Window bay width (m) per category; a whole number of bays is fitted to each wall.
const BAY = { [CAT.HOUSE]: 3.4, [CAT.APARTMENT]: 3.3, [CAT.MIXED]: 3.2, [CAT.COMMERCIAL]: 3.0, [CAT.PUBLIC]: 3.4, [CAT.GLASS]: 1.5, [CAT.INDUSTRIAL]: 6.0 };
const HINT_LAYER = { [MATERIAL.TILE]: WALL.TILE, [MATERIAL.CONCRETE]: WALL.CONCRETE, [MATERIAL.PLASTER]: WALL.PLASTER, [MATERIAL.BRICK]: WALL.BRICK, [MATERIAL.METAL]: WALL.SIDING };
const SINK = 4; // walls run this far below the base so they meet sloping ground (not a raised one's: BFLAG.RAISED)
const sinkOf = (b) => (b.flags & BFLAG.RAISED ? 0 : SINK);

const ringArea = (r) => { let s = 0; for (let i = 0, n = r.length / 2; i < n; i++) { const j = (i + 1) % n; s += r[j * 2] * r[i * 2 + 1] - r[i * 2] * r[j * 2 + 1]; } return s / 2; };

function insideRings(x, z, rings) {
  let inside = false;
  for (const r of rings) for (let i = 0, n = r.length / 2, j = n - 1; i < n; j = i++) {
    const xi = r[i * 2], zi = r[i * 2 + 1], xj = r[j * 2], zj = r[j * 2 + 1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}
function edgeDistance(x, z, rings) {
  let best = Infinity;
  for (const r of rings) for (let i = 0, n = r.length / 2; i < n; i++) {
    const j = (i + 1) % n, ax = r[i * 2], az = r[i * 2 + 1], dx = r[j * 2] - ax, dz = r[j * 2 + 1] - az;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz || 1)));
    best = Math.min(best, Math.hypot(x - ax - dx * t, z - az - dz * t));
  }
  return best;
}

// Smallest rectangle around a ring, aligned to one of its edges:
// { cx, cz, ax, az (unit long axis), a, b (half lengths, a >= b) }.
function minAreaRect(r) {
  const n = r.length / 2;
  let best = null;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    let dx = r[j * 2] - r[i * 2], dz = r[j * 2 + 1] - r[i * 2 + 1];
    const len = Math.hypot(dx, dz);
    if (len < 0.5) continue;
    dx /= len; dz /= len;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let k = 0; k < n; k++) {
      const u = r[k * 2] * dx + r[k * 2 + 1] * dz, v = -r[k * 2] * dz + r[k * 2 + 1] * dx;
      u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) best = { area, dx, dz, u0, u1, v0, v1 };
  }
  if (!best) return null;
  const { dx, dz, u0, u1, v0, v1 } = best, uc = (u0 + u1) / 2, vc = (v0 + v1) / 2;
  const cx = uc * dx - vc * dz, cz = uc * dz + vc * dx, hu = (u1 - u0) / 2, hv = (v1 - v0) / 2;
  return hu >= hv ? { cx, cz, ax: dx, az: dz, a: hu, b: hv, area: best.area } : { cx, cz, ax: -dz, az: dx, a: hv, b: hu, area: best.area };
}

// The finish of building i of tile (tx, tz): category, wall colour (linear) and texture layer, its seed, and
// how many of its random numbers that took (the full mesh carries on from there). Shared with blockMesh, so
// a distant block has the colour its detailed version will have.
function finishOf(b, i, tx, tz) {
  let k = 0;
  const rnd = () => hash3(i * 31 + k++, tx * 13 + 5, tz * 17 + 3);
  const seed = Math.floor(hash3(tx, tz, i) * 4096) / 4096; // quantised: the shader hashes it per room
  // OSM's building:material / building:colour, where mapped, replace the generated finish
  const material = (b.hint >>> 24) & 15, painted = b.hint >>> 31;
  let area = 0;
  const ring = b.polygons[0]?.[0];
  if (ring) for (let j = 0, n = ring.length; j < n; j += 2) area += ring[j] * ring[(j + 3) % n] - ring[(j + 2) % n] * ring[j + 1];
  const cat = material === MATERIAL.GLASS ? CAT.GLASS : category(b.usage, b.height, seed, Math.abs(area) / 2, b.storeys || 1);
  const pal = PALETTE[cat], pick = pal[Math.floor(rnd() * pal.length)], tone = 0.92 + 0.16 * rnd();
  const wallCol = painted ? lin([((b.hint >> 16) & 255) / 255, ((b.hint >> 8) & 255) / 255, (b.hint & 255) / 255]) : lin(pick.slice(0, 3).map((c) => Math.min(1, c * tone)));
  return { material, cat, seed, wallCol, wallLayer: HINT_LAYER[material] ?? pick[3], k };
}

// Distant buildings: plain prisms in their wall colour under a flat roof, and nothing else — no windows,
// parapets or rooftop equipment (the material draws a few lit windows at night). Indexed, positions /
// normals / colours only. The triangles come in three runs, by how far off a building still shows (BLOCK_LOD):
// `index` is the big ones, then the middling, then the small, and `cuts` where the second and third begin, so
// that a chunk far off draws only the first run or two (streamer.js).
export const BLOCK_LOD = [
  { area: 150, height: 12 }, // small: a house (a pixel or two from 2.5 km, over the photo of its own roof)
  { area: 400, height: 20 }, // middling: a walk-up, a shop
];
export function blockMesh(buildings, tx, tz) {
  const pos = new Buf(1 << 14), nor = new Buf(1 << 14), col = new Buf(1 << 14), runs = [[], [], []];
  let v = 0;
  buildings.forEach((b, i) => {
    if (b.flags & BFLAG.NO_SOLID) return; // (taken out of a road, tools/pipeline/clearroads.mjs: its record only keeps the others' index)
    const area = Math.abs(b.polygons.reduce((s, rings) => s + rings.reduce((t, r) => t + ringArea(r), 0), 0));
    const idx = runs[area < BLOCK_LOD[0].area && b.height < BLOCK_LOD[0].height ? 2 : area < BLOCK_LOD[1].area && b.height < BLOCK_LOD[1].height ? 1 : 0];
    // (its roof as near: coated white, bare concrete, now and then red or green; it was its walls' colour, lightened,
    // and from the air the low city was confetti of lilac, mint and pink)
    const { wallCol } = finishOf(b, i, tx, tz), roofCol = b.flags & BFLAG.MASONRY ? wallCol.map((c) => c * 0.82) : lin(flatRoofColour(roofRnd(i, tx, tz)));
    const top = b.base + b.height, bottom = b.base - sinkOf(b), raised = (b.flags & BFLAG.RAISED) !== 0;
    for (const rings of b.polygons) {
      for (const r of rings) {
        const n = r.length / 2;
        for (let e = 0; e < n; e++) {
          const x0 = r[e * 2], z0 = r[e * 2 + 1], x1 = r[((e + 1) % n) * 2], z1 = r[((e + 1) % n) * 2 + 1];
          const len = Math.hypot(x1 - x0, z1 - z0);
          if (len < 0.05) continue;
          const nx = -(z1 - z0) / len, nz = (x1 - x0) / len; // outward for CCW outlines and CW holes
          pos.push(x0, bottom, z0, x1, bottom, z1, x1, top, z1, x0, top, z0);
          for (let q = 0; q < 4; q++) { nor.push(nx, 0, nz); col.push(...wallCol); }
          idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
          v += 4;
        }
      }
      for (const [p, q, t] of triangulate(rings)) {
        for (const [x, z] of [p, q, t]) { pos.push(x, top, z); nor.push(0, 1, 0); col.push(...roofCol); }
        idx.push(v, v + 1, v + 2);
        v += 3;
        if (!raised) continue; // (and the underside of one raised over the street: a skywalk)
        for (const [x, z] of [p, t, q]) { pos.push(x, b.base, z); nor.push(0, -1, 0); col.push(...wallCol.map((c) => c * 0.6)); }
        idx.push(v, v + 1, v + 2);
        v += 3;
      }
    }
  });
  const all = runs[0].concat(runs[1], runs[2]);
  return { position: pos.done(), normal: nor.done(), color: col.done(), index: v > 65535 ? Uint32Array.from(all) : Uint16Array.from(all), cuts: [runs[0].length, runs[0].length + runs[1].length] };
}

export function buildingMesh(buildings, tx, tz) {
  const pos = new Buf(1 << 16), nor = new Buf(1 << 16), col = new Buf(1 << 16), fac = new Buf(1 << 16), bld = new Buf(1 << 16), pho = new Buf(1 << 15);
  // What stands on the roofs (water tanks, air conditioners, stair housings) goes into a mesh of its own, which the
  // view leaves out beyond a kilometre or so (main.js, as the other small things): at that distance it is less than a
  // pixel, and a city of houses each with a tank on its roof is a lot of triangles.
  const main = { pos, nor, col, fac, bld, pho };
  const detail = { pos: new Buf(1 << 14), nor: new Buf(1 << 14), col: new Buf(1 << 14), fac: new Buf(1 << 14), bld: new Buf(1 << 14), pho: new Buf(1 << 13) };
  let into = main;
  let pu = -1, pv = -1; // photo coordinates of the vertices being added (-1: none)
  const ends = new Buf(1 << 12);
  const photo = { pos: new Buf(1 << 12), nor: new Buf(1 << 12), uv: new Buf(1 << 12) }; // roofs with an aerial photo

  buildings.forEach((b, i) => {
    // A building taken out of a road (BFLAG.NO_SOLID, tools/pipeline/clearroads.mjs) is not drawn, and with no walls
    // nothing runs into it (drive.js reads the walls off this mesh). It still has its place in `ends`, with no
    // vertices of its own, so a picked vertex finds the same building as before (streamer.js buildingAt) and
    // `info` and the tile's ids stay in step.
    if (b.flags & BFLAG.NO_SOLID) { ends.push(pos.length / 3); return; }
    const { material, cat, seed, wallCol, wallLayer, k: used } = finishOf(b, i, tx, tz);
    let k = used;
    const rnd = () => hash3(i * 31 + k++, tx * 13 + 5, tz * 17 + 3);
    const sink = sinkOf(b), top = b.base + b.height, bottom = b.base - sink;
    const outer = b.polygons[0][0];
    const area = b.polygons.reduce((s, rings) => s + rings.reduce((t, r) => t + ringArea(r), 0), 0);

    // A few houses with a simple footprint get a pitched metal roof; everything else (most houses in Puerto
    // Rico, built for hurricanes) a flat concrete roof with a parapet.
    let roof = null, rise = 0;
    const masonry = (b.flags & BFLAG.MASONRY) !== 0;
    if (cat === CAT.HOUSE && b.height < 13 && b.polygons.length === 1 && b.polygons[0].length === 1 && seed < 0.14) {
      const rect = minAreaRect(outer);
      if (rect && area / rect.area > 0.78 && rect.b > 1.8) {
        rise = Math.min(2.6, rect.b * 0.5, b.height - 2.4);
        if (rise > 0.7) roof = rect;
      }
    }
    const wallTop = roof ? top - rise : top;
    let wallH = wallTop - b.base; // (per wall for LOD2 shells)
    const parapet = roof ? 0 : masonry ? 1.4 : cat === CAT.HOUSE ? 0.45 : b.height > 30 ? 1.2 : 0.75;
    const floors = b.storeys > 0 ? b.storeys : Math.max(1, Math.round(wallH / 3.2));
    const floorH = Math.min(6, Math.max(2.5, wallH / floors));

    // One vertex. (u, v) feed the window grid; kind / bay / layer select the shading (see materials.js).
    const vtx = (x, y, z, n, c, u, v, kind, bay, layer) => {
      const o = into;
      o.pos.push(x, y, z); o.nor.push(n[0], n[1], n[2]); o.col.push(c[0], c[1], c[2]);
      o.fac.push(u, v, floorH, seed); o.bld.push(wallH, cat + 8 * layer, kind, bay); o.pho.push(pu, pv);
    };
    // Triangle and quad with the winding chosen to face `ref`.
    const tri = (p, q, r, ref, c, kind, layer) => {
      const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
      let n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const l = Math.hypot(n[0], n[1], n[2]) || 1;
      n = [n[0] / l, n[1] / l, n[2] / l];
      if (n[0] * ref[0] + n[1] * ref[1] + n[2] * ref[2] < 0) { [q, r] = [r, q]; n = [-n[0], -n[1], -n[2]]; }
      for (const s of [p, q, r]) vtx(s[0], s[1], s[2], n, c, 0, s[1] - b.base, kind, 0, layer);
    };
    const quad = (p, q, r, s, ref, c, kind, layer) => { tri(p, q, r, ref, c, kind, layer); tri(p, r, s, ref, c, kind, layer); };
    // Box sitting on y0, aligned to (dx, dz), without a bottom face.
    const box = (cx, cz, y0, y1, hx, hz, dx, dz, c, layer) => {
      const P = (sx, sz, y) => [cx + dx * hx * sx - dz * hz * sz, y, cz + dz * hx * sx + dx * hz * sz];
      quad(P(-1, -1, y1), P(1, -1, y1), P(1, 1, y1), P(-1, 1, y1), [0, 1, 0], c, KIND.SOLID, layer);
      quad(P(-1, -1, y0), P(1, -1, y0), P(1, -1, y1), P(-1, -1, y1), [dz, 0, -dx], c, KIND.SOLID, layer);
      quad(P(-1, 1, y0), P(1, 1, y0), P(1, 1, y1), P(-1, 1, y1), [-dz, 0, dx], c, KIND.SOLID, layer);
      quad(P(1, -1, y0), P(1, 1, y0), P(1, 1, y1), P(1, -1, y1), [dx, 0, dz], c, KIND.SOLID, layer);
      quad(P(-1, -1, y0), P(-1, 1, y0), P(-1, 1, y1), P(-1, -1, y1), [-dx, 0, -dz], c, KIND.SOLID, layer);
    };
    // Upright drum (a hexagonal prism: it is seen from above, and there are a great many) on y0, without a bottom face.
    const drum = (cx, cz, y0, y1, r, c, layer) => {
      const P = (s, y) => [cx + r * Math.cos(s * Math.PI / 3), y, cz + r * Math.sin(s * Math.PI / 3)];
      for (let s = 0; s < 6; s++) quad(P(s, y0), P(s + 1, y0), P(s + 1, y1), P(s, y1), [Math.cos((s + 0.5) * Math.PI / 3), 0, Math.sin((s + 0.5) * Math.PI / 3)], c, KIND.SOLID, layer);
      for (let s = 1; s < 5; s++) tri(P(0, y1), P(s, y1), P(s + 1, y1), [0, 1, 0], c, KIND.SOLID, layer);
    };

    // ---- LOD2: a surveyed shell's own walls and roof planes replace everything generated below
    if (b.surfaces?.length) {
      const roofCol = lin(cat === CAT.HOUSE ? PITCHED_ROOFS[Math.floor(rnd() * PITCHED_ROOFS.length)] : [0.5, 0.5, 0.49]);
      const flatCol = lin(flatRoofColour(rnd));
      // A steel lattice tower is built member by member (tower.js) where the shell stands: on its axis, as
      // wide as its foot, as high as its top, and turned as its foot is turned.
      if (b.flags & BFLAG.LATTICE) {
        let lo = Infinity, hi = -Infinity, x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, far = 0, angle = 0;
        const each = (fn) => { for (const s of b.surfaces) for (const r of s.rings) for (let i = 0; i < r.length; i += 3) fn(r[i], r[i + 1], r[i + 2]); };
        each((x, y, z) => { lo = Math.min(lo, y); hi = Math.max(hi, y); x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); });
        const ax = (x0 + x1) / 2, az = (z0 + z1) / 2;
        // the farthest point of the foot is a corner of its square: the faces lie 45 degrees from it
        each((x, y, z) => { const d = Math.hypot(x - ax, z - az); if (y < lo + 4 && d > far) { far = d; angle = Math.atan2(z - az, x - ax) - Math.PI / 4; } });
        wallH = hi - lo;
        buildTower({ x: ax, z: az, y0: lo, H: hi - lo, R: far / Math.SQRT2, angle }, (p, q, r, s, n, c) => quad(p, q, r, s, n, c, KIND.LATTICE, WALL.SIDING));
        ends.push(pos.length / 3);
        return;
      }
      for (const { roof: isRoof, rings, uv } of b.surfaces) {
        // Newell normal of the outline; CityGML surfaces face outwards
        const o = rings[0], n = o.length / 3;
        let nx = 0, ny = 0, nz = 0;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n, px = o[i * 3], py = o[i * 3 + 1], pz = o[i * 3 + 2], qx = o[j * 3], qy = o[j * 3 + 1], qz = o[j * 3 + 2];
          nx += (py - qy) * (pz + qz); ny += (pz - qz) * (px + qx); nz += (px - qx) * (py + qy);
        }
        const nl = Math.hypot(nx, ny, nz);
        if (nl < 1e-6) continue;
        nx /= nl; ny /= nl; nz /= nl;
        const steep = Math.abs(ny) < 0.5;
        // 2D frame for triangulation: (along the wall, height) for walls, the ground plan for roofs
        const hl = Math.hypot(nx, nz) || 1, tx = nz / hl, tz = -nx / hl;
        const flat = [], holes = [], verts = [];
        let s0 = Infinity, s1 = -Infinity, y1 = -Infinity;
        rings.forEach((r, ri) => {
          if (ri) holes.push(flat.length / 2);
          for (let i = 0; i < r.length; i += 3) {
            const s = r[i] * tx + r[i + 2] * tz;
            if (steep) flat.push(s, r[i + 1]); else flat.push(r[i], r[i + 2]);
            verts.push([r[i], r[i + 1], r[i + 2], s, uv ? uv[ri][(i / 3) * 2] : 0, uv ? uv[ri][(i / 3) * 2 + 1] : 0]);
            s0 = Math.min(s0, s); s1 = Math.max(s1, s); y1 = Math.max(y1, r[i + 1]);
          }
        });
        const wall = !isRoof && steep, len = s1 - s0;
        const bays = wall && len >= 1.8 ? Math.max(1, Math.round(len / BAY[cat])) : 0, bay = bays ? len / bays : 0;
        const kind = wall ? KIND.WALL : ny > 0.985 ? KIND.FLAT_ROOF : steep ? KIND.SOLID : KIND.PITCHED_ROOF;
        const color = wall || kind === KIND.SOLID ? wallCol : kind === KIND.FLAT_ROOF ? flatCol : roofCol;
        const layer = wall || kind === KIND.SOLID ? wallLayer : kind === KIND.FLAT_ROOF ? WALL.ROOF : WALL.SIDING;
        wallH = y1 - b.base; // windows stop under this wall's own top
        const idx = earcut(flat, holes, 2), N = [nx, ny, nz];
        for (let i = 0; i < idx.length; i += 3) {
          let p = verts[idx[i]], q = verts[idx[i + 1]], r = verts[idx[i + 2]];
          // keep the triangle facing the same way as the surface
          const cx = (q[1] - p[1]) * (r[2] - p[2]) - (q[2] - p[2]) * (r[1] - p[1]), cy = (q[2] - p[2]) * (r[0] - p[0]) - (q[0] - p[0]) * (r[2] - p[2]),
            cz = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
          if (cx * nx + cy * ny + cz * nz < 0) [q, r] = [r, q];
          if (uv && isRoof) { for (const v of [p, q, r]) { photo.pos.push(v[0], v[1], v[2]); photo.nor.push(nx, ny, nz); photo.uv.push(v[4], v[5]); } continue; }
          for (const v of [p, q, r]) {
            if (uv) { pu = v[4]; pv = v[5]; }
            vtx(v[0], v[1], v[2], N, color, bays ? ((v[3] - s0) / len) * bays : 0, v[1] - b.base, kind, bay, layer);
          }
          pu = pv = -1;
        }
      }
      ends.push(pos.length / 3);
      return;
    }

    // ---- walls, parapet, flat roof
    const inner = wallCol.map((c) => c * 0.8);
    // (a fortress's top is its own stonework, a little darker than the walls)
    const flatRoof = masonry ? wallCol.map((c) => c * 0.82) : lin(flatRoofColour(roofRnd(i, tx, tz)));
    let longest = { len: 0, dx: 1, dz: 0 };
    const fronts = []; // candidate balcony edges
    for (const rings of b.polygons) {
      for (const r of rings) {
        const n = r.length / 2;
        for (let e = 0; e < n; e++) {
          const x0 = r[e * 2], z0 = r[e * 2 + 1], x1 = r[((e + 1) % n) * 2], z1 = r[((e + 1) % n) * 2 + 1];
          const len = Math.hypot(x1 - x0, z1 - z0);
          if (len < 0.05) continue;
          const dx = (x1 - x0) / len, dz = (z1 - z0) / len;
          const nrm = [-dz, 0, dx]; // outward for CCW outlines and CW holes (see tileformat.js)
          const bays = len < 1.8 || masonry ? 0 : Math.max(1, Math.round(len / BAY[cat])), bay = bays ? len / bays : 0;
          const yT = wallTop + parapet, vT = yT - b.base;
          vtx(x0, bottom, z0, nrm, wallCol, 0, -sink, KIND.WALL, bay, wallLayer);
          vtx(x1, bottom, z1, nrm, wallCol, bays, -sink, KIND.WALL, bay, wallLayer);
          vtx(x1, yT, z1, nrm, wallCol, bays, vT, KIND.WALL, bay, wallLayer);
          vtx(x0, bottom, z0, nrm, wallCol, 0, -sink, KIND.WALL, bay, wallLayer);
          vtx(x1, yT, z1, nrm, wallCol, bays, vT, KIND.WALL, bay, wallLayer);
          vtx(x0, yT, z0, nrm, wallCol, 0, vT, KIND.WALL, bay, wallLayer);
          if (parapet) quad([x0, wallTop, z0], [x1, wallTop, z1], [x1, yT, z1], [x0, yT, z0], [dz, 0, -dx], inner, KIND.SOLID, wallLayer);
          if (len > longest.len) longest = { len, dx, dz };
          if (r === rings[0] && len >= 3.5) fronts.push({ x0, z0, len, dx, dz, nrm });
        }
      }
      if (!roof) for (const [p, q, s] of triangulate(rings)) {
        for (const [x, z] of [p, q, s]) vtx(x, wallTop, z, [0, 1, 0], flatRoof, 0, wallH, KIND.FLAT_ROOF, 0, WALL.ROOF);
      }
      // the underside of one raised over the street (a skywalk, a raised part): its soffit, in the walls' colour shaded
      if (!sink) for (const [p, q, s] of triangulate(rings)) {
        for (const [x, z] of [p, s, q]) vtx(x, b.base, z, [0, -1, 0], inner, 0, 0, KIND.SOLID, 0, wallLayer);
      }
    }

    // ---- pitched roof over the bounding rectangle: hipped or gabled
    if (roof) {
      const { cx, cz, ax, az, a, b: hb } = roof, sx = -az, sz = ax, over = 0.4;
      const c = lin(PITCHED_ROOFS[Math.floor(rnd() * PITCHED_ROOFS.length)]);
      const eave = wallTop - (over * rise) / hb;
      const corner = (sa, sb) => [cx + ax * sa * (a + over) + sx * sb * (hb + over), eave, cz + az * sa * (a + over) + sz * sb * (hb + over)];
      const hip = rnd() < 0.5 && a - hb > 0.3;
      const reach = hip ? a - hb : a + over;
      const r0 = [cx - ax * reach, top, cz - az * reach], r1 = [cx + ax * reach, top, cz + az * reach];
      const up = [0, 1, 0];
      quad(corner(-1, 1), corner(1, 1), r1, r0, up, c, KIND.PITCHED_ROOF, WALL.SIDING);
      quad(corner(1, -1), corner(-1, -1), r0, r1, up, c, KIND.PITCHED_ROOF, WALL.SIDING);
      if (hip) {
        tri(corner(1, 1), corner(1, -1), r1, up, c, KIND.PITCHED_ROOF, WALL.SIDING);
        tri(corner(-1, -1), corner(-1, 1), r0, up, c, KIND.PITCHED_ROOF, WALL.SIDING);
      } else {
        // gable walls close the triangle under the ridge
        for (const s of [-1, 1]) {
          const g = (sb) => [cx + ax * s * a + sx * sb * hb, wallTop, cz + az * s * a + sz * sb * hb];
          tri(g(-1), g(1), [cx + ax * s * a, top, cz + az * s * a], [ax * s, 0, az * s], wallCol, KIND.SOLID, wallLayer);
        }
      }
    }

    // ---- rooftop equipment on flat roofs: stair/lift housing, air conditioners, tanks, ducts
    if (!roof && !masonry && area > 70 && b.height > 7) {
      const rings = b.polygons[0];
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let e = 0; e < outer.length; e += 2) { x0 = Math.min(x0, outer[e]); x1 = Math.max(x1, outer[e]); z0 = Math.min(z0, outer[e + 1]); z1 = Math.max(z1, outer[e + 1]); }
      const place = (half) => {
        for (let t = 0; t < 10; t++) {
          const x = x0 + rnd() * (x1 - x0), z = z0 + rnd() * (z1 - z0);
          if (insideRings(x, z, rings) && edgeDistance(x, z, rings) > half + 0.7) return [x, z];
        }
        return null;
      };
      const { dx, dz } = longest, grey = lin([0.74, 0.75, 0.75]);
      if (floors >= 4 && area > 110) {
        const hx = 1.6 + rnd() * 1.2, hz = 1.5 + rnd() * 0.8, p = place(Math.hypot(hx, hz));
        if (p) box(p[0], p[1], wallTop, wallTop + 2.7 + rnd() * 0.9, hx, hz, dx, dz, wallCol, wallLayer);
      }
      into = detail; // (the stair housing stays with the building: big enough to see from afar)
      const count = Math.min(cat === CAT.GLASS ? 5 : 7, Math.floor(area / 120) + 1);
      for (let e = 0; e < count; e++) {
        const type = rnd();
        if (type < 0.6) { // a row of air-conditioner condensers
          const units = 1 + Math.floor(rnd() * 4), p = place(units * 0.6 + 0.3);
          if (p) for (let u = 0; u < units; u++) {
            const off = (u - (units - 1) / 2) * 1.15;
            box(p[0] + dx * off, p[1] + dz * off, wallTop, wallTop + 0.95, 0.48, 0.24, dx, dz, grey, WALL.SIDING);
          }
        } else if (type < 0.78 && cat !== CAT.GLASS) { // water tank on a frame
          const p = place(1.3);
          if (p) { box(p[0], p[1], wallTop + 0.7, wallTop + 2.7, 1.0, 1.0, dx, dz, lin([0.82, 0.82, 0.78]), WALL.PLASTER); box(p[0], p[1], wallTop, wallTop + 0.7, 0.8, 0.8, dx, dz, lin([0.4, 0.4, 0.4]), WALL.SIDING); }
        } else { // plant enclosure / duct
          const hx = 1 + rnd() * (cat === CAT.GLASS ? 4 : 1.5), hz = 0.7 + rnd() * (cat === CAT.GLASS ? 3 : 0.8), p = place(Math.hypot(hx, hz));
          if (p) box(p[0], p[1], wallTop, wallTop + 1.1 + rnd() * 1.4, hx, hz, dx, dz, lin([0.6, 0.61, 0.62]), WALL.SIDING);
        }
      }
    }
    into = detail;
    // ---- on a house's flat roof (most of Puerto Rico's): a plastic water tank, the tinaco, black, blue or beige; on
    // some a solar water heater beside it, a dark collector tilted to the south under its white tank
    if (cat === CAT.HOUSE && !roof && !masonry && area > 30) {
      const rings = b.polygons[0];
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let e = 0; e < outer.length; e += 2) { x0 = Math.min(x0, outer[e]); x1 = Math.max(x1, outer[e]); z0 = Math.min(z0, outer[e + 1]); z1 = Math.max(z1, outer[e + 1]); }
      const place = (half, taken) => {
        for (let t = 0; t < 8; t++) {
          const x = x0 + rnd() * (x1 - x0), z = z0 + rnd() * (z1 - z0);
          if (insideRings(x, z, rings) && edgeDistance(x, z, rings) > half + 0.35 && (!taken || Math.hypot(x - taken[0], z - taken[1]) > half + 1.6)) return [x, z];
        }
        return null;
      };
      let tank = null;
      if (rnd() < 0.7) {
        const r = 0.5 + rnd() * 0.15, h = 1.2 + rnd() * 0.4, pick = rnd();
        const c = lin(pick < 0.55 ? [0.07, 0.07, 0.075] : pick < 0.75 ? [0.16, 0.3, 0.55] : [0.78, 0.74, 0.64]);
        tank = place(r);
        if (tank) drum(tank[0], tank[1], wallTop, wallTop + 0.15 + h, r, c, WALL.PLASTER); // (its stand hidden by the parapet)
      }
      if (area > 55 && rnd() < 0.3) {
        const p = place(1.1, tank);
        if (p) {
          const [x, z] = p, y = wallTop + 0.3, rise = 0.5, back = z - 0.5, front = z + 0.5;
          const L0 = [x - 1, y, front], L1 = [x + 1, y, front], H0 = [x - 1, y + rise, back], H1 = [x + 1, y + rise, back];
          quad(L0, L1, H1, H0, [0, 0.9, 0.45], lin([0.05, 0.08, 0.15]), KIND.SOLID, WALL.CONCRETE); // the collector's glass
          quad(H0, H1, [x + 1, wallTop, back], [x - 1, wallTop, back], [0, 0, -1], lin([0.5, 0.5, 0.5]), KIND.SOLID, WALL.CONCRETE);
          box(x, back - 0.1, y + rise, y + rise + 0.42, 1.05, 0.21, 1, 0, lin([0.86, 0.86, 0.84]), WALL.PLASTER); // its tank
        }
      }
    }
    into = main;

    // ---- balconies on the sunny (or longest) side of apartment blocks: a concrete parapet; and on most of the
    // colonial city's buildings (mixed use), the old city's kind: a thin slab on corbels with an iron railing, the
    // railing painted by the facade shader (KIND.RAILING: bars over the shaded wall behind; this vertex colour is
    // that wall's)
    const colonial = cat === CAT.MIXED;
    if ((cat === CAT.APARTMENT || colonial) && floors >= 2 && fronts.length && (!colonial || rnd() < 0.75)) {
      const score = (f) => f.len * (0.65 + 0.35 * f.nrm[2]);
      const main = fronts.reduce((m, f) => (score(f) > score(m) ? f : m));
      const depth = colonial ? 0.8 : 1.05, slab = colonial ? 0.16 : 0.12, rail = colonial ? 1.0 : 1.08;
      const c = rnd() < 0.6 ? wallCol.map((v) => v + (1 - v) * 0.35) : lin([0.5, 0.51, 0.52]);
      for (const f of fronts) {
        if (f.nrm[0] * main.nrm[0] + f.nrm[2] * main.nrm[2] < 0.85 || f.len < 4) continue;
        const { dx, dz, nrm } = f, inset = 0.3, len = f.len - 2 * inset;
        const ax = f.x0 + dx * inset, az = f.z0 + dz * inset, bx = f.x0 + dx * (f.len - inset), bz = f.z0 + dz * (f.len - inset);
        const ox = nrm[0] * depth, oz = nrm[2] * depth, back = [-nrm[0], 0, -nrm[2]];
        for (let fl = 1; fl < floors; fl++) {
          const y0 = b.base + fl * floorH - 0.12, ys = y0 + slab, y1 = ys + rail;
          if (y1 > wallTop - 0.4) break;
          const A = (y) => [ax, y, az], B = (y) => [bx, y, bz], C = (y) => [bx + ox, y, bz + oz], D = (y) => [ax + ox, y, az + oz];
          quad(A(y0), B(y0), C(y0), D(y0), [0, -1, 0], c, KIND.SOLID, WALL.PLASTER);            // slab underside
          quad(A(ys), B(ys), C(ys), D(ys), [0, 1, 0], c, KIND.SOLID, WALL.PLASTER);              // floor
          if (colonial) {
            quad(D(y0), C(y0), C(ys), D(ys), nrm, c, KIND.SOLID, WALL.PLASTER);                   // the slab's edge
            quad(A(y0), D(y0), D(ys), A(ys), [-dx, 0, -dz], c, KIND.SOLID, WALL.PLASTER);
            quad(B(y0), C(y0), C(ys), B(ys), [dx, 0, dz], c, KIND.SOLID, WALL.PLASTER);
            quad(D(ys), C(ys), C(y1), D(y1), nrm, wallCol, KIND.RAILING, WALL.PLASTER);         // the railing
            quad(D(ys), C(ys), C(y1), D(y1), back, wallCol, KIND.RAILING, WALL.PLASTER);
            quad(A(ys), D(ys), D(y1), A(y1), [-dx, 0, -dz], wallCol, KIND.RAILING, WALL.PLASTER);
            quad(B(ys), C(ys), C(y1), B(y1), [dx, 0, dz], wallCol, KIND.RAILING, WALL.PLASTER);
            // corbels under the slab, about two metres apart (not over the shopfronts: they hung in front of the
            // sign bands)
            const n = fl > 1 ? Math.max(2, Math.round(len / 2) + 1) : 0;
            for (let k2 = 0; k2 < n; k2++) {
              const t = (k2 + 0.5) / n * len, cx = ax + dx * t + nrm[0] * depth * 0.3, cz = az + dz * t + nrm[2] * depth * 0.3;
              box(cx, cz, y0 - 0.18, y0, 0.06, depth * 0.3, dx, dz, c, WALL.PLASTER);
            }
          } else {
            quad(D(y0), C(y0), C(y1), D(y1), nrm, c, KIND.SOLID, WALL.PLASTER);                   // front panel
            quad(D(y0), C(y0), C(y1), D(y1), back, inner, KIND.SOLID, WALL.PLASTER);
            quad(A(y0), D(y0), D(y1), A(y1), [-dx, 0, -dz], c, KIND.SOLID, WALL.PLASTER);         // side panels
            quad(B(y0), C(y0), C(y1), B(y1), [dx, 0, dz], c, KIND.SOLID, WALL.PLASTER);
          }
        }
      }
    }
    ends.push(pos.length / 3);
  });
  return {
    position: pos.done(), normal: nor.done(), color: col.done(), aFacade: fac.done(), aBldg: bld.done(), aPhoto: pho.done(),
    // first vertex index after each building (for picking: vertex -> building)
    ends: ends.done(), triangles: pos.length / 9,
    details: { position: detail.pos.done(), normal: detail.nor.done(), color: detail.col.done(), aFacade: detail.fac.done(), aBldg: detail.bld.done(), aPhoto: detail.pho.done() },
    photo: { position: photo.pos.done(), normal: photo.nor.done(), uv: photo.uv.done() },
  };
}

// How high each kind of ground surface stands over the terrain, in a 1 m raster of the tile (centimetres, the
// highest where they overlap): a sidewalk 20 cm, a carriageway 6, an island 22. What walks or drives on the
// ground stands on it (streamer.lift), not sunk into it. The top bit (WET) marks water no paving crosses (the sea, a
// lagoon, a river, a pool; not a bridge's road over it, a pier): the visitor's car, bike and walker stop at its
// edge (streamer.wet).
const LIFT_CELL = 1;
const PAVED = new Set([AREA.CARRIAGEWAY, AREA.ROAD, AREA.SIDEWALK, AREA.ISLAND, AREA.PARKING, AREA.PLAZA, AREA.PATH, AREA.STEPS, AREA.TACTILE, AREA.OTHER]);
function liftRaster(areas, tx, tz, tileSize, clear = null) {
  const n = Math.ceil(tileSize / LIFT_CELL), x0 = tx * tileSize, z0 = tz * tileSize, data = new Uint8Array(n * n), flag = new Uint8Array(n * n), xs = [];
  // (each cell whose middle the polygon covers)
  const fill = (rings, f) => {
    for (let j = 0; j < n; j++) {
      const z = z0 + (j + 0.5) * LIFT_CELL;
      xs.length = 0;
      for (const r of rings) for (let i = 0, k = r.length - 2; i < r.length; k = i, i += 2) {
        const za = r[k + 1], zb = r[i + 1];
        if ((za > z) !== (zb > z)) xs.push(r[k] + ((z - za) / (zb - za)) * (r[i] - r[k]));
      }
      if (xs.length < 2) continue;
      xs.sort((p, q) => p - q);
      for (let s = 0; s + 1 < xs.length; s += 2) {
        const i0 = Math.max(0, Math.ceil((xs[s] - x0) / LIFT_CELL - 0.5)), i1 = Math.min(n - 1, Math.floor((xs[s + 1] - x0) / LIFT_CELL - 0.5));
        for (let i = i0; i <= i1; i++) f(j * n + i);
      }
    }
  };
  for (const a of areas) {
    const style = styleOf(a), cm = Math.round(style.lift * 100), wet = style.layer === GROUND.WATER, paved = PAVED.has(a.kind);
    if (!cm && !wet && !paved) continue;
    const keep = clear && CLEAR.has(a.kind) ? (c) => !clear.inside(x0 + ((c % n) + 0.5) * LIFT_CELL, z0 + (Math.floor(c / n) + 0.5) * LIFT_CELL) : null;
    for (const rings of a.polygons) fill(rings, (c) => { if (keep && !keep(c)) return; if (data[c] < cm) data[c] = cm; if (wet) flag[c] |= 1; if (paved) flag[c] |= 2; });
  }
  for (let c = 0; c < data.length; c++) if (flag[c] === 1) data[c] |= WET;
  return { data, n, x0, z0, cell: LIFT_CELL };
}

// (arrays alike, end to end)
function joinMeshes(a, b) {
  if (!b || !b.position.length) return a;
  const out = {};
  for (const k of Object.keys(a)) { out[k] = new Float32Array(a[k].length + b[k].length); out[k].set(a[k]); out[k].set(b[k], a[k].length); }
  return out;
}

// A tile's cuttings (src/shared/cuttings.js): their floor, the terrain's own triangles laid on it inside the outline
// (under the paving, and showing between two carriageways or beside a ramp), and the walls along the outline from the
// floor up to the ground beside it, with a parapet on the high ones. Arrays like roadMesh()'s.
const CUT_FLOOR = { color: lin([0.36, 0.36, 0.38]), layer: GROUND.ASPHALT }, CUT_WALL = { color: lin([0.62, 0.61, 0.58]), layer: GROUND.CONCRETE };
const CUT_PARAPET = 0.9, CUT_HIGH = 1.2;
const CUT_BANK = { color: lin([0.3, 0.34, 0.24]), layer: GROUND.GRASS }; // (a step in the ground where a bank had no room: earth)
function cuttingMesh(cu, field, grid, tx, tz, tileSize) {
  const pos = new Buf(), nor = new Buf(), col = new Buf(), lay = new Buf();
  const put = (x, y, z, n, style) => { pos.push(x, y, z); nor.push(...n); col.push(...style.color); lay.push(style.layer); };
  const floor = createDraper({ step: field.fine }, field.corner, tileSize), UP = [0, 1, 0];
  const seg = Math.ceil(tileSize / grid.step), d = tileSize / seg;
  for (let j = 0; j < seg; j++)
    for (let i = 0; i < seg; i++) {
      const x0 = tx * tileSize + i * d, z0 = tz * tileSize + j * d, a = [x0, z0], b = [x0 + d, z0], c = [x0, z0 + d], e = [x0 + d, z0 + d];
      for (const tri of [[a, c, b], [b, c, e]]) {
        const s = cu.split(tri);
        if (!s) continue;
        // (a graded cut's floor is the ground, in the terrain's mesh: buildTile)
        for (const piece of s.ins) if (!piece.graded) for (let k = 1; k + 1 < piece.length; k++)
          floor.triangle(piece[0], piece[k], piece[k + 1], (p, q, r) => { for (const v of [p, q, r]) put(v[0], floor.height(v[0], v[1]), v[1], UP, CUT_FLOOR); });
      }
    }
  const w = cu.walls;
  for (let k = 0; k < w.length; k += 5) {
    const graded = w[k + 4], wall = graded ? CUT_BANK : CUT_WALL, x0 = w[k], z0 = w[k + 1], x1 = w[k + 2], z1 = w[k + 3], len = Math.hypot(x1 - x0, z1 - z0) || 1;
    // (the cutting on the left hand: the wall's face looks into it)
    const n = [-(z1 - z0) / len, 0, (x1 - x0) / len];
    const fa = floor.height(x0, z0), fb = floor.height(x1, z1), ga = latticeHeight(grid, x0, z0, tileSize), gb = latticeHeight(grid, x1, z1, tileSize);
    if (Math.abs(ga - fa) < 0.03 && Math.abs(gb - fb) < 0.03) continue;
    const up = !graded && Math.max(ga - fa, gb - fb) > CUT_HIGH ? CUT_PARAPET : 0.02;
    const A = [x0, Math.min(fa, ga) - 0.05, z0], B = [x1, Math.min(fb, gb) - 0.05, z1], C = [x1, Math.max(fb, gb) + up, z1], D = [x0, Math.max(fa, ga) + up, z0];
    for (const [quad, sign] of [[[A, B, C, A, C, D], 1], [[B, A, D, B, D, C], -1]])
      for (const p of quad) put(p[0], p[1], p[2], [n[0] * sign, 0, n[2] * sign], wall);
  }
  return { position: pos.done(), normal: nor.done(), color: col.done(), aLayer: lay.done() };
}

// channels: prepareChannels() (src/world/channels.js), or null; carriage: carriageLookup() (src/shared/carriage.js), the
// carriageways no paving stands on, or null
// cuttings: cutField() (src/shared/cuttings.js), or null: the expressway's cuttings, their floor and walls
// lines: linesByTile() (src/shared/roadway.js), or null: the expressway's and its ramps' lines where the tile has none
export function buildTile(tile, grid, tileSize, surface = (x, z) => sampleGrid(grid, x, z), channels = null, carriage = null, cuttings = null, lines = null) {
  // (the default surface ignores decks: fine for tests, the worker passes makeSurface())
  const cu = cuttings?.forTile(tile.tx, tile.tz) ?? null, cuts = cu && { ...cu, fine: cuttings.fine, corner: cuttings.corner, inside: cuttings.inside };
  const drape = createDraper(grid, surface, tileSize, cuts), ground = createDraper(grid, (x, z) => sampleGrid(grid, x, z), tileSize);
  tile = { ...tile, ...clearRoadway(tile) }; // (nothing standing out in the lanes: src/shared/roadway.js)
  if (cu || lines) { // (the lines the tiles left out, src/shared/roadway.js extraLines; a walled cutting's stray paint)
    const C = 4, have = new Set(), key = (i, j) => i * 65536 + j;
    for (const a of tile.areas) if (isPaint(a)) for (const rings of a.polygons) { const r = rings[0]; for (let k = 0; k < r.length; k += 2) have.add(key(Math.floor(r[k] / C), Math.floor(r[k + 1] / C))); }
    const has = (x, z) => { const i = Math.floor(x / C), j = Math.floor(z / C); for (let u = -1; u <= 1; u++) for (let v = -1; v <= 1; v++) if (have.has(key(i + u, j + v))) return true; return false; };
    // (and without the tiles' edge line of a sheet of paving, left on the slope over the wall)
    const strayed = (a) => cu && isPaint(a) && a.polygons.some((rings) => { const r = rings[0]; let x = 0, z = 0; for (let k = 0; k < r.length; k += 2) { x += r[k]; z += r[k + 1]; } return cuttings.stray(x / (r.length / 2), z / (r.length / 2)); });
    if (tile.areas.some(strayed)) tile = { ...tile, areas: tile.areas.map((a) => (strayed(a) ? { ...a, polygons: a.polygons.filter((rings) => { const r = rings[0]; let x = 0, z = 0; for (let k = 0; k < r.length; k += 2) { x += r[k]; z += r[k + 1]; } return !cuttings.stray(x / (r.length / 2), z / (r.length / 2)); }) } : a)) };
    const { white, yellow } = lines?.(tile.tx, tile.tz, has) ?? (lines ? { white: [], yellow: [] } : cu.paint(has)), more = [];
    if (white.length) more.push({ kind: AREA.MARK_WHITE, code: 0, polygons: white.map((r) => [r]) });
    if (yellow.length) more.push({ kind: AREA.MARK_YELLOW, code: 0, polygons: yellow.map((r) => [r]) });
    if (more.length) tile = { ...tile, areas: [...tile.areas, ...more] };
  }
  // (a building on a street's bench or its bank stands on the ground as graded: its base goes up or down with the
  // lowest ground at its walls, or the fill below a street buried its ground floor)
  if (cuttings) {
    const moved = (b) => {
      if (b.flags & BFLAG.RAISED || b.surfaces?.length) return 0;
      let was = Infinity, now = Infinity, any = false;
      for (const rings of b.polygons) { const r = rings[0]; for (let k = 0; k < r.length; k += 2) { const c = cuttings.level(r[k], r[k + 1]), g = latticeHeight(grid, r[k], r[k + 1], tileSize); if (c !== undefined) any = true; was = Math.min(was, g); now = Math.min(now, c ?? g); } }
      return any && Math.abs(now - was) > 0.1 ? now - was : 0;
    };
    const by = tile.buildings.map(moved);
    if (by.some((d) => d)) tile = { ...tile, buildings: tile.buildings.map((b, i) => (by[i] ? { ...b, base: b.base + by[i] } : b)) };
  }
  const ch = channels?.forTile(tile.tx, tile.tz), cut = ch?.cut ?? null, cutFloor = cu && createDraper({ step: cuttings.fine }, cuttings.corner, tileSize);
  // the terrain's triangles: what the channels leave of what the cuttings leave
  const left = !cu ? cut : (P) => {
    const s = cu.split(P);
    if (!s) return cut ? cut(P) : null;
    if (!cut) return s.out;
    const out = [];
    for (const piece of s.out) out.push(...(cut(piece) ?? [piece]));
    return out;
  };
  return {
    terrain: terrainMesh(grid, tile.tx, tile.tz, tileSize, left, cu && ((P) => {
      const s = cu.split(P), out = [];
      if (s) for (const piece of s.ins) if (piece.graded) for (let k = 1; k + 1 < piece.length; k++)
        cutFloor.triangle(piece[0], piece[k], piece[k + 1], (p, q, r) => out.push([p, q, r].map((v) => {
          // (with the slope of the floor round it, for a bank shaded as one face and not cell by cell)
          const d = cuttings.fine * 0.75, gx = cutFloor.height(v[0] + d, v[1]) - cutFloor.height(v[0] - d, v[1]), gz = cutFloor.height(v[0], v[1] + d) - cutFloor.height(v[0], v[1] - d), l = Math.hypot(gx, 2 * d, gz);
          return [v[0], cutFloor.height(v[0], v[1]), v[1], -gx / l, (2 * d) / l, -gz / l];
        })));
      return out;
    })),
    roads: joinMeshes(joinMeshes(roadMesh(tile.areas.filter((a) => !isPaint(a)), grid, surface, tile.walls, drape, cut, ground, carriage), ch?.segs.length ? channelMesh(ch.segs, grid, tileSize) : null), cu ? cuttingMesh(cu, cuttings, grid, tile.tx, tile.tz, tileSize) : null),
    paint: roadMesh(tile.areas.filter(isPaint), grid, surface, [], drape),
    decals: decalMesh(tile.props, drape),
    buildings: buildingMesh(tile.buildings, tile.tx, tile.tz),
    info: tile.buildings.map((b) => [b.usage, b.storeys, b.height, b.base]),
    props: Float32Array.from(tile.props.flatMap((p) => [p.kind, p.variant, p.rot, p.x, p.z, p.scale])),
    wires: tile.wires,
    signs: tile.signs, // plain objects; the text is drawn on the main thread
    lifts: liftRaster(tile.areas.filter((a) => !isPaint(a)), tile.tx, tile.tz, tileSize, carriage),
  };
}
