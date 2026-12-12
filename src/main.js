// Procedural San Juan client: streams the compiled city and renders it. Free camera for now; the car comes next.
//
// URL parameters: ?area=condado (default: sanjuan)  ?time=18.5 (San Juan hour; default: now; the simulated morning if there is one)  ?sim=0  ?scenario=apagon  ?rate=60  ?night=1  ?cam=x,z,distance,azimuthDeg,elevationDeg  ?radius=3000  ?traffic=0  ?ortho=0  ?clouds=0.25 (on, with that cover)  ?birds=150  ?cars=600
//                 ?ll=lat,lon[,distance,azimuthDeg,elevationDeg] (a place instead of ?cam; skips the opening)  ?sea=1.5 (the sea raised to that level, metres)  ?from=garita (a way back)
import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import GUI from 'lil-gui';
import { makeProjection } from './shared/geo.js';
import { NO_ADS } from './shared/places.js';
import { createMaterials, shared } from './world/materials.js';
import { loadTextures } from './world/textures.js';
import { Streamer, frozen } from './world/streamer.js';
import { chunked } from './world/chunks.js';
import { Props } from './world/props.js';
import { Signs } from './world/signs.js';
import { buildRailways } from './world/rails.js';
import { buildFlyovers, overDecks, landDecks, deckPads, structureEdges } from './world/flyovers.js';
import { DrawnDecks, mergeDecks } from './world/roadlevel.js';
import { PROP } from './shared/tileformat.js';
import { Traffic, MAX_CARS } from './world/traffic.js';
import { correctProfiles } from './shared/profile.js';
import { findCuttings } from './shared/cuttings.js';
import { laneDepth, mergeApproaches, accelLanes, accelQuads, accelLookup, accelCarriage, highwayLookup, medianBarriers, barrierLookup, extraLines } from './shared/roadway.js';
import { Collider, vehicleCapsule } from './world/collide.js';
import { SimTraffic } from './world/simtraffic.js';
import { Driver, placeOnRoad, Overhead } from './world/drive.js';
import { carriageSegs } from './shared/carriage.js';
import { Walker, Cyclist, Flyer } from './world/player.js';
import { People } from './world/people.js';
import { Hud } from './hud.js';
import { SimSignals } from './world/simsignals.js';
import { Experience } from './experience.js';
import { SpeedMap } from './world/speedmap.js';
import { Ferries } from './world/ferries.js';
import { buildStructures } from './world/structures.js';
import { loadOrtho } from './world/ortho.js';
import { buildSurroundings } from './world/far.js';
import { buildShore } from './world/water.js';
import { buildNightRoads } from './world/nightroads.js';
import { renderSources } from './sources.js';
import { Environment, installShadowFade } from './world/environment.js';
import { Atmosphere } from './world/atmosphere.js';
import { createBirds, MAX_BIRDS } from './world/birds.js';
import { LampLight, installLampLight } from './world/lamplight.js';
import { parseLatLon, parseSeaLevel, parseGers, garitaLink } from './shared/twin.js';

installLampLight(); // (before any material is compiled)
installShadowFade();

const params = new URLSearchParams(location.search);
// (Old San Juan was an area of its own, around the same origin: its links, views included, open in the municipality)
const ALIASES = { viejosanjuan: 'sanjuan' };
const AREA = ALIASES[params.get('area')] ?? params.get('area') ?? 'sanjuan';
// A place by its coordinates (Garita's street-view links): ?ll=lat,lon opens the view on it, and a link with a place
// in it goes straight there, past the opening (?xp=1 keeps it).
const LL = parseLatLon(params.get('ll'));
const FROM_GARITA = params.get('from') === 'garita';
const BLD = parseGers(params.get('bld')); // the building Garita had selected (its GERS id), found near ?ll=

// The loading screen (index.html): the city's name, a bar and what is being done.
const loader = {
  el: document.getElementById('loader'),
  show(city, step = '') { this.el.classList.remove('done'); if (city) this.el.querySelector('.city').textContent = city; this.set(0, step); },
  set(fraction, step) { this.el.querySelector('.fill').style.width = `${Math.round(fraction * 100)}%`; if (step != null) this.el.querySelector('.step').textContent = step; },
  hide() { this.el.classList.add('done'); },
};
loader.show(null, 'textures'); // (index.html has already written the city's name)
const USAGE = {
  401: 'office', 402: 'commercial', 403: 'hotel', 404: 'commercial complex', 411: 'house', 412: 'apartments',
  413: 'house + shop', 414: 'shops + homes', 415: 'house + workshop', 421: 'government', 422: 'school / hospital / church / culture',
  431: 'transport / warehouse', 441: 'industrial', 452: 'utility', 454: 'fortification / other', 461: 'unknown',
};

// ---------------------------------------------------------------- renderer, scene, camera
// (no multisampled canvas: the scene is drawn into the composer's buffers, and the canvas takes one triangle with the
// finished picture on it. The edges are smoothed in the last pass: atmosphere.js.)
const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5)); // (the frame-rate governor sets it from here on)
// which graphics card the browser gave the page (a Windows browser may hand a laptop's or a workstation's page to the
// integrated one, or draw in software over a remote desktop: the city is then slow whatever the machine): shown in
// the readout (G) and the ?perf box, so a screenshot of a slow page says what drew it
// (?gpu=<name>: the page behaves as if that card had drawn it, to see the lean start and the notice on any machine)
const GPU = params.get('gpu') ?? (() => { try { const gl = renderer.getContext(), x = gl.getExtension('WEBGL_debug_renderer_info'); return String(gl.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : gl.RENDERER)).replace(/^ANGLE \((.*)\)$/, '$1'); } catch { return 'unknown'; } })();
const SOFTWARE = /swiftshader|basic render|llvmpipe|software/i.test(GPU);
// (the graphics built into the processor, a tenth of a laptop's own card: the city starts lean on it, and says so)
const INTEGRATED = SOFTWARE || /Intel\(R\) (U?HD|Iris|Arc\(TM\) Graphics|Graphics)|Radeon\(TM\) (Vega|\d+M? )?Graphics|AMD Radeon Graphics/i.test(GPU);
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
renderer.info.autoReset = false; // the composer renders several passes; count the whole frame
// A WebGL context the browser takes back (Safari does, short of GPU memory): from then on nothing is drawn, and the
// page went on under its last picture, the clock, the car and the HUD all running, with nothing to say so. Where you
// were is kept and the page loads again there, past the title; a second loss within two minutes waits for a click.
const LOST = 'procedural-sanjuan:lost', RESUME = 'procedural-sanjuan:resume';
let contextGone = false;
renderer.domElement.addEventListener('webglcontextlost', () => {
  if (contextGone) return;
  contextGone = true;
  console.warn('WebGL context lost: reloading where you were');
  let last = 0;
  try { savePlace(); last = Number(sessionStorage.getItem(LOST)) || 0; sessionStorage.setItem(LOST, String(Date.now())); sessionStorage.setItem(RESUME, '1'); } catch { /* storage unavailable, or lost before the place exists */ }
  const box = document.createElement('div'), again = Date.now() - last < 120000;
  Object.assign(box.style, { position: 'fixed', inset: '0', display: 'grid', placeItems: 'center', zIndex: 100001, background: 'rgba(6,10,18,0.72)', color: '#fff', font: '15px/1.45 system-ui,sans-serif', textAlign: 'center' });
  box.innerHTML = `<div style="max-width:420px;padding:24px 28px;border-radius:14px;background:rgba(20,26,38,0.92)"><b>La vista se detuvo</b><br>
    El navegador retiró el contexto WebGL (casi siempre por falta de memoria gráfica).<br><span style="opacity:.7">The browser took the WebGL context back.</span><br>
    <button style="margin-top:14px;padding:8px 18px;border:0;border-radius:8px;background:#ff6a3d;color:#fff;font:inherit;cursor:pointer">${again ? 'Recargar aquí' : 'Recargando…'}</button></div>`;
  box.querySelector('button').addEventListener('click', () => location.reload());
  document.body.append(box);
  if (!again) setTimeout(() => location.reload(), 1500);
});
// (PCF, filtered: three r18x has no PCFSoftShadowMap, and swaps it for this the first time the map is drawn, after
// the night's materials were compiled for the old one: their shadow samplers then meet a depth texture of the
// other kind, and from a night set straight to day nothing lit was drawn at all)
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.shadowMap.autoUpdate = false; // (redrawn when needed: see the frame loop)
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
// (the scene itself never moves: left to update its own matrix, it marked itself changed on every render, four a frame,
// and three then worked out the world matrix of every object in it again, the frozen tiles' thousands too: streamer.js
// frozen. Now only what moves, or is new, is worked out.)
scene.matrixAutoUpdate = false;
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight || 1, 1, 60000); // (a page opened without a size: fitView below)
const controls = new MapControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.12;
controls.maxPolarAngle = THREE.MathUtils.degToRad(88);
controls.minDistance = 8;
controls.maxDistance = 3500;
controls.enableZoom = false; // the wheel is handled below, with inertia

