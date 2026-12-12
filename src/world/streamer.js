// Keeps the tiles within `radius` of a focus point loaded, nearest first, and drops the ones
// that fall beyond radius + hysteresis. Meshing happens in a small pool of workers.
// With `blockRadius` beyond `radius` (a large area), the buildings out to there are drawn as plain blocks
// (meshing.js blockMesh), a chunk of tiles at a time (k_<x>_<z>.bin); shared.uLoaded, a map of the tiles that
// are in in full, hides the blocks (and the distant ground, far.js) under them.
import * as THREE from 'three';
import { clearLanes } from '../shared/roadway.js';
import { solidsOf } from './collide.js';
import { tileKey } from '../shared/geo.js';
import { meshHeight, settlePads } from '../shared/terrain.js';
import { cutFields } from '../shared/cuttings.js';
import { makeSurface, makeCover } from '../shared/decks.js';
import { SIGN_LOD_DISTANCE } from './signs.js';
import { WET } from './constants.js';
import { shared } from './materials.js';

const WORKERS = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) >> 1));
const MAX_IN_FLIGHT = WORKERS * 2;
const NEAR_EYE = 600; // metres round the camera always streamed in full, however far ahead it looks
// Distance (m) from the eye beyond which a chunk of distant blocks leaves out its small houses, and its middling
// buildings too (meshing.js BLOCK_LOD): within 7 km of the Condado they were 1.4 of 1.7 million triangles
const BLOCK_SMALL = 2500, BLOCK_MID = 4500;
// Distance (m) from the eye within which a tile shows its full-size photo atlas instead of the small one.
const ROOFS_FULL = 600, WALLS_FULL = 900;

// A thing that never moves once built (a tile, its buildings and props; a deck): its matrices set once and left. The
// renderer brings every object's matrix up to date on every render of the scene, four a frame (the lamps' light map,
// the picture, its reflection, its depth), and for the four thousand objects of the tiles round the view that was
// several milliseconds each on an M3. (Children added later, and anything moved, still update; the scene's own matrix
// is left too, main.js, or every world matrix under it is worked out again regardless.)
export function frozen(o) {
  o.updateMatrixWorld(true);
  o.traverse((c) => { c.matrixAutoUpdate = false; });
  return o;
}

function released() { this.array = null; } // (a BufferAttribute's onUpload: its array is on the GPU, the copy here goes)
// A tile's mesh that is only ever drawn lets go of its arrays once they are on the GPU (`keep`: the attributes the
// main thread still reads), and is not tested by a click's ray (main.js picks facades only). Round Hato Rey the
// tiles held 186 MB of copies of what the GPU had; drive.js reads the facades' position, normal and index (the walls
// and roofs it runs into), synth.js their aBldg.
function drawnOnly(mesh, keep = null) {
  const g = mesh.geometry;
  for (const [name, a] of Object.entries(g.attributes)) if (!keep?.includes(name)) a.onUpload(released);
  if (g.index && !keep?.includes('index')) g.index.onUpload(released);
  if (!keep) mesh.raycast = () => {};
  return mesh;
}

function geometry(arrays, attrs) {
  const g = new THREE.BufferGeometry();
  for (const [name, size] of attrs) if (arrays[name]?.length) g.setAttribute(name, new THREE.BufferAttribute(arrays[name], size));
  if (arrays.index) g.setIndex(new THREE.BufferAttribute(arrays.index, 1));
  const b = arrays.bounds; // (from the worker: tileWorker.js bound)
  if (b) {
    g.boundingBox = new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5]));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(b[6], b[7], b[8]), b[9]);
  } else { g.computeBoundingSphere(); g.computeBoundingBox(); }
  return g;
}