const env = new Environment(scene, renderer);
// Time of day, as San Juan's clock (Atlantic Standard Time all year, AST = UTC - 4 h): the real time, or an hour set by hand.
const clockTime = {
  live: params.get('time') == null && params.get('night') !== '1',
  hour: params.get('time') != null ? Number(params.get('time')) : params.get('night') === '1' ? 22 : 12,
  // a San Juan date to keep to instead of today's (its midnight, ms): the opening's morning (experience.js)
  day: null,
  // the moment on today's San Juan date (or `day`) at which its clock shows `hour`
  date() {
    const AST = -4 * 3600e3, now = Date.now();
    if (this.live) { const t = new Date(now + AST); this.hour = t.getUTCHours() + t.getUTCMinutes() / 60 + t.getUTCSeconds() / 3600; return new Date(now); }
    const midnight = this.day ?? Math.floor((now + AST) / 864e5) * 864e5 - AST;
    return new Date(midnight + this.hour * 3600e3);
  },
  // the hour and the minute on their own, for the panel; setting either stops the live clock
  get h() { return Math.floor(this.hour) % 24; },
  set h(v) { this.live = false; this.hour = v + this.m / 60; },
  get m() { return Math.floor((this.hour % 1) * 60 + 1e-6); },
  set m(v) { this.live = false; this.hour = this.h + v / 60; },
  label() { const h = this.h, m = this.m; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`; },
  // how fast a set hour runs on: 0 stands still, 1 is real time, 60 a minute a second
  rate: Number(params.get('rate') ?? 0),
  tick(dt) { if (!this.live && this.rate) this.hour = (this.hour + (dt * this.rate) / 3600 + 24) % 24; },
};

// (the textures and the area's manifest and terrain fetched together: one after the other, each waited on the other)
const textures = loadTextures(renderer);
const props = new Props();
const signs = new Signs();
const streamer = new Streamer(scene, null, props, signs, { base: `tiles/${AREA}`, radius: Number(params.get('radius')) || 1e5 });
let baseRadius = 1e5; // (the area's streaming radius, before the governor's reach)
// The sun's shadow map drawn with the trees' lighter shapes (props.js shadowAs: a full tree as its lighter one, a
// lighter one as its simple crown), swapped in for its redraw and back: three draws into it what the picture's camera
// sees, as it is, and has no way to draw one thing for the shadow and another for the picture.
{
  const sm = renderer.shadowMap, render = sm.render.bind(sm), kept = [];
  sm.render = (lights, scn, cam) => {
    if (!sm.autoUpdate && !sm.needsUpdate) return render(lights, scn, cam);
    for (const t of streamer.tiles.values()) {
      for (const g of [t.trees?.near, t.trees?.mid]) {
        if (!g?.visible) continue;
        for (const m of g.children) {
          const s = m.userData.shadowAs;
          if (!s) continue;
          kept.push(m, m.geometry, m.material, m.castShadow);
          if (s[0]) { m.geometry = s[0]; if (s[1]) m.material = s[1]; } else m.castShadow = false;
        }
      }
    }
    try { render(lights, scn, cam); } finally {
      for (let i = 0; i < kept.length; i += 4) { const m = kept[i]; m.geometry = kept[i + 1]; m.material = kept[i + 2]; m.castShadow = kept[i + 3]; }
      kept.length = 0;
    }
  };
}
const VIEW_RADIUS = 1000; // metres: full tiles around the focus, when the whole city is not loaded at once
loader.set(0.08, 'terrain');
const [manifest, materials] = await Promise.all([streamer.init(), textures.then(createMaterials)]);
streamer.materials = materials;
// (and what start-up waits on later, asked for now: the simulated morning and its lights, speeds and ferries, and
// the structures, each a file of its own that was fetched only when the step before it was done)
const SIM_BASE = `tiles/${AREA}/sim/${params.get('scenario') || 'morning'}`, WANT_SIM = params.get('sim') !== '0';
const early = {
  structures: manifest.structures ? fetch(`tiles/${AREA}/${manifest.structures}`).then((r) => r.json()) : null,
  signals: WANT_SIM ? fetch(`${SIM_BASE}/signals.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null,
  speeds: WANT_SIM ? fetch(`${SIM_BASE}/speeds.bin`).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : null,
  ferries: WANT_SIM ? fetch(`tiles/${AREA}/sim/ferries.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null) : null,
};
early.structures?.catch(() => {}); // (an error is reported where it is awaited)
// A large area (the whole municipality) streams: full detail around the view, plain blocks out to 7 km, the
// photo-draped ground beyond (far.js). It is never loaded whole.
const LARGE = manifest.stream != null || manifest.tiles.length > 600;
if (LARGE) {
  streamer.radius = Number(params.get('radius')) || manifest.stream || VIEW_RADIUS;
  baseRadius = streamer.radius;
  streamer.blockRadius = manifest.blockRadius ?? 7000;
  controls.maxDistance = 9000;
}
loader.set(0.14, 'railways and roads');
const proj = makeProjection(manifest.origin.lon, manifest.origin.lat);
{ // (no billboards or LED screens in the colonial city: Old San Juan, west of Puerta de Tierra)
  const [x0, z1] = proj.project(NO_ADS.west, NO_ADS.south), [x1, z0] = proj.project(NO_ADS.east, NO_ADS.north);
  signs.noAds = (x, z) => x >= x0 && x <= x1 && z >= z0 && z <= z1;
}
// A raised sea (?sea=, Garita's sea-level scenario): the sea's surface at that height, over everything lower. It is
// Garita's bathtub, not a flood model: ground below the level is under water whether or not the sea can reach it.
const FLOOD = parseSeaLevel(params.get('sea'), manifest.sea ?? 0);
// Beyond the area: the rest of the island (far.js) over the sea, out to the haze of the horizon; without the
// surroundings, plain ground in the grey of the area's own unbuilt land unless the area has a coast.
{
  const b = manifest.bounds, coastal = manifest.sea != null || manifest.far != null;
  const plain = new THREE.Mesh(new THREE.CircleGeometry(50000, 256).rotateX(-Math.PI / 2), coastal || FLOOD != null ? materials.sea
    : new THREE.MeshStandardMaterial({ color: 0x8a8a86, roughness: 0.95, metalness: 0 }));
  plain.position.set((b.minX + b.maxX) / 2, FLOOD ?? (coastal ? (manifest.sea ?? 0) - 0.15 : manifest.terrain.min - 1), (b.minZ + b.maxZ) / 2); // just under the sea in the tiles, or the lowest ground
  plain.receiveShadow = true;
  plain.name = 'plain';
  scene.add(plain);
}
// the ground of the tiles not loaded, and of the island around the area (far.js)
// (cut in pieces: whole, the island's mesh was drawn wherever the camera looked; chunks.js)
buildSurroundings(`tiles/${AREA}`, `ortho/${AREA}/far`, manifest, proj).then((far) => far && scene.add(frozen(chunked(far, { max: 20000 }))));
const DECK_CELL = 512; // metres: the squares the deck lamps are built in (below)
let deckLightCells = []; // (their groups, culled with the tiles' small things: cullSmall)
// how far the sea lies from the land, for its shallows and its surf (water.js)
// (with the sea raised, its shore is where the ground meets the new level: the shallows and the surf follow it inland)
buildShore(streamer.grid, FLOOD != null ? { ...manifest, sea: FLOOD } : manifest, `tiles/${AREA}`).catch((e) => console.warn('shore:', e.message));
const birds = createBirds(manifest.bounds, streamer.ground(0, 0));
if (params.get('birds') != null) birds.geometry.instanceCount = Math.min(MAX_BIRDS, Number(params.get('birds')) || 0);
scene.add(birds);
const lampLight = new LampLight(renderer);
// post-processing: ambient occlusion, sky, aerial perspective, volumetric clouds, bloom, tone mapping
const atmosphere = new Atmosphere(renderer, scene, camera, manifest.origin, manifest.bounds);
env.sky.visible = false; // the atmosphere draws the sky (the environment map keeps its own)
const ao = atmosphere.ao;
if (params.get('reflect') === '0') atmosphere.reflect = false;
if (Number(params.get('clouds')) > 0) { atmosphere.coverage = Number(params.get('clouds')); atmosphere.cloudsOn = true; }
let orthoLoaded = false, orthoWanted = true; // (the photo fills in when the tiles arrive; the panel may have switched it off by then)
if (params.get('ortho') !== '0') loadOrtho(`ortho/${AREA}`, proj, manifest.extent ?? manifest.bounds, renderer).then((ok) => { orthoLoaded = ok; shared.uOrthoOn.value = ok && orthoWanted ? 1 : 0; });
const [roads, rails, lanes] = await Promise.all([
  fetch(`tiles/${AREA}/${manifest.roads}`).then((r) => r.json()),
  manifest.rails ? fetch(`tiles/${AREA}/${manifest.rails}`).then((r) => (r.ok ? r.json() : [])).catch(() => []) : [],
  // (the expressway's painted lanes, measured from the tiles: tools/pipeline/lanetable.mjs; simtraffic.js relane)
  fetch(`tiles/${AREA}/lanes.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
]);
roads.lanes = lanes;
// the acceleration lanes where ramps join the expressway (src/shared/roadway.js, on the roads as compiled: the
// simulation's network has them in the same places, tools/sim/network.mjs): paved in the tiles, driven by the cars
const accelList = accelLanes(roads, lanes?.edges ?? null), accel = accelQuads(accelList);
// (the expressway's height without the humps the elevation model's overpass ridges put in it, and the bridges that
// cross no road or railway flush with their roads: src/shared/profile.js)
correctProfiles(roads, (x, z) => streamer.ground(x, z), rails);
landDecks(roads, (x, z) => streamer.ground(x, z)); // (decks flush with the streets they meet: world/flyovers.js)
mergeDecks(roads, (x, z) => streamer.ground(x, z)); // (a ramp at the expressway's level where their decks overlap: world/roadlevel.js)
streamer.pads(deckPads(roads, (x, z) => streamer.ground(x, z))); // (and the ground level with a deck where it lands on it)
// (the expressway in its cuttings: a floor at the road's level between walls, where the 10 m ground has a bowl: src/shared/cuttings.js)
{ const t0 = performance.now(); const strips = params.has('nocut') ? [] : findCuttings(roads, (x, z) => streamer.ground(x, z), structureEdges(roads.edges, (x, z) => streamer.ground(x, z)), manifest.decks ?? [], !params.has('nobench')); streamer.cuttings(strips); if (params.has('perf')) console.warn('cuttings', strips.length, 'strips', strips.reduce((s, st) => s + st.pts.length / 9, 0) * 4 / 1000, 'km', Math.round(performance.now() - t0), 'ms'); }
// the decks as the flyovers draw them, for what drives on them (world/roadlevel.js)
// (the expressway's median barrier, and its and its ramps' lines where the tiles painted none: src/shared/roadway.js)
const builtEdges = structureEdges(roads.edges, (x, z) => streamer.ground(x, z)), medians = params.has('nomedian') ? new Float32Array(0) : medianBarriers(roads, builtEdges);
streamer.lines(params.has('nolines') ? [] : extraLines(roads, builtEdges), medians);
const drawnDecks = new DrawnDecks(roads, (x, z) => streamer.ground(x, z));
streamer.merges(mergeApproaches(roads)); // (no turn arrows on the expressway where it merges or forks)
{ // (no median's paving across a road it meets: src/shared/carriage.js; nor a sidewalk under an acceleration lane)
  const a = carriageSegs(roads), b = accelCarriage(accelList), segs = new Float32Array(a.length + b.length);
  segs.set(a); segs.set(b, a.length); streamer.carriage(segs);
}
streamer.accel(accel); drawnDecks.ground.accel = accelLookup(accel.pave); // (and the acceleration lanes paved, and stood on)
streamer.laneDepth = laneDepth(roads); // (the tiles' props clear of the lanes cars drive: src/shared/roadway.js; the piers too)
const railways = await buildRailways(rails, (x, z) => streamer.ground(x, z), streamer.cover, streamer.laneDepth);
// (the city-wide meshes in a few pieces, so that what is out of view, the shadow map's above all, is not drawn:
// world/chunks.js; the trains move)
for (const c of [...railways.children]) if (c !== railways.userData.trains.group) chunked(c);
scene.add(railways);
{
  const flyovers = chunked(await buildFlyovers(roads, (x, z) => streamer.ground(x, z), streamer.laneDepth, { road: materials.deck, paint: materials.deckPaint }, drawnDecks));
  scene.add(frozen(flyovers));
  streamer.under = overDecks(flyovers.userData.footprints, PROP); // (nothing on the ground standing up through a deck)
  // (the street lights on the decks: flyovers.js; the tiles light the roads up to them)
  const lights = flyovers.userData.lights, rows = new Float32Array(lights.length * 6), level = new Map();
  lights.forEach(([x, z, rot, y], k) => { rows.set([PROP.LIGHT, 0, rot, x, z, 1], k * 6); level.set(Math.fround(x) + ',' + Math.fround(z), y); });
  if (lights.length) {
    // (in squares of DECK_CELL, each its own instanced meshes: built as one, the city's deck lamps were drawn whole
    // wherever the camera looked, three culling an instanced mesh by the bounds of all its instances. Their posts are
    // culled like the tiles' street furniture, cullSmall; the lit heads are left, as the tiles' are, for the night.)
    const cells = new Map();
    for (let k = 0; k < lights.length; k++) {
      const key = Math.floor(rows[k * 6 + 3] / DECK_CELL) + ',' + Math.floor(rows[k * 6 + 4] / DECK_CELL);
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(k);
    }
    const deckLights = new THREE.Group();
    deckLights.name = 'deck lights';
    for (const [key, ks] of cells) {
      const cellRows = new Float32Array(ks.length * 6);
      ks.forEach((k, j) => cellRows.set(rows.subarray(k * 6, k * 6 + 6), j * 6));
      const g = props.build(cellRows, [], (x, z) => level.get(x + ',' + z) ?? streamer.ground(x, z)).group;
      g.name = 'deck lights';
      const [cx, cz] = key.split(',').map(Number);
      g.userData.centre = [(cx + 0.5) * DECK_CELL, (cz + 0.5) * DECK_CELL];
      deckLights.add(g);
    }
    // (no shadows: the posts are thinner than the shadow map's texels, and they were 150 thousand triangles in every
    // redraw of it)
    deckLights.traverse((o) => { o.castShadow = false; });
    scene.add(frozen(deckLights));
    deckLightCells = deckLights.children;
  }
}
if (manifest.structures) scene.add(frozen(chunked(await buildStructures(early.structures, (x, z) => streamer.ground(x, z), streamer.laneDepth))));
if (LARGE) setTimeout(() => buildNightRoads(roads, manifest.extent ?? manifest.bounds), 0); // (the streets' lights from afar, on the distant ground; off the loading's way)
const traffic = new Traffic(roads, streamer.surface, drawnDecks);
traffic.eye = camera.position; // (the level of detail of its cars)
// (and what is in the picture, within 700 m: a car starting again does so somewhere else: traffic.js spawnCar)
const viewFrustum = new THREE.Frustum(), viewProjection = new THREE.Matrix4(), seen = new THREE.Sphere(new THREE.Vector3(), 4);
traffic.sees = (x, y, z) => seen.center.set(x, y, z).distanceToSquared(camera.position) < 700 * 700 && viewFrustum.intersectsSphere(seen);
let people = null, peopleOn = true, peopleCars = [], peopleCarsAt = 0; // (people on foot: loadPeople below)
if (params.get('cars') != null) traffic.count = Math.min(MAX_CARS, Number(params.get('cars')) || 0);
if (params.get('traffic') !== '0') scene.add(traffic.group);
// The simulated morning (tools/sim): every car a trip SUMO drove. Without a time in the link it opens on it,
// running in real time from before dawn.
let sim = WANT_SIM ? await SimTraffic.load(SIM_BASE, streamer.surface, roads, (x, z) => streamer.ground(x, z), drawnDecks) : null;
// A run made on other roads than these tiles' drives its cars off the painted lanes (tools/deploy.sh refuses to
// publish one): in development, said in the console. (The run's index has the sha1 of the roads.json it was made on.)
if (import.meta.env.DEV && sim?.index.roads) {
  fetch(`tiles/${AREA}/${manifest.roads}`).then((r) => r.arrayBuffer()).then((b) => crypto.subtle.digest('SHA-1', b)).then((d) => {
    const hex = [...new Uint8Array(d)].map((v) => v.toString(16).padStart(2, '0')).join('');
    if (hex !== sim.index.roads) console.warn(`the simulated run was made on other roads (${sim.index.roads.slice(0, 8)}) than these tiles' (${hex.slice(0, 8)}): run tools/sim again on this roads.json`);
  }).catch(() => {});
}
// its signals: the heads at the junctions show what the simulation's lights showed (before any tile is built)
const simSignals = sim && await early.signals.then((j) => j && new SimSignals(j, roads)).catch(() => null);
if (simSignals) { props.signalSlot = (x, z, rot) => simSignals.slot(x, z, rot); props.mats.lens.uniforms.uSig.value = simSignals.texture; }
if (sim) {
  scene.add(sim.group);
  if (params.get('time') == null && params.get('night') !== '1') { clockTime.live = false; clockTime.hour = 5.45; }
  if (params.get('rate') == null) clockTime.rate = 1;
}
const simOn = () => sim && clockTime.hour * 3600 >= sim.begin && clockTime.hour * 3600 < sim.end;
// the jam map: the main roads coloured by the simulation's speeds
const speedMap = sim && await early.speeds.then((b) => b && new SpeedMap(sim.index, b, roads, (x, z) => streamer.ground(x, z))).catch(() => null);
if (speedMap) scene.add(speedMap.mesh);
// the lancha across the bay, on its timetable
const ferries = sim && await Ferries.load(early.ferries);
if (ferries) scene.add(ferries.group);
// Another run of the morning (the apagón): its cars and its signals in place of the current ones.
async function setScenario(name) {
  const next = await SimTraffic.load(`tiles/${AREA}/sim/${name}`, streamer.surface, roads, (x, z) => streamer.ground(x, z), drawnDecks);
  if (!next) return false;
  const lights = await fetch(`${next.base}/signals.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (sim) { scene.remove(sim.group); next.followed = sim.followed; sim.dispose(); }
  next.headlights = sim?.headlights ?? next.headlights;
  sim = next; scene.add(sim.group); sim.covers = overhead;
  if (lights && simSignals) simSignals.setTimeline(lights.timeline);
  const speeds = await fetch(`${sim.base}/speeds.bin`).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
  if (speeds && speedMap) speedMap.setSpeeds(sim.index, speeds);
  return true;
}
// the data sources: the button at the bottom opens the list of everything the city is made from (sources.js)
{
  const list = document.getElementById('sources-list'), toggle = document.getElementById('sources-toggle');
  const show = (open) => { list.hidden = !open; toggle.setAttribute('aria-expanded', String(open)); };
  renderSources(list, manifest.compiled);
  toggle.addEventListener('click', () => show(list.hidden));
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !list.hidden) show(false); });
}

// initial view: ?cam, else the place of ?ll when the area holds it, else the area's own (manifest.view), or over the origin
let llView = null;
if (LL && !params.get('cam')) {
  const [x, z] = proj.project(LL.lon, LL.lat), b = manifest.bounds;
  if (x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ) llView = [x, z, ...(LL.view ?? [320, 200, 38])];
  else console.warn(`?ll=${LL.lat},${LL.lon} is outside ${manifest.name}: opening its own view`);
}
const [cx, cz, dist, az, el] = llView ?? (params.get('cam') || (manifest.view ?? [0, 0, 600, 200, 32]).join(',')).split(',').map(Number);
controls.target.set(cx, streamer.ground(cx, cz), cz);
camera.position.copy(controls.target).add(new THREE.Vector3().setFromSphericalCoords(
  dist, THREE.MathUtils.degToRad(90 - el), THREE.MathUtils.degToRad(az)));
controls.update();

// ---------------------------------------------------------------- the frame rate, kept up
// When the frames come slower than 45 a second, the costliest things give way first, a step at a time: pixel
// density, the clouds' detail, ambient occlusion, the window reflections and depth of field, the clouds, the
// shadows' sharpness; when there is room again (57 or more for a while) they come back the same way, and a step
// back up that does not hold is tried again only after longer. ?quality=high keeps everything, low starts lean,
// lean starts near the bottom (as it does by itself on a processor's built-in graphics) and earns its way up.
const governor = (() => {
  const top = Math.min(devicePixelRatio, 1.5), lean = { ao: false, reflect: false, dof: false, aa: false }; // (2x costs a quarter more for little)
  // (detail: how far off the small things are drawn, and the full trees, as a share of the full distance; reach: how
  // far out the city is streamed in full, as a share of the area's radius: a machine that keeps up sees more of it)
  const LEVELS = [
    { ratio: top, reach: 1.4 },
    { ratio: top, clouds: 'low', reach: 1.4 },
    { ratio: Math.min(top, 1.25), clouds: 'low', reach: 1.3 },
    { ratio: Math.min(top, 1.25), clouds: 'low', ao: false, detail: 0.8, reach: 1.2 },
    { ratio: Math.min(top, 1.25), clouds: 'low', ...lean, detail: 0.8, reach: 1.15 },
    { ratio: 1, clouds: 'off', ...lean, detail: 0.6 },
    { ratio: 1, clouds: 'off', ...lean, shadow: 2048, detail: 0.5 },
    { ratio: 0.8, clouds: 'off', ...lean, shadow: 1024, detail: 0.4, reach: 0.85 },
    // (and for a GPU that is slower still, or slowed: on an M3 hot or busy the view over PR-22 held at 30 a second at
    // the step above with its main thread at a third of the frame, and only fewer pixels and triangles helped)
    // (and nearer, without the sun's shadows: measured at the last step as it was, the frame still drew 1.64 of
    // the top step's 2.06 million triangles, and a processor's built-in graphics stayed at 15 a second on a quarter
    // of the pixels. The city in full reaches less far, plain blocks beyond; no second pass over it for the shadows.)
    { ratio: 0.65, clouds: 'off', ...lean, shadow: 1024, detail: 0.33, reach: 0.7, shadows: false },
    { ratio: 0.5, clouds: 'off', ...lean, shadow: 1024, detail: 0.25, reach: 0.55, shadows: false },
  ];
  const q = params.get('quality');
  // (it starts a little lean and earns the rest: a slow first minute is worse than a plain one)
  const g = { auto: q !== 'high', level: q === 'lean' ? 7 : q === 'low' ? 5 : q === 'high' ? 0 : INTEGRATED ? 6 : 2, times: [], settle: 2, slow: 0, fast: 0, upWait: 5, raisedAt: -1e9, ao: true, aoWanted: true };
  g.apply = () => {
    const L = LEVELS[g.level];
    g.detail = L.detail ?? 1; streamer.detail = g.detail;
    if (!params.get('radius')) streamer.radius = baseRadius * (L.reach ?? 1);
    if (renderer.getPixelRatio() !== L.ratio) { renderer.setPixelRatio(L.ratio); renderer.setSize(innerWidth, innerHeight); atmosphere.setSize(innerWidth, innerHeight); }
    atmosphere.limit({ clouds: L.clouds ?? 'ultra', reflect: L.reflect !== false, dof: L.dof !== false, aa: L.aa !== false });
    g.ao = L.ao !== false; ao.enabled = g.ao && g.aoWanted;
    g.shadows = L.shadows !== false;
    g.farCull = (L.reach ?? 1) < 1 ? baseRadius * L.reach + 600 : Infinity; // (cullFar, below)
    const size = L.shadow ?? 4096;
    if (env.sun.shadow.mapSize.x !== size) { env.sun.shadow.mapSize.set(size, size); env.sun.shadow.map?.dispose(); env.sun.shadow.map = null; }
  };
  // busy: not a frame to judge by (loading); hold: judge, but change nothing until the hold is off (a shot of the
  // opening is playing: a change of resolution mid-shot shows; it waits for the next cut to black)
  g.update = (dt, busy, hold = false) => {
    if (!g.auto || document.hidden || !(dt > 0)) return;
    // (a step up streams the city further out: the frames in which those tiles come in are not the new step's own,
    // and judged by them it was taken straight back; waited out, for 20 s at the most)
    if (g.tiles > 0) { g.tiles = streamer.pending ? g.tiles - dt : 0; g.times.length = 0; g.settle = 1; return; }
    g.times.push(dt); if (g.times.length > 45) g.times.shift();
    if ((g.settle -= dt) > 0 || busy || g.times.length < 45) return;
    // (judged by its slow frames, not the median: on a 60 Hz screen a frame a little over 16.7 ms waits for the
    // next refresh and shows for 33, and a median of 18 ms was half the frames at 30 a second, a stutter the median
    // passed as smooth. Slow: one frame in ten past 22 ms (a tile arriving is one, not four). Room to spare: nineteen
    // in twenty within 17.5 ms.)
    const sorted = [...g.times].sort((a, b) => a - b), typical = sorted[22], p90 = sorted[40], p95 = sorted[42];
    g.slow = p90 > 1 / 45 ? g.slow + dt : 0;
    g.fast = p95 < 1 / 57 ? g.fast + dt : 0;
    const now = performance.now() / 1000;
    if (hold) return;
    // (the wait before the next try at a step up comes back down, halved for every half minute without a slow spell:
    // one failed try, in a heavy view long ago, left every later one two minutes apart for the rest of the visit)
    g.calm = g.slow === 0 ? (g.calm ?? 0) + dt : 0;
    if (g.upWait > 5 && g.calm > 30) { g.upWait = Math.max(5, g.upWait / 2); g.calm = 0; }
    if (g.slow > 1 && g.level < LEVELS.length - 1) {
      if (now - g.raisedAt < 6) g.upWait = Math.min(120, g.upWait * 2); // (the step up did not hold)
      g.level = Math.min(LEVELS.length - 1, g.level + (typical > 1 / 25 ? 2 : 1)); // (far too slow: two steps at once)
      g.apply(); g.settle = 1.5; g.slow = g.fast = 0; g.times.length = 0;
    } else if (g.fast > g.upWait && g.level > 0) {
      g.level--; g.apply(); g.settle = 2; g.slow = g.fast = 0; g.times.length = 0; g.raisedAt = now; g.tiles = 20;
    }
  };
  g.apply();
  return g;
})();

// A browser on Windows may draw the page on the processor's built-in graphics though the machine has a card of its
// own (it does not heed powerPreference there), or in software: the city is then slow and soft and nothing says why.
// Said once the frames have shown it (a median over 28 ms after the first quarter minute; at once in software),
// with where Windows keeps the setting; dismissed for good with its button.
const gpuNotice = (() => {
  const KEY = 'sj-gpu-notice';
  let seen = false; try { seen = localStorage.getItem(KEY) === GPU; } catch { /* (private window) */ }
  if (!INTEGRATED || seen || params.has('nonotice')) return { update() {} };
  let t = 0, shown = false; const gaps = [];
  const show = () => {
    shown = true;
    const el = document.createElement('div');
    Object.assign(el.style, { position: 'fixed', left: '50%', top: '14px', transform: 'translateX(-50%)', zIndex: 99999, maxWidth: 'min(640px, calc(100vw - 32px))',
      background: 'rgba(12,18,30,0.94)', color: '#f4efe6', font: '13px/1.45 system-ui, sans-serif', padding: '12px 40px 12px 14px', borderRadius: '10px',
      border: '1px solid rgba(255,190,90,0.55)', boxShadow: '0 6px 24px rgba(0,0,0,0.45)' });
    const name = GPU.split(',')[1]?.trim().replace(/ \(0x[0-9A-Fa-f]+\).*/, '') ?? GPU;
    el.innerHTML = SOFTWARE
      ? `<b>El navegador está dibujando sin tarjeta gráfica</b> (${name}). Active la aceleración por hardware en la configuración del navegador; por escritorio remoto no la hay.
         <div style="opacity:.75;margin-top:4px">The browser is drawing in software. Turn on hardware acceleration in the browser's settings; a remote desktop has none.</div>`
      : `<b>El navegador usa la gráfica integrada</b> (${name}) y la ciudad va lenta. Si el equipo tiene una tarjeta dedicada (NVIDIA / AMD):
         Configuración de Windows → Sistema → Pantalla → Gráficos → añada este navegador → <b>Alto rendimiento</b>, y reábralo. Mientras tanto se dibuja en modo ligero.
         <div style="opacity:.75;margin-top:4px">The browser is on the integrated graphics, so the city runs slowly. If the machine has its own card: Windows Settings → System → Display → Graphics →
         add this browser → High performance, then reopen it. Until then the city is drawn in a lighter mode.</div>`;
    const x = document.createElement('button'); x.textContent = '✕'; x.title = 'cerrar · close';
    Object.assign(x.style, { position: 'absolute', right: '8px', top: '8px', background: 'none', border: 0, color: 'inherit', font: 'inherit', cursor: 'pointer', padding: '4px 6px' });
    x.onclick = () => { el.remove(); try { localStorage.setItem(KEY, GPU); } catch { /* */ } };
    el.append(x); document.body.append(el);
  };
  if (SOFTWARE) show();
  return { update(dt, busy) {
    if (shown || busy || document.hidden || !(dt > 0)) return;
    if ((t += dt) < 15) return;
    gaps.push(dt); if (gaps.length < 120) return;
    gaps.sort((a, b) => a - b);
    if (gaps[60] > 0.028) show(); else shown = true; // (it keeps up: nothing to say)
  } };
})();

// ---------------------------------------------------------------- control panel
let guiState, clockText, guiPanel;
{
  // the compiled areas (tools/pipeline/compile.mjs keeps the list); another city is another page load
  const areas = await fetch('tiles/areas.json').then((r) => (r.ok ? r.json() : null)).catch(() => null) ?? [{ id: AREA, name: manifest.name }];
  const trains = railways.userData.trains.group;
  const state = {
    city: AREA,
    get info() { return document.getElementById('hud').style.display !== 'none'; }, set info(v) { document.getElementById('hud').style.display = v ? '' : 'none'; },

    get traffic() { return !!traffic.group.parent; }, set traffic(v) { if (v) scene.add(traffic.group); else scene.remove(traffic.group); },
    get people() { return peopleOn; }, set people(v) { peopleOn = v; if (people) people.enabled = v; },
    get trains() { return trains.visible; }, set trains(v) { trains.visible = v; },
    get photo() { return orthoWanted; }, set photo(v) { orthoWanted = v; shared.uOrthoOn.value = v && orthoLoaded ? 1 : 0; },
    shadowsWanted: true, get shadows() { return this.shadowsWanted; }, set shadows(v) { this.shadowsWanted = v; },
    // (the pass itself off: at no strength it still ran, at its full cost)
    get occlusion() { return governor.aoWanted; }, set occlusion(v) { governor.aoWanted = v; ao.enabled = v && governor.ao; },
    bloom: true,
    // the whole city at once, or only what lies within the view radius of the point looked at (fewer tiles: more frames)
    wholeCity: !params.get('radius') && !LARGE, near: Number(params.get('radius')) || (LARGE ? streamer.radius : VIEW_RADIUS),
    get whole() { return this.wholeCity; }, set whole(v) { this.wholeCity = v && !LARGE; streamer.radius = this.wholeCity ? 1e5 : this.near; },
    get radius() { return this.near; }, set radius(v) { this.near = v; if (!this.wholeCity) streamer.radius = v; },
  };
  guiState = state;
  // the names of the cities, for the loading screen of the next visit (index.html reads them)
  try { for (const a of areas) localStorage.setItem(`procedural-sanjuan:name:${a.id}`, a.name); } catch { /* storage unavailable */ }
  const gui = new GUI({ title: 'Scene' });
  guiPanel = gui;
  gui.add({ share: () => shareView() }, 'share').name('copy link to this view');
  if (innerWidth < 700) gui.close(); // (on a phone the open panel would cover the city: one tap on its title opens it)
  gui.add(state, 'city', Object.fromEntries(areas.map((a) => [a.name, a.id]))).onChange((id) => {
    const url = new URL(location.href);
    url.search = '';
    url.searchParams.set('area', id);
    loader.show(areas.find((a) => a.id === id)?.name ?? id, 'leaving for the next city');
    setTimeout(() => { location.href = url.href; }, 60); // (let the screen appear first)
  });
  const time = gui.addFolder('Time (San Juan)');
  time.add(clockTime, 'live').name('live clock').listen();
  // one slider over the day, with the clock time written beside it in place of the number box
  const slider = time.add(clockTime, 'hour', 0, 24, 1 / 60).name('time').listen().onChange(() => { clockTime.live = false; });
  slider.$input.style.display = 'none';
  clockText = document.createElement('span');
  clockText.style.cssText = 'min-width: 3.4em; padding-left: 8px; text-align: right; font-variant-numeric: tabular-nums;';
  slider.$widget.appendChild(clockText);
  if (sim) {
    const f = gui.addFolder('Simulated morning');
    f.add(clockTime, 'rate', { paused: 0, 'real time': 1, '×4': 4, '×15': 15, '×60': 60, '×240': 240 }).name('time speed').listen();
    f.add({ ride: () => rideRandom() }, 'ride').name('ride with a car');
    f.add({ stop: () => stopRiding() }, 'stop').name('stop riding');
    f.add(sim, 'headlights', 0, 20, 0.5).name('car headlights');
  }
  gui.add(state, 'traffic');
  gui.add(state, 'people').name('people on foot');
  gui.add(traffic, 'count', 0, MAX_CARS, 10).name('cars');
  gui.add(traffic, 'highway', 0, 20, 0.5).name('highway traffic');
  gui.add(traffic, 'headlights', 0, 20, 0.5).name('car headlights');
  gui.add(state, 'trains');
  gui.add(state, 'photo').name('aerial photo').listen();
  gui.add(birds.geometry, 'instanceCount', 0, MAX_BIRDS, 10).name('birds');
  gui.add(state, 'info').name('info panel');
  const sky = gui.addFolder('Clouds');
  sky.add(atmosphere, 'cloudsOn').name('clouds');
  sky.add(atmosphere, 'coverage', 0, 1, 0.05);
  sky.add(atmosphere, 'base', 200, 2000, 50).name('base altitude (m)');
  sky.add(atmosphere, 'overCity').name('over the city only');
  sky.add(atmosphere, 'quality', ['low', 'medium', 'high', 'ultra']);
  sky.add(atmosphere.clouds.localWeatherVelocity, 'x', 0, 0.02, 0.0005).name('wind');
  const rooms = gui.addFolder('Night windows');
  rooms.add(shared.uWindowLife.value, 'x', 0, 1, 0.05).name('rooms that change');
  rooms.add(shared.uWindowLife.value, 'y', 0.2, 30, 0.1).name('pace');
  rooms.add(shared.uCityGlass, 'value', 0, 3, 0.05).name('city in tower glass');
  rooms.add(shared.uNightBlue, 'value', 0, 1, 0.05).name('blue lights');
  const quality = gui.addFolder('Rendering');
  if (!LARGE) quality.add(state, 'whole').name('whole city');
  quality.add(state, 'radius', 300, 3000, 50).name('view radius (m), if not');
  quality.add(atmosphere, 'reflect').name('window reflections');
  quality.add(shared.uGlintOn, 'value', 0, 1, 1).name('sun in the windows');
  quality.add(state, 'shadows');
  quality.add(state, 'occlusion').name('ambient occlusion');
  quality.add(state, 'bloom');
  quality.add(governor, 'auto').name('auto quality (keeps the frame rate)');

  // The panel's settings are kept (in this browser) and are the same for every city: what is switched off in
  // one is off in the next. A URL that sets something itself (?time=, ?cars=, ...) is taken as it stands.
  const KEY = 'procedural-sanjuan:settings';
  // (a shared view link carries the camera and perhaps the hour: those do not count as settings)
  const explicit = [...params.keys()].some((k) => !['area', 'cam', 'time', 'debug'].includes(k));
  // (the city is the page's, not a setting; nor is the hour: a city with a simulated morning sets its own, before
  // dawn, and kept, that hour would open every other city in the dark with the clock stopped. Only the choice of the
  // live clock is kept, and not from a page whose simulated morning made it.)
  const strip = (saved) => {
    delete saved.controllers?.city;
    const time = saved.folders?.['Time (San Juan)']?.controllers;
    if (time) { delete time.time; if (sim) delete time['live clock']; }
    return saved;
  };
  if (!explicit) {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null');
      if (saved) {
        gui.load(strip(saved)); // (settings saved before the hour was left out still carry it: strip drops it)
        // (loading the time moved the slider, which stops the live clock: put the saved choice back)
        const live = saved.folders?.['Time (San Juan)']?.controllers?.['live clock'];
        if (live != null) clockTime.live = live;
        if (params.get('time') != null) { clockTime.live = false; clockTime.hour = Number(params.get('time')); } // (the link's hour wins)
        else if (sim) { clockTime.live = false; clockTime.hour = 5.45; } // (the simulated morning opens before dawn)
      }
    } catch (e) { console.warn('settings not restored:', e.message); }
  }
  const keep = () => { try { localStorage.setItem(KEY, JSON.stringify(strip(gui.save()))); } catch { /* storage unavailable: nothing is kept */ } };
  gui.onFinishChange(keep);
  addEventListener('pagehide', keep);
}