export class Streamer {
  constructor(scene, materials, props, signs, { base, radius = 1100, hysteresis = 250, blockRadius = 0 } = {}) {
    this.scene = scene;
    this.materials = materials;
    this.props = props;
    this.signs = signs;
    this.base = base;
    this.radius = radius;
    this.detail = 1; // (the frame-rate governor's detail, main.js: the full trees drawn nearer on a machine that cannot keep up)
    this.hysteresis = hysteresis;
    this.tiles = new Map(); // key -> { state, group, info, ends, tris }
    this.blocks = new Map(); // chunk key -> { state, mesh }: the distant buildings, BLOCK x BLOCK tiles a mesh
    this.blockRadius = blockRadius;
    this.inFlight = 0;
    this.arrived = []; // what the workers have finished and the main thread has not yet taken in
    this.stats = { loaded: 0, buildings: 0, triangles: 0 };
  }

  async init() {
    this.manifest = await (await fetch(`${this.base}/manifest.json`)).json();
    const t = this.manifest.terrain;
    const data = new Float32Array(await (await fetch(`${this.base}/${t.file}`)).arrayBuffer());
    this.grid = { x0: t.x0, z0: t.z0, step: t.step, w: t.w, h: t.h, data };
    const decks = this.manifest.decks ?? [];
    // the rivers and streams in their channels (src/world/channels.js), for the workers to cut into the ground
    const channels = this.manifest.channels ? await fetch(`${this.base}/${this.manifest.channels}`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null;
    this.surface = makeSurface(this.grid, decks);
    this.cover = makeCover(this.grid, decks);
    this.available = new Map(this.manifest.tiles.map((tl) => [tileKey(tl.x, tl.z), tl]));
    // the loaded-tiles map (shared.uLoaded): one texel per tile of the area's extent
    const ext = this.manifest.extent ?? this.manifest.bounds, size = this.manifest.tileSize;
    this.mask = { x0: Math.floor(ext.minX / size), z0: Math.floor(ext.minZ / size), w: Math.ceil(ext.maxX / size) - Math.floor(ext.minX / size), h: Math.ceil(ext.maxZ / size) - Math.floor(ext.minZ / size) };
    const loaded = new THREE.DataTexture(new Uint8Array(this.mask.w * this.mask.h), this.mask.w, this.mask.h, THREE.RedFormat);
    loaded.magFilter = loaded.minFilter = THREE.NearestFilter;
    loaded.needsUpdate = true;
    shared.uLoaded.value = loaded;
    shared.uLoadedRect.value.set(this.mask.x0 * size, this.mask.z0 * size, this.mask.w * size, this.mask.h * size);
    this.workers = Array.from({ length: WORKERS }, () => {
      const w = new Worker(new URL('./tileWorker.js', import.meta.url), { type: 'module' });
      const own = data.slice().buffer; // (each worker's copy, handed over: posted as it was, it was copied again)
      w.postMessage({ type: 'init', decks, channels, tileSize: this.manifest.tileSize, grid: { ...this.grid, data: own } }, [own]);
      w.onmessage = (e) => {
        this.arrived.push(e.data); // (taken in update(), a few at a time)
        // (and with no frames to take them in, the page hidden, after a moment all at once: a city loading in a
        // background tab had stopped at its first eight tiles)
        this.drain ??= setTimeout(() => { this.drain = null; if (performance.now() - (this.updated ?? 0) > 400) while (this.arrived.length) this.onResult(this.arrived.shift()); }, 500);
      };
      return w;
    });
    this.nextWorker = 0;
    return this.manifest;
  }

  // segs: the approaches to the expressway's merges and forks, whose turn arrows the workers leave out (roadway.js
  // mergeApproaches); before the first tile.
  merges(segs) { for (const w of this.workers) w.postMessage({ type: 'merges', segs: segs.buffer.slice(0) }); }
  // segs: the carriageways no paving stands on (src/shared/carriage.js carriageSegs); before the first tile
  carriage(segs) { for (const w of this.workers) w.postMessage({ type: 'carriage', segs: segs.buffer.slice(0) }); }
  // quads: the acceleration lanes' paving and lines (roadway.js accelQuads), paved in the tiles; before the first tile.
  accel(quads) { for (const w of this.workers) w.postMessage({ type: 'accel', pave: quads.pave.buffer.slice(0), line: quads.line.buffer.slice(0) }); }
  // pads: where the decks land on the ground, the ground held level with them (src/shared/terrain.js padField); before
  // the first tile, and before anything stands on the ground
  pads(pads) { const keep = settlePads(this.grid, pads); for (const w of this.workers) w.postMessage({ type: 'pads', pads: keep }); return keep; }

  // items: the lines the tiles left out; medians: the expressway's median barrier (roadway.js extraLines, medianBarriers); before the first tile
  lines(items, medians) { for (const w of this.workers) w.postMessage({ type: 'lines', items, medians, tileSize: this.manifest.tileSize }); }
  // strips: the expressway's cuttings (src/shared/cuttings.js findCuttings): their floor is the ground inside them, here
  // and in the tiles; after the pads, before the first tile
  cuttings(strips) {
    this.cut = strips.length ? cutFields(strips, this.grid, this.manifest.tileSize, 400) : null;
    this.grid.cuts = this.cut?.level ?? null;
    for (const w of this.workers) w.postMessage({ type: 'cuttings', strips, tileSize: this.manifest.tileSize });
  }

  // Terrain height, and the height of whatever one stands on (the terrain, or a bridge deck).
  ground(x, z) { return meshHeight(this.grid, x, z); } // (the terrain as its mesh draws it: src/shared/terrain.js)
  // How high the paving at (x, z) stands over the terrain (a sidewalk, a carriageway, an island), where its tile is
  // loaded; 0 elsewhere
  lift(x, z) {
    const size = this.manifest.tileSize, t = this.tiles.get(tileKey(Math.floor(x / size), Math.floor(z / size)))?.lifts;
    if (!t) return 0;
    const i = Math.floor((x - t.x0) / t.cell), j = Math.floor((z - t.z0) / t.cell);
    return i < 0 || j < 0 || i >= t.n || j >= t.n ? 0 : (t.data[j * t.n + i] & ~WET) / 100;
  }
  // Is (x, z) water no paving crosses (the sea, a lagoon, a river, a pool: meshing.js liftRaster), where its tile is
  // loaded? Beyond the area's extent too (the open sea round it, or the end of the city drawn).
  wet(x, z) {
    const e = this.manifest.extent;
    if (e && (x < e.minX || x > e.maxX || z < e.minZ || z > e.maxZ)) return true;
    const size = this.manifest.tileSize, t = this.tiles.get(tileKey(Math.floor(x / size), Math.floor(z / size)))?.lifts;
    if (!t) return false;
    const i = Math.floor((x - t.x0) / t.cell), j = Math.floor((z - t.z0) / t.cell);
    return i >= 0 && j >= 0 && i < t.n && j < t.n && (t.data[j * t.n + i] & WET) !== 0;
  }

  // focus: the point tiles are streamed around; eye: the camera position, for level of detail.
  update(focus, eye = focus) {
    const size = this.manifest.tileSize;
    this.updated = performance.now();
    // The tiles the workers have finished, taken in a few milliseconds' worth a frame (at least one): taken in as they
    // came, several arriving together held the picture for a tenth of a second, a stutter wherever the view moved on.
    for (let t0 = performance.now(), first = true; this.arrived.length && (first || performance.now() - t0 < 4); first = false) { this.onResult(this.arrived.shift()); this.tookAny = true; }
    for (const [key, t] of this.tiles) {
      if (t.state !== 'ready' || (!t.trees && !t.signs && !t.atlases.length)) continue;
      // Distance from the eye to the nearest point of the tile, so things next to the camera are never the
      // simple versions; a margin on the way out stops a tile flickering at the threshold.
      const tl = this.available.get(key), x0 = tl.x * size, z0 = tl.z * size;
      const dx = Math.max(x0 - eye.x, 0, eye.x - (x0 + size)), dz = Math.max(z0 - eye.z, 0, eye.z - (z0 + size));
      const dy = Math.max(0, eye.y - this.ground(x0 + size / 2, z0 + size / 2) - 25);
      const d = Math.hypot(dx, dy, dz);
      if (t.trees) {
        // a tile full of trees (a wood) keeps its detailed ones closer: thousands of them are too much to draw. And
        // nearer still at the governor's lower steps: a full tree is thousands of triangles (one wooded tile in reach
        // half a million), and on an M3 they kept the picture past a refresh, at 30 a second, at its lowest step. The full
        // trees within 40% of that, the lighter ones (props.js buildTree lite) out to it, the simple ones beyond.
        const limit = this.props.constructor.lodDistance * (t.trees.count > 120 ? 0.6 : 1) * this.detail, tr = t.trees;
        const was = tr.near.visible ? 0 : tr.mid.visible ? 1 : 2;
        const level = d < limit * 0.4 * (was === 0 ? 1.25 : 1) ? 0 : d < limit * (was <= 1 ? 1.25 : 1) ? 1 : 2;
        tr.near.visible = level === 0; tr.mid.visible = level === 1; tr.far.visible = level === 2;
        if (t.trees.lines) t.trees.lines.visible = d < this.props.constructor.wireDistance;
      }
      for (const a of t.atlases) {
        const want = d < a.dist * (a.full || a.loading ? 1.3 : 1);
        if (want && !a.full && !a.loading) {
          a.loading = true;
          this.loadTexture(a.file, (map) => {
            a.loading = false;
            if (this.tiles.get(key) !== t || a.gone) { map.dispose(); a.gone = false; return; }
            a.full = map; a.apply(map);
          });
        } else if (!want && a.loading) a.gone = true;      // arrived too late: drop it on arrival
        else if (want && a.loading) a.gone = false;
        else if (!want && a.full) { if (a.small) a.apply(a.small); a.full.dispose(); a.full = null; }
      }
      if (t.signs) {
        // sign text is drawn into a texture when the tile comes near, and freed when it is far again
        const near = t.signNear ? d < SIGN_LOD_DISTANCE * 1.3 : d < SIGN_LOD_DISTANCE;
        if (near !== t.signNear) { t.signNear = near; t.signs.setNear(near); }
      }
    }
    // (round the focus, and round the eye too: a low view down a long street looks a kilometre ahead, and the
    // ground under the camera was left out, the cars driving on the bare terrain in the foreground)
    const eyeScale = this.radius / Math.min(this.radius, NEAR_EYE);
    const dist = (tl) => {
      const x = (tl.x + 0.5) * size, z = (tl.z + 0.5) * size, fx = x - focus.x, fz = z - focus.z, ex = x - eye.x, ez = z - eye.z;
      return Math.min(Math.sqrt(fx * fx + fz * fz), Math.sqrt(ex * ex + ez * ez) * eyeScale);
    };
    // (the scan of the area's tiles, four and a half thousand of them, for what to load and to drop: when the view has
    // moved 16 m, a tile has come in, or every 20th frame; it was half a millisecond and a third of a megabyte of
    // garbage every frame)
    const moved = !this.scanAt || Math.abs(focus.x - this.scanAt[0]) + Math.abs(focus.z - this.scanAt[1]) + Math.abs(eye.x - this.scanAt[2]) + Math.abs(eye.z - this.scanAt[3]) > 16;
    if (!moved && !this.tookAny && (this.scanFrame = (this.scanFrame ?? 0) + 1) % 20) return;
    this.scanAt = [focus.x, focus.z, eye.x, eye.z]; this.tookAny = false;
    // unload
    this.tiles.forEach((t, key) => { if (t.state === 'ready' && dist(this.available.get(key)) > this.radius + this.hysteresis) this.unload(key); });
    // distant blocks: whole chunks of BLOCK x BLOCK tiles within the block radius (the loaded-tiles map hides
    // the buildings of the tiles that are in in full)
    const chunks = this.blockRadius > this.radius ? this.manifest.blocks?.chunks ?? [] : [], span = (this.manifest.blocks?.size ?? 4) * size;
    const chunkDist = ([cx, cz]) => Math.max(0, Math.hypot((cx + 0.5) * span - focus.x, (cz + 0.5) * span - focus.z) - span * 0.71);
    for (const [key, b] of this.blocks) if (b.state === 'ready' && (!chunks.length || chunkDist(b.chunk) > this.blockRadius + this.hysteresis * 2)) this.unloadBlocks(key);
    // (and how much of each is drawn: the small houses not beyond BLOCK_SMALL from the eye, the middling buildings not
    // beyond BLOCK_MID, times the governor's detail; meshing.js blockMesh puts them last in the index)
    for (const b of this.blocks.values()) {
      if (!b.cuts) continue;
      const [cx, cz] = b.chunk, h = Math.max(0, Math.hypot((cx + 0.5) * span - eye.x, (cz + 0.5) * span - eye.z) - span * 0.71);
      const d = Math.hypot(h, eye.y) / this.detail, was = b.mesh.geometry.drawRange.count;
      const count = d > BLOCK_MID * (was <= b.cuts[0] ? 0.9 : 1) ? b.cuts[0] : d > BLOCK_SMALL * (was <= b.cuts[1] ? 0.9 : 1) ? b.cuts[1] : Infinity;
      if (count !== was) b.mesh.geometry.setDrawRange(0, count);
    }
    // load, nearest first: full tiles, then (with what is left of the workers) the distant blocks
    if (this.inFlight >= MAX_IN_FLIGHT) return;
    const wanted = [];
    this.available.forEach((tl, key) => {
      if (this.tiles.has(key)) return;
      const d = dist(tl);
      if (d <= this.radius) wanted.push([d, key, tl]);
    });
    // (nearest first, and those in front of the eye before those behind it: this.look, the way it looks)
    const [lx, lz] = this.look ?? [0, 0];
    for (const w of wanted) { const tl = w[2], vx = (tl.x + 0.5) * size - focus.x, vz = (tl.z + 0.5) * size - focus.z; w[0] *= 1 - 0.35 * ((vx * lx + vz * lz) / (Math.hypot(vx, vz) || 1)); }
    wanted.sort((a, b) => a[0] - b[0]);
    const url = (file) => new URL(`${this.base}/${file}`, location.href).href;
    this.backlog = wanted.length; // (not asked for yet: pending counts them)
    for (const [, key, tl] of wanted) {
      if (this.inFlight >= MAX_IN_FLIGHT) break;
      this.backlog--;
      this.tiles.set(key, { state: 'loading' });
      this.inFlight++;
      const w = this.workers[this.nextWorker++ % this.workers.length];
      w.postMessage({ type: 'tile', key, url: url(tl.file), meshUrl: tl.mesh && url(tl.mesh), tileSize: size });
    }
    if (!chunks.length || this.inFlight >= MAX_IN_FLIGHT) return;
    const far = chunks.filter((c) => !this.blocks.has(c[2]) && chunkDist(c) <= this.blockRadius).map((c) => [chunkDist(c), c]).sort((a, b) => a[0] - b[0]);
    this.backlog += far.length;
    for (const [, c] of far) {
      if (this.inFlight >= MAX_IN_FLIGHT) break;
      this.backlog--;
      this.blocks.set(c[2], { state: 'loading', mesh: null, chunk: c });
      this.inFlight++;
      this.workers[this.nextWorker++ % this.workers.length].postMessage({ type: 'blocks', key: c[2], url: url(c[2]) });
    }
  }

  onBlocks(msg) {
    const b = this.blocks.get(msg.key);
    if (msg.type === 'blocks-error') { if (b) b.state = 'failed'; return; }
    if (!b) return; // dropped while in flight
    b.state = 'ready';
    if (!msg.mesh.position.length) return;
    const geo = geometry(msg.mesh, [['position', 3], ['normal', 3], ['color', 3], ['aTile', 2]]);
    // The distant blocks are only ever drawn, so their arrays are let go once they are on the GPU (round Hato Rey
    // 280 MB of the page's heap held a copy of what the GPU already had), and a click's ray goes through them (it
    // looks for facades: before, it also tested each of the blocks' millions of triangles).
    for (const a of [...Object.values(geo.attributes), geo.index]) a.onUpload(released);
    b.mesh = new THREE.Mesh(geo, this.materials.blocks);
    b.cuts = msg.mesh.cuts;
    b.mesh.raycast = () => {};
    b.mesh.name = `blocks ${msg.key}`;
    this.scene.add(frozen(b.mesh));
    this.coverBlocks(b);
  }
  // A chunk of distant blocks every tile of which is in in full is not drawn at all. The loaded-tiles map hides the
  // blocks under the tiles that are in, but a pixel at a time: their triangles were still drawn and thrown away, the
  // chunks round the view among the densest of the city.
  coverBlocks(b) {
    if (!b?.mesh) return;
    const B = this.manifest.blocks?.size ?? 4, [cx, cz] = b.chunk;
    let covered = true;
    for (let x = cx * B; x < cx * B + B && covered; x++) for (let z = cz * B; z < cz * B + B; z++) {
      const key = tileKey(x, z);
      if (this.available.has(key) && this.tiles.get(key)?.state !== 'ready') { covered = false; break; }
    }
    b.mesh.visible = !covered;
  }

  unloadBlocks(key) {
    const b = this.blocks.get(key);
    if (b.mesh) { this.scene.remove(b.mesh); b.mesh.geometry.dispose(); }
    this.blocks.delete(key);
  }

  onResult(msg) {
    this.inFlight--;
    if (msg.type === 'blocks' || msg.type === 'blocks-error') { this.onBlocks(msg); return; }
    const t = this.tiles.get(msg.key);
    // a tile that cannot be read stays marked as failed: asking for it again every frame would only repeat the error
    if (msg.type === 'error') { console.warn(`tile ${msg.key}: ${msg.message}`); if (t) t.state = 'failed'; return; }
    if (!t) return; // unloaded while in flight
    const { terrain, roads, paint, decals, buildings, info, signs: signList, models } = msg.mesh;
    let { props, wires } = msg.mesh;
    // nothing standing within reach of a car in a lane (src/shared/roadway.js: the worker has left out what stands
    // on the paved carriageway; this is the lanes the traffic keeps to, wherever they run)
    if ((this.laneDepth || this.under) && props.length) ({ props, wires } = clearLanes(props, wires, this.laneDepth ?? (() => -100), this.under));
    const group = new THREE.Group();
    group.name = `tile ${msg.key}`;
    group.userData.solids = solidsOf(props); // (what a car or a walker runs into: collide.js)
    t.lifts = msg.mesh.lifts; // (how high the paving stands: lift())
    const atlases = [];

    const ground = drawnOnly(new THREE.Mesh(geometry(terrain, [['position', 3], ['normal', 3]]), this.materials.terrain));
    ground.receiveShadow = true;
    group.add(ground);

    if (roads.position.length) {
      const m = drawnOnly(new THREE.Mesh(geometry(roads, [['position', 3], ['normal', 3], ['color', 3], ['aLayer', 1]]), this.materials.road));
      m.receiveShadow = true;
      group.add(m);
    }
    if (paint.position.length) {
      const m = drawnOnly(new THREE.Mesh(geometry(paint, [['position', 3], ['normal', 3], ['color', 3], ['aLayer', 1]]), this.materials.paint));
      m.receiveShadow = true;
      group.add(m);
    }
    if (decals.position.length) {
      const m = drawnOnly(new THREE.Mesh(geometry(decals, [['position', 3], ['normal', 3], ['uv', 2]]), this.props.mats.decal));
      m.receiveShadow = true;
      m.renderOrder = 2;
      group.add(m);
    }
    let trees = null;
    if (props.length || wires.length) {
      trees = this.props.build(props, wires, this.surface);
      trees.near.visible = trees.mid.visible = false; // update() picks the level of detail on the next frame
      group.add(trees.group);
    }
    let signs = null;
    if (signList.length) {
      signs = this.signs.build(signList);
      group.add(signs.group);
    }
    if (buildings.position.length) {
      const walls = this.available.get(msg.key).walls;
      const m = new THREE.Mesh(
        geometry(buildings, [['position', 3], ['normal', 3], ['color', 3], ['aFacade', 4], ['aBldg', 4], ['aPhoto', 2]]),
        walls ? this.materials.facadeFor() : this.materials.facade,
      );
      if (walls) { // the tile's wall photos, blended in by the facade shader with distance
        group.userData.own = [m.material]; // (kept off the mesh: its userData is the picking record)
        atlases.push(this.atlas(msg.key, t, walls, WALLS_FULL, (map) => { m.material.userData.photo.value = map; m.material.userData.photoOn.value = 1; }));
      }
      drawnOnly(m, ['position', 'normal', 'index', 'aBldg']);
      m.castShadow = true;
      m.receiveShadow = true;
      m.userData = { tile: msg.key, info, ends: buildings.ends, facade: true };
      group.add(m);
      const d = buildings.details;
      if (d?.position.length) { // what stands on the roofs (meshing.js): left out at a distance with the other small things (main.js)
        const r = drawnOnly(new THREE.Mesh(geometry(d, [['position', 3], ['normal', 3], ['color', 3], ['aFacade', 4], ['aBldg', 4], ['aPhoto', 2]]), m.material)); // (a click picks the building under it)
        r.castShadow = r.receiveShadow = true;
        r.userData.roofs = true;
        group.add(r);
      }
    }
    if (models) { // a tile's static models (bridges, street furniture, trees), where the compiler wrote any
      const m = drawnOnly(new THREE.Mesh(geometry(models, [['position', 3], ['normal', 3], ['color', 3]]), this.materials.models));
      m.castShadow = m.receiveShadow = true;
      group.add(m);
    }
    if (buildings.photo.position.length) { // LOD2 roofs under their aerial photo (the tile's atlas)
      // plain grey until the photo has arrived
      const m = new THREE.Mesh(geometry(buildings.photo, [['position', 3], ['normal', 3], ['uv', 2]]), new THREE.MeshStandardMaterial({ color: 0x777776, roughness: 0.9, metalness: 0 }));
      m.castShadow = m.receiveShadow = true;
      m.material.onBeforeCompile = (shader) => { shader.uniforms.uLampOn = { value: 0 }; shader.uniforms.uLampMap = shared.uLampMap; }; // (no lamp light up here: see lamplight.js)
      m.userData.own = [m.material]; // freed with the tile
      atlases.push(this.atlas(msg.key, t, this.available.get(msg.key).atlas, ROOFS_FULL, (map) => {
        const first = !m.material.map;
        m.material.map = map; m.material.color.set(0xffffff);
        if (first) m.material.needsUpdate = true;
      }));
      group.add(m);
    }
    const tris = terrain.index.length / 3 + (roads.index ? roads.index.length : roads.position.length / 3) / 3 + buildings.triangles;
    Object.assign(t, { state: 'ready', group, trees, signs, atlases, signNear: false, buildings: info.length, tris });
    this.scene.add(frozen(group));
    const tl = this.available.get(msg.key);
    this.setLoaded(tl.x, tl.z, true);
    this.stats.loaded++; this.stats.buildings += info.length; this.stats.triangles += tris;
  }

  // A photo atlas of a tile: its small version is loaded now and stays; update() swaps the full one in
  // while the eye is within `dist` of the tile. apply(map) puts a texture on the material.
  atlas(key, t, file, dist, apply) {
    const a = { file, dist, apply, small: null, full: null, loading: false };
    this.loadTexture(file.replace(/\.jpg$/, '_s.jpg'), (map) => {
      if (this.tiles.get(key) !== t) { map.dispose(); return; } // unloaded meanwhile
      a.small = map;
      if (!a.full) apply(map);
    });
    return a;
  }

  loadTexture(file, done) {
    new THREE.TextureLoader().load(`${this.base}/${file}`, (map) => {
      map.colorSpace = THREE.SRGBColorSpace;
      map.anisotropy = 4;
      done(map);
    });
  }

  unload(key) {
    const t = this.tiles.get(key);
    for (const a of t.atlases ?? []) { a.small?.dispose(); a.full?.dispose(); }
    this.scene.remove(t.group);
    t.signs?.dispose();
    // prop models are shared between tiles; only per-tile geometry is freed
    t.group.traverse((o) => { if (o.isInstancedMesh) o.dispose(); else if (!o.isGroup) o.geometry?.dispose(); o.userData.own?.forEach((r) => r.dispose()); });
    this.tiles.delete(key);
    this.stats.loaded--; this.stats.buildings -= t.buildings; this.stats.triangles -= t.tris;
    const tl = this.available.get(key);
    this.setLoaded(tl.x, tl.z, false);
  }

  setLoaded(tx, tz, on) {
    const i = tx - this.mask.x0, j = tz - this.mask.z0, tex = shared.uLoaded.value;
    if (i < 0 || j < 0 || i >= this.mask.w || j >= this.mask.h) return;
    tex.image.data[j * this.mask.w + i] = on ? 255 : 0;
    tex.needsUpdate = true;
    // (and the distant blocks of its chunk: drawn, or all under tiles in full)
    const B = this.manifest.blocks?.size ?? 4, cx = Math.floor(tx / B), cz = Math.floor(tz / B);
    for (const b of this.blocks.values()) if (b.chunk[0] === cx && b.chunk[1] === cz) this.coverBlocks(b);
  }

  // Building under a raycast hit on a facade mesh: { usage, storeys, height, base, tile, index } (index: in the tile).
  buildingAt(hit) {
    const { info, ends, tile } = hit.object.userData ?? {};
    if (!info || !hit.face) return null;
    const v = hit.face.a;
    let lo = 0, hi = ends.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid] > v) hi = mid; else lo = mid + 1; }
    const [usage, storeys, height, base] = info[lo];
    return { usage, storeys, height, base, tile, index: lo };
  }

  // The same for a building of a loaded tile by its index, or null while the tile is not loaded.
  buildingIn(key, index) {
    let found = null;
    this.tiles.get(key)?.group?.traverse((o) => { if (o.userData.facade && o.userData.info?.[index]) found = o.userData.info[index]; });
    if (!found) return null;
    const [usage, storeys, height, base] = found;
    return { usage, storeys, height, base, tile: key, index };
  }

  // The ids of a tile's buildings, in tile order: [{ gers, osm }] (the compiler's t_x_z.ids; null when the area has
  // none). Fetched on first use, then kept.
  idsOf(key) {
    this.ids ??= new Map();
    if (!this.ids.has(key)) {
      const file = this.available.get(key)?.ids;
      this.ids.set(key, !file ? Promise.resolve(null) : fetch(`${this.base}/${file}`).then((r) => (r.ok ? r.text() : null)).then((t) => t && t.split('\n').map((l) => {
        const [gers, osm] = l.split(',');
        return { gers: gers || null, osm: osm || null };
      })).catch(() => null));
    }
    return this.ids.get(key);
  }

  // The tile key and index of the building with this GERS id in the tile holding (x, z) or a neighbour of it.
  async findGers(gers, x, z) {
    const size = this.manifest.tileSize, tx = Math.floor(x / size), tz = Math.floor(z / size);
    for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
      const key = tileKey(tx + dx, tz + dz), ids = await this.idsOf(key);
      const index = ids?.findIndex((r) => r.gers === gers) ?? -1;
      if (index >= 0) return { key, index };
    }
    return null;
  }

  // tiles and blocks on their way, and those wanted but not yet asked for (as of the last update)
  get pending() { return this.inFlight + (this.backlog ?? 0); }
}