// ---------------------------------------------------------------- view links
// The address follows the camera (?area=&cam=x,z,distance,azimuth,elevation, and the hour when it is set by
// hand), so the address bar always holds a link to what is on the screen.
const viewSpherical = new THREE.Spherical();
function viewLink() {
  viewSpherical.setFromVector3(new THREE.Vector3().subVectors(camera.position, controls.target));
  const az = ((THREE.MathUtils.radToDeg(viewSpherical.theta) % 360) + 360) % 360, el = 90 - THREE.MathUtils.radToDeg(viewSpherical.phi);
  const url = new URL(location.href);
  url.searchParams.set('area', AREA);
  url.searchParams.set('cam', [controls.target.x, controls.target.z, viewSpherical.radius, az, el].map((v) => Math.round(v)).join(','));
  if (clockTime.live) url.searchParams.delete('time'); else url.searchParams.set('time', clockTime.hour.toFixed(2));
  url.searchParams.delete('night'); // (the hour says it)
  // (and the run on screen: a link copied in the apagón opened the normal morning)
  const run = sim?.base.split('/').pop();
  if (run && run !== 'morning') url.searchParams.set('scenario', run); else url.searchParams.delete('scenario');
  url.searchParams.delete('ll'); // (the camera says where; ?sea and ?from stay)
  return url.href.replace(/%2C/g, ','); // (commas are fine in a query: keep the link readable)
}
let linkWritten = 0, lastLink = '';
function updateViewLink(now) {
  if (now - linkWritten < 600) return;
  linkWritten = now;
  const link = viewLink();
  if (link !== lastLink) { lastLink = link; history.replaceState(null, '', link); }
}
const toast = document.getElementById('toast');
function shareView() {
  const link = viewLink();
  const done = (text) => { toast.textContent = text; toast.classList.add('on'); clearTimeout(toast.timer); toast.timer = setTimeout(() => toast.classList.remove('on'), 1800); };
  navigator.clipboard?.writeText(link).then(() => done('Link to this view copied'), () => done(link)) ?? done(link);
}

// ---------------------------------------------------------------- input
const keys = new Set();
const MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space']); // (Space: the handbrake, not a focused button)
// Text or a number being typed into the panel (a clicked checkbox or button keeps the focus too, and the keys
// still belong to the scene)
const typing = () => { const el = document.activeElement; return el?.tagName === 'INPUT' && (el.type === 'text' || el.type === 'number'); };
addEventListener('keydown', (e) => {
  const el = document.activeElement;
  if (typing()) return;
  // A panel control that was clicked keeps the keyboard: the arrow keys would then step its slider or its
  // city list instead of moving the view. Movement keys always belong to the scene.
  if (MOVE_KEYS.has(e.code)) { e.preventDefault(); if (el && el !== document.body) el.blur(); }
  keys.add(e.code);
}, { capture: true });
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear());

// WASD / arrows move the focus point over the ground; speed scales with the camera distance.
function keyboardPan(dt) {
  const f = (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0);
  const r = (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0);
  if (!f && !r) return;
  const fwd = new THREE.Vector3().subVectors(controls.target, camera.position).setY(0).normalize();
  const right = new THREE.Vector3().crossVectors(fwd, THREE.Object3D.DEFAULT_UP);
  const speed = Math.max(20, camera.position.distanceTo(controls.target)) * (keys.has('ShiftLeft') || keys.has('ShiftRight') ? 2.5 : 0.9);
  const move = fwd.multiplyScalar(f).addScaledVector(right, r).normalize().multiplyScalar(speed * dt);
  controls.target.add(move);
  camera.position.add(move);
}

// Wheel zoom with inertia: each notch adds to a pending amount that is paid out over the next frames,
// towards the point of the ground under the cursor.
const zoom = { pending: 0, pivot: new THREE.Vector3(), ray: new THREE.Raycaster(), plane: new THREE.Plane() };
renderer.domElement.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (chase.on) return; // (riding: the wheel sets how far behind the car the camera is)
  const notches = (e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 800 : e.deltaY) / 100;
  zoom.pending = THREE.MathUtils.clamp(zoom.pending + notches * 0.16, -1.6, 1.6);
  zoom.ray.setFromCamera(new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1), camera);
  zoom.plane.set(THREE.Object3D.DEFAULT_UP, -controls.target.y);
  const hit = zoom.ray.ray.intersectPlane(zoom.plane, new THREE.Vector3());
  // looking at the sky, or at ground far beyond the view: zoom on the focus point instead
  zoom.pivot.copy(hit && hit.distanceTo(controls.target) < camera.position.distanceTo(controls.target) * 3 ? hit : controls.target);
}, { passive: false });
function wheelZoom(dt) {
  if (Math.abs(zoom.pending) < 1e-4) { zoom.pending = 0; return; }
  const step = zoom.pending * (1 - Math.exp(-dt * 9));
  zoom.pending -= step;
  const dist = camera.position.distanceTo(controls.target), scale = THREE.MathUtils.clamp(Math.exp(step), controls.minDistance / dist, controls.maxDistance / dist);
  camera.position.sub(zoom.pivot).multiplyScalar(scale).add(zoom.pivot);
  controls.target.sub(zoom.pivot).multiplyScalar(scale).add(zoom.pivot);
}

// Click a building to inspect it.
let picked = null;
const raycaster = new THREE.Raycaster();
let downAt = null;
renderer.domElement.addEventListener('pointerdown', (e) => { downAt = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', (e) => {
  if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 4) return;
  raycaster.setFromCamera(new THREE.Vector2((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1), camera);
  if (sim && simOn() && mode === 'explore') {
    const vid = sim.pick(raycaster.ray, clockTime.hour * 3600, Math.max(4, camera.position.distanceTo(controls.target) * 0.012));
    if (vid != null) { ride(vid); return; }
  }
  // (the facades of the tiles, not the whole scene: every mesh of every tile, its roads and its trees at all three
  // levels of detail, was tried triangle by triangle on each click)
  const facades = [];
  for (const t of streamer.tiles.values()) for (const o of t.group?.children ?? []) if (o.userData.facade) facades.push(o);
  const hit = raycaster.intersectObjects(facades, false)[0];
  picked = hit ? streamer.buildingAt(hit) : null;
  if (picked) {
    // where the building stands, for Garita: the point hit, half a metre inside when it is on a wall (Garita finds the
    // footprint that holds the point)
    const p = hit.point.clone(), n = hit.face?.normal;
    if (n && Math.abs(n.y) < 0.5) p.addScaledVector(new THREE.Vector3(n.x, 0, n.z).normalize(), -0.5);
    picked.at = proj.unproject(p.x, p.z);
    withIds(picked);
  }
  showTwinLink();
});
// The ids of a picked building (the tile's ids file, fetched once): its GERS id goes to Garita with the link.
function withIds(b) {
  streamer.idsOf(b.tile).then((ids) => {
    if (picked !== b || !ids?.[b.index]) return;
    Object.assign(b, ids[b.index]);
    showTwinLink();
  });
}
// Arriving from Garita with a building (?bld=): the building with that id near ?ll= is the one picked, once its tile is in.
if (BLD && LL) {
  const [x, z] = proj.project(LL.lon, LL.lat);
  streamer.findGers(BLD, x, z).then((found) => {
    if (!found) return;
    const take = (tries) => {
      const b = streamer.buildingIn(found.key, found.index);
      if (b) { if (!picked) { picked = Object.assign(b, { gers: BLD, at: [LL.lon, LL.lat] }); withIds(picked); showTwinLink(); } return; }
      if (tries > 0) setTimeout(() => take(tries - 1), 500);
    };
    take(60);
  });
}

// The way to Garita (top centre, index.html #twin): the building clicked, else (arriving from Garita) the place in view.
const twinLink = document.getElementById('twin-link');
function showTwinLink() {
  if (!twinLink) return;
  const at = picked?.at ?? (FROM_GARITA ? proj.unproject(controls.target.x, controls.target.z) : null);
  twinLink.hidden = !at;
  if (!at) return;
  twinLink.href = garitaLink(at[0], at[1], { sea: FLOOD, gers: picked?.gers });
  twinLink.textContent = picked?.at ? 'Este edificio en Garita ↗' : '← Garita';
  twinLink.title = picked?.at ? 'Open this building in Garita, the island-wide twin' : 'Back to Garita, at the place in view';
}
if (FROM_GARITA) { showTwinLink(); controls.addEventListener('end', () => { if (!picked) showTwinLink(); }); }
// The raised sea says what it is, on screen for as long as it is raised.
if (FLOOD != null) {
  const tag = document.getElementById('sea-tag');
  if (tag) {
    tag.hidden = false;
    tag.textContent = `Mar a +${FLOOD.toFixed(1)} m · modelo de bañera, como en Garita`;
    tag.title = 'Bathtub model: all ground below the level is under water, connected to the sea or not (as Garita counts it)';
  }
}

// ---------------------------------------------------------------- riding with a car
// The camera follows one simulated car: behind and above it, easing after it through the turns. Esc, or a
// drag of the view, lets it go.
const chase = { on: false, target: new THREE.Vector3(), eye: new THREE.Vector3(), heading: 0, back: 13, up: 4.2, yaw: 0, tilt: 0.3, drag: null };
function ride(vid) {
  setMode('explore');
  sim.followed = vid; chase.on = true; chase.fresh = true; chase.yaw = 0; Object.assign(chase, { back: 13, tilt: 0.3, sharp: false });
  controls.enabled = false;
}
function stopRiding() { setMode('explore'); if (!sim) return; sim.followed = null; chase.on = false; controls.enabled = true; atmosphere.focus(null); }

// ---------------------------------------------------------------- the ways round the city (drive.js, player.js)
// Explorar (the map's camera), Caminar, Bici, Manejar, Volar: 1 to 5 (hud.js); E gets in a car (on foot or exploring)
// and out of it again, Esc back to exploring. Each way has its camera rigs (V cycles: chase, close, first person,
// cinematic). Where you were, and how, is kept for the next visit.
const tiles = () => scene.children.filter((o) => o.name.startsWith('tile '));
// the roofs drawn over the streets: a simulated car under one, where the simulation's roads and the city's buildings
// do not agree, fades out (simtraffic.js)
const overhead = new Overhead(tiles, manifest.tileSize);
if (sim) sim.covers = overhead;
const lift = (x, z) => streamer.lift(x, z); // (how high the paving stands: what stands on it is not sunk in it)
drawnDecks.lift = lift; // (the cars on it too)
// People on foot (world/people.js): their walks and avatars load once the city around the view has (?people=0: none;
// ?people=2: twice as many)
const PEOPLE = params.get('people') == null ? 1 : Number(params.get('people'));
function loadPeople() {
  if (!(PEOPLE > 0)) return;
  People.load({ base: `tiles/${AREA}`, surface: streamer.surface, lift, renderer, off: drawnDecks.ground.accel, never: highwayLookup(roads) })
    .then((p) => { if (!p) return; people = p; p.density = PEOPLE; p.enabled = peopleOn; scene.add(p.group); })
    .catch((e) => console.warn('the people stay at home:', e));
}
const wet = (x, z) => streamer.wet(x, z); // (the water's edge, and the city's: no driving out to sea)
const driver = new Driver({ scene, surface: streamer.surface, sim: () => sim, tiles, lift, decks: drawnDecks, wet });
driver.median = barrierLookup(medians); // (and the expressway's median barrier: src/shared/roadway.js)
driver.cut = streamer.cut; // (the cuttings' walls stop it: src/shared/cuttings.js)
const players = { car: driver, walk: new Walker({ scene, surface: streamer.surface, sim: () => sim, tiles, lift, decks: drawnDecks, wet, seats: (x, z) => people?.seatNear(x, z) ?? null }), bike: new Cyclist({ scene, surface: streamer.surface, sim: () => sim, tiles, lift, decks: drawnDecks, wet }), fly: new Flyer({ scene, surface: streamer.surface, tiles }) };
let mode = 'explore', cameraIndex = 0;
// What you run into (collide.js): the street's things come with the tiles; the vehicles round you are gathered
// each frame (the simulated cars near you, the traffic, the car you left). And what you are, to them: the
// simulated cars fade rather than drive through you or the car parked, the traffic stops for you.
const collider = new Collider(tiles);
for (const p of Object.values(players)) p.collider = collider;
function aroundYou(player, simulating) {
  const v = player && mode !== 'fly' ? player.view : null, list = collider.dynamic, solids = [];
  list.length = 0;
  if (v) {
    if (simulating) {
      const H = sim.probeHits;
      for (let i = 0; i < H.length; i += 7) list.push({ c: vehicleCapsule(H[i], H[i + 2], H[i + 3], H[i + 4], H[i + 5]), y: H[i + 1], heading: H[i + 3], speed: H[i + 6] });
    } else if (traffic.group.parent) {
      for (const o of traffic.near(v.x, v.z, 40)) list.push({ c: vehicleCapsule(o.x, o.z, o.heading, o.L, o.W), y: o.y, heading: o.heading, speed: o.speed });
    }
    const L = mode === 'car' ? driver.spec.L : mode === 'bike' ? 1.7 : 0.7, W = mode === 'car' ? driver.spec.spec.W : 0.6;
    solids.push(vehicleCapsule(v.x, v.z, v.heading, L, W));
  }
  const pk = mode !== 'car' ? driver.parked : null;
  if (pk) {
    const c = vehicleCapsule(pk.x, pk.z, pk.heading, driver.spec.L, driver.spec.spec.W);
    list.push({ c, y: pk.y, heading: pk.heading, speed: 0 });
    solids.push(c);
  }
  if (sim) { sim.probe = v ? [v.x, v.z] : null; sim.solids = solids; }
  traffic.blockers = solids;
}
const active = () => players[mode] ?? null;
const CAMERAS = [['chase', 'Persecución'], ['close', 'Cerca'], ['pov', 'Primera persona'], ['orbit', 'Cinemática']];
// [distance behind, elevation] of each rig, and the height of the eyes in first person
const RIG = {
  car: { chase: [7.2, 0.17], close: [4.6, 0.09], orbit: [12, 0.3], eye: 1.15 },
  walk: { chase: [4.4, 0.24], close: [2.4, 0.1], orbit: [7, 0.32], eye: 1.62 },
  bike: { chase: [5.2, 0.2], close: [3, 0.1], orbit: [8, 0.3], eye: 1.55 },
  fly: { chase: [24, 0.3], close: [13, 0.16], orbit: [42, 0.38], eye: 1.7 },
};
const cameraId = () => CAMERAS[cameraIndex][0];
function applyRig() {
  const r = RIG[mode]?.[cameraId()];
  if (r) Object.assign(chase, { back: r[0], tilt: r[1], yaw: 0 });
  // first person: the body out of the way (it would fill the view)
  for (const [k, p] of Object.entries(players)) { const m = p.mesh ?? p.model; if (m && p.on) m.visible = !(k === mode && cameraId() === 'pov'); }
  if (driver.on && driver.beams) driver.beams.visible = true;
}
function cycleCamera(step) { cameraIndex = (cameraIndex + step + CAMERAS.length) % CAMERAS.length; applyRig(); }
// to another way round the city, at a place given or where you are now
function setMode(next, at = null) {
  if (next === mode && !at) return true;
  const look = Math.atan2(controls.target.x - camera.position.x, controls.target.z - camera.position.z);
  const from = at ?? active()?.view ?? { x: controls.target.x, z: controls.target.z, heading: look };
  const heading = from.heading ?? look;
  if (sim) sim.followed = null;
  // out of the car on foot, it stays where it stopped (E beside it gets back in); any other way, it goes
  const leave = () => { if (mode === 'car' && next === 'walk') driver.stop({ park: true }); else active()?.stop(); if (next !== 'walk' && next !== 'car') driver.unpark(); };
  if (next === 'explore') {
    leave(); mode = 'explore'; chase.on = false; controls.enabled = true; atmosphere.focus(null); atmosphere.blur(0);
    if (camera.fov !== 55) { camera.fov = 55; camera.updateProjectionMatrix(); }
    // the map's camera over where you were, looking the way you were going
    controls.target.set(from.x, streamer.ground(from.x, from.z), from.z);
    camera.position.set(from.x - Math.sin(heading) * 150, controls.target.y + 110, from.z - Math.cos(heading) * 150);
    return true;
  }
  let place = { x: from.x, z: from.z, heading, y: null };
  if (at?.exact) place = { x: at.x, z: at.z, heading, y: at.y ?? null }; // (just there: out of the car, back into it)
  else if (next !== 'fly') {
    const road = placeOnRoad(roads, from.x, from.z, heading);
    if (!road) return false;
    place = { x: road.x, z: road.z, heading: road.heading, y: road.raised ? road.y : null };
    if (next === 'walk' || next === 'bike') { // on foot: off the lane, towards the pavement on its right; a bike by the kerb (unless a wall is there)
      const off = next === 'walk' ? 3.5 : 1.4, rx = -Math.cos(road.heading), rz = Math.sin(road.heading), wx = road.x + rx * off, wz = road.z + rz * off;
      if (!players.walk.walls.blocked(wx, wz)) Object.assign(place, { x: wx, z: wz });
    }
  }
  leave();
  mode = next;
  keys.clear(); // (a key held into the change, or a touch button rebuilt under the finger, never sees its keyup)
  players[next].start(place.x, place.z, place.heading, next === 'fly' ? (from.y ?? streamer.ground(from.x, from.z)) + 70 : place.y);
  Object.assign(chase, { on: true, fresh: true, heading: place.heading });
  applyRig();
  controls.enabled = false; clockTime.live = false; if (clockTime.rate > 6) clockTime.rate = 1;
  savePlace();
  return true;
}
// (for the experience: the car, and back)
function drive() { return setMode('car'); }
function stopDriving() { if (mode !== 'explore') setMode('explore'); }
// the active one, somewhere else: a road there for the car and on foot, the air above it for the helicopter
function teleport(x, z) {
  if (mode === 'explore') { setMode('explore', { x, z, heading: Math.atan2(controls.target.x - camera.position.x, controls.target.z - camera.position.z) }); return; }
  setMode(mode, { x, z, heading: active()?.view?.heading ?? 0 });
}
// where you were, for the next visit
function savePlace() {
  try {
    const v = active()?.view, p = v ? { mode, x: v.x, z: v.z, heading: v.heading } : { mode: 'explore', x: controls.target.x, z: controls.target.z, heading: 0 };
    localStorage.setItem(`procedural-sanjuan:place:${AREA}`, JSON.stringify(p));
  } catch { /* storage unavailable */ }
}
// (checked: storage from an older build, or edited, gave a mode with no player, or a place at NaN, and the page then
// opened black on every visit)
function savedPlace() {
  try {
    const p = JSON.parse(localStorage.getItem(`procedural-sanjuan:place:${AREA}`)), b = manifest.bounds;
    if (!p || !(p.mode === 'explore' || p.mode in players) || !Number.isFinite(p.x) || !Number.isFinite(p.z)) return null;
    if (p.x < b.minX || p.x > b.maxX || p.z < b.minZ || p.z > b.maxZ) return null;
    return { mode: p.mode, x: p.x, z: p.z, heading: Number.isFinite(p.heading) ? p.heading : 0 };
  } catch { return null; }
}
addEventListener('pagehide', savePlace);
let nextSave = 0;
addEventListener('keydown', (e) => {
  if (e.repeat || typing() || xp?.directing || xp?.titleUp || hud?.mapOpen) return;
  // E: into a car (from exploring or on foot), out of it on foot beside it; Esc: back to exploring
  if (e.code === 'KeyE' && mode !== 'fly') {
    if (mode === 'car') { // out of the driver's door (on the left; the right if a wall is there)
      const v = driver.view;
      if (v) {
        const lx = Math.cos(v.heading) * 1.5, lz = -Math.sin(v.heading) * 1.5, side = players.walk.walls.blocked(v.x + lx, v.z + lz) ? -1 : 1;
        setMode('walk', { x: v.x + lx * side, z: v.z + lz * side, y: v.y, heading: v.heading, exact: true });
      }
    } else { // into the car left nearby, or one on the nearest road
      const p = driver.parked, w = active()?.view;
      if (p && w && Math.hypot(p.x - w.x, p.z - w.z) < 9) setMode('car', { ...p, exact: true }); else setMode('car');
    }
  }
  if (e.key === 'Escape') { if (mode !== 'explore') setMode('explore'); else stopRiding(); }
});
function rideRandom() {
  const W = sim.windows.get(sim.windowStart(clockTime.hour * 3600));
  if (!W || W === 'loading') return;
  const p = [0, 0, 0], T = clockTime.hour * 3600;
  for (let tries = 0; tries < 200; tries++) {
    const i = Math.floor(Math.random() * W.n);
    if (SimTraffic.at(W, i, T, p) && SimTraffic.at(W, i, T + 120, p)) { ride(W.vid[i]); return; }
  }
}
renderer.domElement.addEventListener('pointerdown', (e) => {
  if (!chase.on) return;
  if (e.button === 2 && mode === 'explore') { stopRiding(); return; }
  chase.drag = { x: e.clientX, y: e.clientY };
});
addEventListener('pointermove', (e) => {
  if (!chase.on || !chase.drag) return;
  // look around: sideways swings the camera round, up and down raises or lowers it (in first person: looks)
  chase.yaw -= (e.clientX - chase.drag.x) * 0.006;
  chase.tilt = THREE.MathUtils.clamp(chase.tilt + (e.clientY - chase.drag.y) * 0.004, cameraId() === 'pov' ? -0.7 : 0.03, 1.2);
  chase.drag = { x: e.clientX, y: e.clientY };
});
addEventListener('pointerup', () => { chase.drag = null; });
renderer.domElement.addEventListener('wheel', (e) => {
  if (!chase.on) return;
  chase.back = THREE.MathUtils.clamp(chase.back * Math.exp(Math.sign(e.deltaY) * 0.12), mode === 'walk' ? 1.6 : 3.5, 120);
}, { passive: true });
function chaseCamera(dt) {
  const player = active(), v = player ? player.view : sim?.view;
  if (!chase.on) return;
  if (player && !v) return;
  // the car has arrived: ride on with another one near it (or let go, if there is none)
  if (!v) {
    if (chase.fresh) return;
    const last = chase.target, T = clockTime.hour * 3600;
    const next = sim.carsNear(T, last.x, last.z, 300, 60).filter((c) => c.moving)[0];
    if (next) { sim.followed = next.vid; chase.fresh = false; } else stopRiding();
    return;
  }
  const cam = player ? cameraId() : 'chase', fast = player && mode !== 'walk';
  // ease the heading, so the camera swings round behind instead of snapping (backing up, it stays as it was)
  // (behind where the car is going as much as where it points: in a slide the camera stays with the road and the car
  // is seen turned across it, not held square from behind while the street swings; and it comes round sooner the
  // faster the car goes, or at speed the bend was past before the camera had turned into it)
  let aim = v.heading;
  if (v.course != null && v.speed > 2) aim += Math.atan2(Math.sin(v.course - v.heading), Math.cos(v.course - v.heading)) * 0.5;
  let dh = aim - chase.heading; dh = Math.atan2(Math.sin(dh), Math.cos(dh));
  if (!v.reversing) chase.heading += dh * (chase.fresh ? 1 : 1 - Math.exp(-dt * (player ? 3.2 + Math.min(2.8, (v.speed ?? 0) * 0.08) : 2.2)));
  // (let go, the camera drifts back behind; the cinematic one circles on its own)
  if (cam === 'orbit') chase.yaw += dt * 0.16; else if (!chase.drag) chase.yaw *= Math.exp(-dt * (cam === 'pov' ? 2 : 0.35));
  // first person: at the eyes, looking the way it faces (a drag looks round)
  if (cam === 'pov') {
    const eyeY = v.y + RIG[mode].eye, h = v.heading + chase.yaw, pitch = -(chase.tilt - RIG[mode].chase[1]) * 0.8;
    camera.position.set(v.x + Math.sin(v.heading) * (mode === 'car' ? 0.3 : 0.15), eyeY, v.z + Math.cos(v.heading) * (mode === 'car' ? 0.3 : 0.15));
    camera.lookAt(camera.position.x + Math.sin(h) * Math.cos(pitch) * 20, eyeY + Math.sin(pitch) * 20, camera.position.z + Math.cos(h) * Math.cos(pitch) * 20);
    controls.target.set(v.x, v.y, v.z);
    chase.target.set(v.x, v.y + 1.4, v.z); chase.eye.copy(camera.position);
  } else {
    const h = chase.heading + chase.yaw, flat = Math.cos(chase.tilt) * chase.back;
    // moving fast: the camera looks a little ahead as the speed gathers, widens, and feels a knock
    const ahead = fast ? Math.min(mode === 'fly' ? 20 : 7, v.speed * 0.22) : 0;
    const lift = mode === 'walk' ? 1.5 : mode === 'fly' ? 2 : 1.4;
    const want = new THREE.Vector3(v.x + Math.sin(v.heading) * ahead, v.y + lift, v.z + Math.cos(v.heading) * ahead);
    if (v.bump > 0.02) want.y += (Math.random() - 0.5) * v.bump * 0.6;
    const eye = new THREE.Vector3(v.x - Math.sin(h) * flat, v.y + lift + Math.sin(chase.tilt) * chase.back, v.z - Math.cos(h) * flat);
    eye.y = Math.max(eye.y, streamer.ground(eye.x, eye.z) + 1); // (never under the ground)
    if (chase.fresh) { chase.target.copy(want); chase.eye.copy(eye); chase.fresh = false; }
    // (with a player, the camera is held close: only its swing round the turns is eased, above)
    chase.target.lerp(want, 1 - Math.exp(-dt * (player ? 20 : 8)));
    chase.eye.lerp(eye, 1 - Math.exp(-dt * (player ? 14 : 3.5)));
    controls.target.copy(chase.target);
    camera.position.copy(chase.eye);
    // (not inside the buildings: the eye comes in along its line to the one you are, short of the first wall it
    // would look through; the first couple of metres are left free, the kerb's cells straddle the street)
    if (player) {
      const d = chase.eye.clone().sub(chase.target), len = d.length(), roofs = players.fly.roofs;
      for (let m = 2.5; m < len; m += 0.75) {
        const f = m / len;
        if (roofs.at(chase.target.x + d.x * f, chase.target.z + d.z * f) > chase.target.y + d.y * f - 0.6) { camera.position.copy(chase.target).addScaledVector(d, (m - 0.75) / len); break; }
      }
    }
    camera.lookAt(chase.target);
  }
  const fov = fast ? 55 + Math.min(14, v.speed * 0.32) : 55;
  if (Math.abs(camera.fov - fov) > 0.05) { camera.fov += (fov - camera.fov) * (1 - Math.exp(-dt * 3)); camera.updateProjectionMatrix(); }
  // riding along: the car sharp, the city behind it soft (playing: everything sharp, as a game is)
  atmosphere.focus(player || chase.sharp ? null : camera.position.distanceTo(chase.target)); // (sharp: the opening's ride, all in focus)
  atmosphere.blur(fast && cam !== 'orbit' ? Math.min(1.1, v.speed / 30) : 0); // (driving: the street rushes past)
}

// (also once now: a page loaded where it had no size yet, a hidden pane or tab, would otherwise keep a camera
// without an aspect until the window next changes size, and draw nothing)
const fitView = () => {
  if (!innerWidth || !innerHeight) return;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  atmosphere.setSize(innerWidth, innerHeight);
};
addEventListener('resize', fitView);
fitView();

// ---------------------------------------------------------------- the experience (the simulated morning to watch)
const xp = sim && params.get('xp') !== '0' && !(llView && params.get('xp') == null) ? new Experience({
  scene, camera, controls, streamer, clockTime, atmosphere, roads, manifest, chase, ride, stopRiding, setScenario, speedMap, driver, drive, stopDriving,
  // free roaming from the title: where you were last time, else in a car on Ponce de León at the Milla de Oro
  startFree() { const p = savedPlace(); setMode(p?.mode && p.mode !== 'explore' ? p.mode : 'car', p ?? { x: 6262, z: 4640, heading: Math.PI }); },
  get mode() { return mode; },
  get sim() { return sim; },
}) : null;
// the heads-up display of free roaming (hud.js)
const hud = new Hud({
  roads, proj, name: manifest.name, simulated: !!sim, bounds: manifest.bounds,
  get mode() { return mode; },
  setMode: (m) => { if (!xp?.directing && !xp?.titleUp) setMode(m); },
  cycleCamera, cameraName: () => (active() ? CAMERAS[cameraIndex][1] : chase.on ? 'Siguiendo un carro' : 'Mapa'),
  view: () => active()?.view ?? null,
  focus: () => ({ x: controls.target.x, z: controls.target.z }),
  lookHeading: () => Math.atan2(controls.target.x - camera.position.x, controls.target.z - camera.position.z),
  vehicleLabel: () => active()?.label ?? (chase.on ? 'Carro simulado' : 'Explorando'),
  teleport,
  setHour: (h) => { clockTime.live = false; clockTime.hour = h; if (clockTime.rate === 0 || clockTime.rate > 6) clockTime.rate = 1; },
  hour: () => clockTime.hour,
  soundOn: () => !!xp?.sound.on, toggleSound: () => xp?.toggleSound(),
  sim: () => (sim && simOn() ? sim : null),
  fps: () => fps,
  mapOpen: (open) => { keys.clear(); },
  keys, // (the touch controls press them)
});
// A clean picture, the city in any area: the settings panel and the technical readout come back with G (?debug=1
// opens with them).
{
  const setDebug = (show) => { guiPanel?.show(show); document.getElementById('hud').style.display = show ? '' : 'none'; };
  setDebug(params.get('debug') === '1');
  addEventListener('keydown', (e) => {
    if (e.code !== 'KeyG' || typing()) return;
    setDebug(!!guiPanel?._hidden);
  });
}

// ---------------------------------------------------------------- loop
const readout = document.getElementById('hud'); // (the technical readout: G)
const timer = new THREE.Timer(); timer.connect(document); // (a hidden tab's time does not count: no jump on return)
let frames = 0, fpsTime = 0, fps = 0;

let loading = true, shadowAt = null, shadowFrame = 0, detailFrame = 0, trainClock = null;
const streamFocus = new THREE.Vector3(), STREAM_AHEAD = 450;
// how far small things are drawn (m), times the governor's detail: parked cars, street furniture and lamps; and
// where a parked car's stand-in gives way to its box (props.js parkedBox)
const FAR_PARKED = 1300, FAR_SMALL = 1000, NEAR_PARKED = 350;
// (and the lane lines: 15 cm wide, a quarter of a pixel at 650 m, where they only shimmer; each tile's are a few
// thousand triangles, and a Mac's GPU pays for triangles more than for pixels)
const FAR_PAINT = 650;
// Small things are not drawn far off: parked cars beyond 1.3 km and street furniture beyond 1 km are a pixel or
// two each, yet most of the draw calls of a wide view (the governor brings them nearer on a slow machine). Each is
// drawn from a tile's distance `from` (m) to `to`.
function cullSmall() {
  const size = manifest.tileSize, c = camera.position, up = Math.max(0, c.y - streamer.ground(c.x, c.z));
  for (const tile of scene.children) {
    if (!tile.name.startsWith('tile ')) continue;
    if (!tile.userData.small) {
      tile.userData.small = [];
      tile.traverse((o) => {
        if (o.material === materials.paint) tile.userData.small.push([o, 0, FAR_PAINT]);
        if (o.userData.roofs) tile.userData.small.push([o, 0, FAR_SMALL]); // (tanks and the like on the roofs: streamer.js)
        if (!o.isInstancedMesh) return;
        const key = String((Array.isArray(o.material) ? o.material[0] : o.material).customProgramCacheKey?.() ?? '');
        if (o.userData.parked) tile.userData.small.push(o.userData.parked === 'near' ? [o, 0, NEAR_PARKED] : [o, NEAR_PARKED, FAR_PARKED]);
        else if (!/leaves|lamp-head|lamp-quad/.test(key)) tile.userData.small.push([o, 0, FAR_SMALL]);
      });
      const [x, z] = tile.name.slice(5).split('_').map(Number);
      tile.userData.centre = [(x + 0.5) * size, (z + 0.5) * size];
    }
    const [x, z] = tile.userData.centre, d = Math.max(0, Math.hypot(x - c.x, z - c.z, up) - size * 0.7);
    const k = d / governor.detail;
    for (const [o, from, to] of tile.userData.small) o.visible = k >= from && k < to;
  }
  for (const g of deckLightCells) {
    if (!g.userData.small) {
      g.userData.small = [];
      g.traverse((o) => {
        if (!o.isInstancedMesh) return;
        const key = String((Array.isArray(o.material) ? o.material[0] : o.material).customProgramCacheKey?.() ?? '');
        if (!/lamp-head|lamp-quad/.test(key)) g.userData.small.push(o);
      });
    }
    const [x, z] = g.userData.centre, d = Math.max(0, Math.hypot(x - c.x, z - c.z, up) - DECK_CELL * 0.7);
    for (const o of g.userData.small) o.visible = d / governor.detail < FAR_SMALL;
  }
}
// The city's elevated roads, viaducts and structures are whole-city meshes cut into pieces (world/chunks.js), drawn
// wherever they are in view: from the air, half a million triangles at every step of the governor. At its last steps
// (a reach under 1) the pieces beyond where the streets themselves are drawn are left out: out there the city is
// plain blocks with no streets under them, and a deck alone over them is not missed.
const farPieces = { list: [], scanned: -1e9, n: 0 };
function cullFar(focus) {
  const limit = governor.farCull;
  if (!(limit < Infinity) && !farPieces.hiding) return;
  if (++farPieces.n - farPieces.scanned > 240) { // (they are built as the page loads: looked for again now and then)
    farPieces.scanned = farPieces.n; farPieces.list.length = 0;
    for (const root of scene.children) {
      if (!/^(flyovers|railways|structures|bridge decks|bridge deck paint)$/.test(root.name)) continue;
      root.traverse((o) => {
        if (!o.isMesh || o.isInstancedMesh || o.parent?.name === 'trains' || !o.geometry?.attributes.position) return;
        if (!o.geometry.boundingSphere) o.geometry.computeBoundingSphere();
        if (o.geometry.boundingSphere.radius < 1500) farPieces.list.push(o); // (a piece, not a whole-city mesh)
      });
    }
  }
  farPieces.hiding = limit < Infinity;
  for (const o of farPieces.list) {
    const b = o.geometry.boundingSphere, far = Math.hypot(b.center.x - focus.x, b.center.z - focus.z) - b.radius > limit;
    if (far && o.visible) { o.visible = false; o.userData.farHidden = true; }
    else if (!far && o.userData.farHidden) { o.visible = true; o.userData.farHidden = false; }
  }
}
// ?perf: a graph of the last four seconds of frames (the time from one to the next, with the 60 and 30 fps lines) and
// what the main thread spent on each part of one (smoothed), for when the picture stutters
const perf = params.has('perf') ? (() => {
  const W = 240, H = 64, box = document.createElement('div'), cv = document.createElement('canvas'), txt = document.createElement('pre');
  Object.assign(box.style, { position: 'fixed', left: '8px', top: '8px', zIndex: 100000, background: 'rgba(0,0,0,0.65)', color: '#fff', font: '11px/1.35 ui-monospace,monospace', padding: '6px 8px', borderRadius: '6px', pointerEvents: 'none' });
  cv.width = W; cv.height = H; txt.style.margin = '4px 0 0'; box.append(cv, txt); document.body.append(box);
  const g = cv.getContext('2d'), gaps = new Float32Array(W), parts = {};
  let n = 0, t = 0, last = 0, shadowDraw = 0, plainDraw = 0;
  return {
    start() { const now = performance.now(); if (last) gaps[n++ % W] = now - last; last = t = now; },
    lap(name) { const now = performance.now(); parts[name] = (parts[name] ?? now - t) * 0.95 + (now - t) * 0.05; t = now; },
    draw(shadow) {
      const now = performance.now(), d = now - t; t = now;
      if (shadow) shadowDraw = shadowDraw * 0.9 + d * 0.1; else plainDraw = plainDraw * 0.95 + d * 0.05;
      if (n % 6) return;
      g.clearRect(0, 0, W, H);
      const y = (ms) => H - Math.min(H, (ms / 50) * H);
      g.strokeStyle = 'rgba(255,255,255,0.35)'; for (const ms of [16.7, 33.3]) { g.beginPath(); g.moveTo(0, y(ms)); g.lineTo(W, y(ms)); g.stroke(); }
      for (let i = 0; i < W; i++) { const v = gaps[(n + i) % W]; g.fillStyle = v > 34 ? '#f55' : v > 17.5 ? '#fc4' : '#5d5'; g.fillRect(i, y(v), 1, H - y(v)); }
      const s = [...gaps].filter((v) => v > 0).sort((a, b) => a - b), q = (f) => (s[Math.floor(s.length * f)] ?? 0).toFixed(1);
      txt.textContent = `frame ${q(0.5)} ms · 95% ${q(0.95)} · worst ${(s.at(-1) ?? 0).toFixed(0)}\n` +
        Object.entries(parts).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(' · ') + `\ndraw ${plainDraw.toFixed(1)} · with shadows ${shadowDraw.toFixed(1)} · level ${governor.level}` +
        `\n${renderer.domElement.width}×${renderer.domElement.height} · dpr ${devicePixelRatio} · ${renderer.info.render.calls} draws · ${(renderer.info.render.triangles / 1e6).toFixed(2)}M tris\n${GPU.slice(0, 70)}`;
    },
  };
})() : null;

// ?bench: what each part of the picture costs on the card this page is drawn with. Once the city is in, the frame
// is drawn with one thing at a time taken away (a kind of geometry hidden, a step of the governor, fewer pixels) and
// timed to the end of the card's work (gl.finish), 24 frames each; the table stays on the page to be copied. For a
// machine that is slow and not at hand: its owner opens the link and sends back what it says.
async function bench() {
  const gl = renderer.getContext(), box = document.createElement('pre'), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  Object.assign(box.style, { position: 'fixed', left: '8px', top: '8px', zIndex: 100001, background: 'rgba(0,0,0,0.88)', color: '#fff', font: '12px/1.4 ui-monospace,monospace',
    padding: '10px 12px', borderRadius: '6px', margin: 0, userSelect: 'text', maxHeight: '92vh', overflow: 'auto' });
  document.body.append(box);
  const lines = [`bench · ${GPU.slice(0, 90)}`, `window ${innerWidth}×${innerHeight} · dpr ${devicePixelRatio}`, ''];
  const say = (l) => { if (l != null) lines.push(l); box.textContent = lines.join('\n'); };
  say('loading the city…');
  governor.auto = false; benching = true;
  const settle = async (n = 30) => { for (let k = 0; k < 900 && (streamer.pending || k < n); k++) { frame(0, 1 / 30); await sleep(30); } };
  const time = async () => {
    for (let i = 0; i < 6; i++) frame(0, 1 / 60);
    gl.finish(); const ms = [];
    for (let i = 0; i < 24; i++) { const t = performance.now(); renderer.info.reset(); frame(0, 1 / 60); gl.finish(); ms.push(performance.now() - t); if (i % 8 === 7) await sleep(0); }
    ms.sort((a, b) => a - b);
    return { ms: ms[12], worst: ms[22], tris: renderer.info.render.triangles, calls: renderer.info.render.calls };
  };
  const row = (name, r, base) => say(`${name.padEnd(26)} ${r.ms.toFixed(1).padStart(6)} ms  worst ${r.worst.toFixed(0).padStart(4)}  ${(r.tris / 1e6).toFixed(2)}M tris ${String(r.calls).padStart(4)} draws${base ? `  ${(r.ms - base.ms >= 0 ? '+' : '') + (r.ms - base.ms).toFixed(1)}` : ''}`);
  governor.level = 0; governor.apply(); await settle(60);
  lines.pop();
  const full = await time(); row('full quality (step 0)', full);
  // a kind of geometry hidden
  const kinds = { 'tiles (streets, buildings)': /^tile /, 'distant blocks': /^blocks /, 'flyovers and decks': /^(flyovers|bridge deck)/, railways: /^railways$/, structures: /^structures$/,
    surroundings: /^surroundings$/, people: /^people/, 'simulated traffic': /^simulated traffic$/, 'deck lights': /^deck lights$/ };
  for (const [name, re] of Object.entries(kinds)) {
    const os = scene.children.filter((o) => re.test(o.name) && o.visible); if (!os.length) continue;
    os.forEach((o) => { o.visible = false; }); const r = await time(); os.forEach((o) => { o.visible = true; });
    row(`without ${name}`.slice(0, 26), r, full);
  }
  { const os = scene.children.filter((o) => o.visible && (o.isMesh || o.isGroup || o.isPoints)); os.forEach((o) => { o.visible = false; }); const r = await time(); os.forEach((o) => { o.visible = true; }); row('nothing but the sky', r, full); }
  // the sun's shadows; fewer pixels; the governor's steps
  { const was = governor.shadows; governor.shadows = false; row('without shadows', await time(), full); governor.shadows = was; }
  for (const ratio of [1, 0.5]) if (ratio < renderer.getPixelRatio()) {
    const was = renderer.getPixelRatio(); renderer.setPixelRatio(ratio); renderer.setSize(innerWidth, innerHeight); atmosphere.setSize(innerWidth, innerHeight);
    row(`pixel ratio ${ratio}`, await time(), full);
    renderer.setPixelRatio(was); renderer.setSize(innerWidth, innerHeight); atmosphere.setSize(innerWidth, innerHeight);
  }
  for (const L of [1, 3, 4, 5, 7, 9]) { governor.level = L; governor.apply(); await settle(20); row(`governor step ${L}`, await time(), full); }
  say(''); say('done: copy this box or send a screenshot of it');
}
let benching = false;

function frame(_, manual) {
  if (manual == null) timer.update(_);
  const dt = manual ?? Math.min(timer.getDelta(), 0.1); // (manual: a step driven from outside, for testing with the page hidden)
  perf?.start();
  renderer.info.reset();
  clockTime.tick(sim && simOn() && !sim.ready(clockTime.hour * 3600) ? 0 : dt); // (the clock waits for the cars' next window)
  const directed = xp?.directing;
  if (!chase.on && !directed) { keyboardPan(dt); wheelZoom(dt); controls.update(); }

  // keep the focus on the ground and the camera above it
  if (!chase.on && !directed) controls.target.y = streamer.ground(controls.target.x, controls.target.z);
  const floor = streamer.ground(camera.position.x, camera.position.z) + 2;
  if (camera.position.y < floor) camera.position.y = floor;
  // The near plane: 1 m near the ground; further off the higher the camera is over the city (from 150 m up, clear of
  // its tallest roofs: a fifth of the height above that, to 100 m), where the depth buffer's steps are what tell a
  // path from the lawn it lies 1.5 cm over (with the plane at 1 m they are 6 cm at a kilometre and 1.6 m at five, and
  // the paths in the parks, the pitches and the paint shimmered in every view from the air); and 0.15 m in first
  // person, where a wall or a passer-by a metre off was cut open.
  {
    const up = camera.position.y - floor, near = mode !== 'explore' && cameraId() === 'pov' ? 0.15 : THREE.MathUtils.clamp((up - 150) * 0.2, 1, 100);
    if (Math.abs(near - camera.near) > camera.near * 0.08) { camera.near = near; camera.updateProjectionMatrix(); atmosphere.cameraChanged(); }
  }

  // (streamed round a point ahead of what is looked at, the further the higher the camera: a wide view from
  // above is a long way across, and what is in front of the eye matters more than what is behind it)
  {
    const t = controls.target, up = Math.max(0, camera.position.y - t.y), fx = t.x - camera.position.x, fz = t.z - camera.position.z, l = Math.hypot(fx, fz) || 1;
    const ahead = Math.min(STREAM_AHEAD, up * 0.9);
    streamFocus.set(t.x + (fx / l) * ahead, t.y, t.z + (fz / l) * ahead);
    streamer.look = [fx / l, fz / l];
  }
  streamer.update(streamFocus, camera.position);
  if (++detailFrame % 15 === 0) cullSmall();
  perf?.lap('tiles');
  // the loading screen stays until the tiles around the view are in
  if (loading) {
    const size = manifest.tileSize, wanted = manifest.tiles.filter((t) => Math.hypot((t.x + 0.5) * size - controls.target.x, (t.z + 0.5) * size - controls.target.z) <= Math.min(streamer.radius, 900)).length || 1;
    const got = Math.min(1, streamer.stats.loaded / wanted);
    loader.set(0.2 + 0.8 * got, `city tiles ${streamer.stats.loaded} / ${manifest.tiles.length}`);
    if (got >= 1) {
      loading = false; loader.hide(); loadPeople(); xp?.showTitle(Number(sim?.index.stats?.vehicles?.inserted) || sim?.index.tripinfo?.count);
      // (loaded again after a lost WebGL context: straight back to where you were, as the title's free way in does)
      let resume = false;
      try { resume = sessionStorage.getItem(RESUME) === '1'; sessionStorage.removeItem(RESUME); } catch { /* storage unavailable */ }
      if (resume) { const p = savedPlace(), play = !!p && p.mode !== 'explore'; if (xp) xp.free(play); else if (play) setMode(p.mode, p); }
    }
  }
  props.update(dt);
  props.mats.wire.uniforms.uPx.value = renderer.domElement.height * 0.5 * camera.projectionMatrix.elements[5];
  signs.update();
  // the simulated morning while it lasts; the cars around the camera otherwise
  const simulating = simOn();
  // (the trains on the clock the cars keep: the simulation's while it runs, paused with it and as fast; else real time)
  {
    const T = clockTime.hour * 3600, step = trainClock == null ? 0 : T - trainClock;
    trainClock = T;
    railways.userData.trains.update(simulating ? Math.max(0, Math.min(step, 5)) : dt, env.night);
  }
  traffic.group.visible = !simulating;
  if (traffic.group.parent && !simulating) {
    viewFrustum.setFromProjectionMatrix(viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    traffic.update(dt, controls.target);
  }
  if (sim) { sim.rate = clockTime.rate; if (simulating) sim.update(clockTime.hour * 3600, camera, dt); else sim.hide(); }
  if (simSignals) { props.mats.lens.uniforms.uSigOn.value = simulating ? 1 : 0; if (simulating) simSignals.update(clockTime.hour * 3600); }
  perf?.lap('cars');
  // people on foot, round what is looked at (the cars round them: for crossing the street)
  if (people) {
    if (simulating) peopleCars = sim.cars ?? [];
    else if ((peopleCarsAt -= dt) <= 0) {
      peopleCarsAt = 0.25; peopleCars = [];
      if (traffic.group.parent) for (const o of traffic.near(camera.position.x, camera.position.z, 420)) peopleCars.push(o.x, o.z, o.heading, o.speed);
    }
    people.update(dt, { camera, focus: directed || chase.on ? null : controls.target, hour: clockTime.hour, T: clockTime.hour * 3600, cars: peopleCars, signals: simulating ? simSignals : null, detail: governor.detail,
      player: (mode === 'walk' || mode === 'bike') ? active()?.view : null });
  }
  perf?.lap('people');
  // the one being played: on foot, in the car, in the air (the simulated cars round it fade rather than pass through)
  const player = active();
  aroundYou(player, simulating);
  player?.update(dt, keys);
  chaseCamera(dt);
  if (hud) {
    hud.visible = !xp?.directing && !xp?.titleUp && !loading;
    if (!hud.locked) hud.update(dt);
    if (player && performance.now() > nextSave) { savePlace(); nextSave = performance.now() + 5000; }
  }
  xp?.update(dt, { night: env.night, uGrid: shared.uGrid.value });
  speedMap?.update(dt, clockTime.hour * 3600, camera.position.y - streamer.ground(camera.position.x, camera.position.z));
  ferries?.update(clockTime.hour * 3600, manifest.sea ?? 0);
  env.setSky(...Object.values(atmosphere.setDate(clockTime.date())));
  env.setClouds(atmosphere.cloudsOn ? Math.min(1, atmosphere.coverage * 1.6) : 0);
  clockText.textContent = clockTime.label();
  env.update(dt);
  env.follow(controls.target, camera);
  // Shadows: faded out once the sun is down (the moon's, at this strength, would not show) and then not drawn at
  // all; by day the map is drawn every third frame (for the cars), and at once when it no longer covers the view
  // well: its frustum grown or shrunk, or the focus gone a sixth of the way to its edge. It is a whole second pass
  // over the city, and moving it at every step drew it every frame of a flight or a drive. (Between redraws the
  // materials keep the matrix it was drawn with, which three updates only when it draws the map: the shadows stay
  // where they fell, the map a frame or two behind the view.) (The light keeps casting: switching that recompiles
  // every material.)
  env.sun.castShadow = guiState.shadowsWanted;
  env.sun.shadow.intensity = governor.shadows ? Math.min(1, env.daylight / 0.15) : 0; // (0: the map is not drawn again, below)
  {
    const p = env.sun.target.position, ext = env.shadowExtent, at = shadowAt;
    const moved = !at || at.ext !== ext || Math.hypot(p.x - at.x, p.z - at.z) > ext / 6;
    // (and once at the start, by night too: until the map exists the materials' shadow samplers are given a
    // texture of the wrong kind, and their draws fail)
    // (every third frame only where a car's shadow is more than a texel or two, the map's ground up to 400 m across;
    // wider, every sixth, and from the air, a texel over a metre, every twelfth: a whole second pass over the city on
    // every third frame is also a frame in three half as long again as the others, which reads as a stutter and
    // which the governor above takes for a slow machine)
    const every = ext <= 400 ? 3 : ext <= 1000 ? 6 : 12;
    renderer.shadowMap.needsUpdate = !env.sun.shadow.map || (env.sun.shadow.intensity > 0 && (moved || ++shadowFrame % every === 0));
    if (renderer.shadowMap.needsUpdate) shadowAt = { x: p.x, z: p.z, ext };
  }
  perf?.lap('rest');
  lampLight.update(scene, controls.target, camera.position, env.night);
  perf?.lap('lamps');
  cullFar(controls.target);
  atmosphere.bloom.intensity = guiState.bloom ? env.bloom * 3 : 0;
  const shadowed = renderer.shadowMap.needsUpdate && env.sun.castShadow;
  atmosphere.render(dt);
  perf?.draw(shadowed);
  if (manual == null) { governor.update(dt, loading, xp?.directing && !xp.fading); gpuNotice.update(dt, loading); }
  if (!loading) updateViewLink(performance.now());

  frames++; fpsTime += dt;
  if (fpsTime >= 0.5) { fps = frames / fpsTime; frames = 0; fpsTime = 0; }
  if (manual == null && !benching) requestAnimationFrame(frame);
  if (readout.style.display === 'none') return; // (the readout, G: written only while it shows)
  const s = streamer.stats, info = renderer.info.render;
  const [lon, lat] = proj.unproject(controls.target.x, controls.target.z);
  readout.textContent =
    `${manifest.name}  ${Math.abs(lat).toFixed(5)}${lat < 0 ? 'S' : 'N'} ${Math.abs(lon).toFixed(5)}${lon < 0 ? 'W' : 'E'}  ${controls.target.y.toFixed(1)} m\n` +
    `San Juan ${clockTime.label()}${clockTime.live ? ' (live)' : ''} · sun ${env.elevation.toFixed(0)}°\n` +
    `${fps.toFixed(0)} fps${governor.level ? ` (quality step ${governor.level})` : ''} · ${info.calls} draws · ${(info.triangles / 1e6).toFixed(2)}M tris\n` +
    `tiles ${s.loaded}/${manifest.tiles.length}${streamer.pending ? ` (+${streamer.pending})` : ''} · ${s.buildings} buildings\n` +
    `${SOFTWARE ? 'SOFTWARE RENDERING: ' : ''}${GPU.slice(0, 80)}\n` +
    (sim && simOn() ? `simulated: ${sim.stats.active.toLocaleString()} cars on the road · ${sim.stats.near} near · ${clockTime.rate}×\n` : '') +
    (people ? `people on foot: ${people.stats.people} (${people.stats.target} wanted) · ${people.stats.drawn} drawn\n` : '') +
    (picked ? `\n▸ ${USAGE[picked.usage] ?? 'usage ' + picked.usage}, ${picked.height.toFixed(1)} m` +
      `${picked.storeys ? `, ${picked.storeys} floors` : ''}, base ${picked.base.toFixed(1)} m` +
      `${picked.osm ? `\n  OSM ${picked.osm}` : ''}${picked.gers ? `${picked.osm ? ' · ' : '\n  '}GERS ${picked.gers.slice(0, 8)}…` : ''}\n` : '') +
    `\ndrag pan · right-drag rotate · wheel zoom\nWASD move (shift fast) · N sound · G this panel · click building`;
}
requestAnimationFrame(frame);
if (params.has('bench')) setTimeout(bench, 3000);

window.__app = { THREE, scene, gpuNotice, GPU, camera, controls, streamer, accel, env, renderer, materials, ao, atmosphere, traffic, shared, viewLink, get sim() { return sim; }, get people() { return people; }, clockTime, ride, stopRiding, chase, driver, players, setMode, get mode() { return mode; }, cycleCamera, teleport, hud, drive, stopDriving, keys, xp, governor, frame: (dt) => frame(0, dt),
  proj, manifest,
  // synthetic drone images with labels (src/synth/synth.js; tools/synth/export.mjs), made on first use
  get synth() { return (synthApi ??= import('./synth/synth.js').then(({ Synth }) => new Synth(window.__app))); } };
let synthApi = null;
