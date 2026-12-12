// Materials. Buildings and ground are MeshStandardMaterials patched with procedural detail, so they keep
// three's lighting, shadows, fog and environment reflections.
//
// Building vertex attributes (see meshing.js):
//   color    surface colour (linear); the wall texture only adds detail on top
//   aFacade  x: window column coordinate (integer = bay edge), y: height above the base (m),
//            z: floor height (m), w: building seed in [0, 1)
//   aBldg    x: building height (m), y: category + 8 * texture layer, z: kind (KIND), w: bay width (m, 0 = no windows)
import * as THREE from 'three';
import { TILE as TILE_SIZE } from '../shared/geo.js';
import { TARP_GLSL } from '../synth/tarp.js';

export const shared = {
  uNight: { value: 0 }, // 0 day .. 1 night: how far the city's lights are on (they come on before sunset)
  uDark: { value: 0 },  // how dark it is: this follows the sun down through twilight (environment.js)
  // The grid (an apagón): where it failed (x, z), how far the darkness has spread from there (m; < 0: the power
  // is on everywhere) and how wide its edge is. Lit windows, signs and street lamps go out inside it, except
  // where a building has its own generator.
  uGrid: { value: new THREE.Vector4(0, 0, -1, 300) },
  uTime: { value: 0 },  // seconds, for wind and signals
  // aerial photo over the area: texture, and its rectangle in world x/z as (minX, minZ, sizeX, sizeZ)
  uOrtho: { value: null }, uOrthoRect: { value: new THREE.Vector4(0, 0, 1, 1) }, uOrthoOn: { value: 0 },
  // lit windows at night: the share of rooms whose light comes and goes, and how fast (1: every 1.5 to 5.5 minutes)
  uWindowLife: { value: new THREE.Vector2(0.5, 4) },
  // how strongly the glass of tall buildings mirrors the lights of the city at night (0: off)
  uCityGlass: { value: 1 },
  // how blue the lights of the city are at night (0: mostly warm, 1: a cool blue city)
  uNightBlue: { value: 0.55 },
  // lamp light on the ground (src/world/lamplight.js): on at night, the light map, where it lies
  uLampOn: { value: 0 }, uLampMap: { value: null }, uLampRect: { value: new THREE.Vector4(0, 0, 1, 0) },
  // the sun in the window glass: direction to the sun (world), and its colour times how much of it there is
  uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uSunGlint: { value: new THREE.Color(0, 0, 0) }, uGlintOn: { value: 1 },
  // wall photos: the distances (m) between which a facade goes from generated to photo, and how much photo at most
  uPhotoRange: { value: new THREE.Vector2(140, 420) }, uPhotoMix: { value: 1 },
  // the tiles whose full version is loaded, one texel each (Streamer keeps it): what stands in for a tile from
  // afar (far.js ground, distant blocks) is not drawn over it. uLoadedRect: the area's extent (minX, minZ, sizeX, sizeZ).
  uLoaded: { value: (() => { const t = new THREE.DataTexture(new Uint8Array(1), 1, 1, THREE.RedFormat); t.needsUpdate = true; return t; })() },
  uLoadedRect: { value: new THREE.Vector4(0, 0, 1, 1) },
  // the shore (water.js): metres from the sea to the nearest land, and how open it lies to the ocean, in a
  // texture over (minX, minZ, sizeX, sizeZ)
  uShore: { value: (() => { const t = new THREE.DataTexture(new Uint8Array([255, 255]), 1, 1, THREE.RGFormat); t.unpackAlignment = 1; t.needsUpdate = true; return t; })() },
  uShoreRect: { value: new THREE.Vector4(0, 0, 0, 0) },
  // the streets' lights seen from afar (nightroads.js): a map of the roads over (minX, minZ, sizeX, sizeZ)
  uNightRoads: { value: (() => { const t = new THREE.DataTexture(new Uint8Array([0]), 1, 1, THREE.RedFormat); t.needsUpdate = true; return t; })() },
  uNightRoadsRect: { value: new THREE.Vector4(0, 0, 0, 0) },
};


const NOISE = /* glsl */ `
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y);
}
// Anti-aliased box [a, b] in x with filter width w.
float box(float x, float a, float b, float w) {
  return smoothstep(a - w, a + w, x) - smoothstep(b - w, b + w, x);
}
vec3 hue(float h) { return clamp(abs(fract(h + vec3(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0); }
`;

const WORLD_VARYINGS_VERT = 'varying vec3 vWPos;\nvarying vec3 vWNrm;';
const WORLD_VARYINGS_SET = 'vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvWNrm = normalize(mat3(modelMatrix) * normal);';
// Replaces the shading normal with the tangent-space normal gNm in the world frame (gT, gB, gN).
const APPLY_NORMAL = /* glsl */ `
normal = normalize((viewMatrix * vec4(normalize(gT * gNm.x + gB * gNm.y + gN * gNm.z), 0.0)).xyz);
`;

// ---------------------------------------------------------------- facade
const FACADE_PARS = /* glsl */ `
uniform float uNight;
uniform float uTime;
uniform vec2 uWindowLife;
uniform float uCityGlass;
uniform float uNightBlue;
uniform vec4 uGrid;
uniform vec3 uSunDir;
uniform vec3 uSunGlint;
uniform float uGlintOn;
uniform sampler2DArray uWallAlb;
uniform sampler2DArray uWallNor;
uniform sampler2D uShopWords;
uniform float uWallScale[6];
uniform float uWallDetail[6];
varying vec4 vFacade;
varying vec4 vBldg;
varying vec3 vWPos;
varying vec3 vWNrm;
// the power at this building: 1 on, 0 cut by the apagón; one building in twenty runs on a generator, dimmer
// (one in seven had the far city still lit end to end when the grid was down)
float gridPower(float seed) {
  if (uGrid.z < 0.0) return 1.0;
  float dark = 1.0 - smoothstep(uGrid.z - uGrid.w, uGrid.z, distance(vWPos.xz, uGrid.xy));
  return mix(1.0, step(0.95, fract(seed * 29.37)) * 0.55, dark);
}
float gRough, gMetal;
vec3 gGlint = vec3(0.0); // the sun mirrored in a pane (added to the specular light where the sun reaches it)
float gPane = 0.0; // how much of a mirror this fragment is: window glass (written to alpha for the reflection pass)
vec3 gEmissive, gT, gB, gN, gNm;
${NOISE}
`;

const FACADE_MAIN = /* glsl */ `
{
  gN = normalize(vWNrm);
  gT = abs(gN.y) > 0.95 ? vec3(1.0, 0.0, 0.0) : normalize(cross(vec3(0.0, 1.0, 0.0), gN));
  gB = cross(gN, gT);
  float seed = vFacade.w, height = vBldg.x, kind = vBldg.z, cellW = vBldg.w;
  float layer = floor(vBldg.y / 8.0 + 0.01), cat = vBldg.y - layer * 8.0;
  float u = vFacade.x, v = vFacade.y, floorH = vFacade.z;

  // surface texture: detail (mean 1) over the vertex colour, plus a normal map
  vec2 st = vec2(dot(vWPos, gT), dot(vWPos, gB));
  vec3 tuv = vec3(st / uWallScale[int(layer)], layer);
  vec3 wall = diffuseColor.rgb * mix(vec3(1.0), texture(uWallAlb, tuv).rgb * 2.0, uWallDetail[int(layer)]);
  wall *= 0.9 + 0.2 * vnoise(st * 0.11 + seed * 50.0);          // breaks up tiling over large walls
  // (the maps' green points up the image, and the image's rows run down v, the way gB points: taken the other way,
  // as it was, a brick's courses and a wall's grooves were lit as ridges along that one axis)
  gNm = texture(uWallNor, tuv).xyz * 2.0 - 1.0;
  gNm = normalize(vec3(gNm.x * 0.7, -gNm.y * 0.7, gNm.z));
  gRough = 0.82; gMetal = 0.0; gEmissive = vec3(0.0);
  if (layer > 3.5 && layer < 4.5) { gRough = 0.5; gMetal = 0.35; }  // metal siding and roofs

  // weathering on walls: rain streaks, a dirty base, run-off under the roofline
  if (kind < 0.5 || (kind > 1.5 && kind < 2.5)) {
    float streak = vnoise(vec2(st.x * 2.2, st.y * 0.13 + seed * 40.0));
    float grime = smoothstep(0.55, 0.95, streak) * 0.1
      + (1.0 - smoothstep(0.0, 1.6, v)) * 0.1
      + smoothstep(height - 2.5, height, v) * streak * 0.14;
    wall *= 1.0 - grime;
  }
  diffuseColor.rgb = wall;

  // a colonial balcony's railing (meshing.js): wrought-iron bars, rails at the top, the foot and below the top,
  // over the wall behind it in the balcony's shade (the vertex colour is the wall's); the iron black, a deep green
  // or white, building by building. Far off the bars blur into their share of the panel.
  if (kind > 4.5) {
    float h = fract((v + 0.12 - 0.16) / floorH) * floorH, x = st.x;   // height over the balcony's floor; metres along
    float wh = max(fwidth(h), 1e-4), wxr = max(fwidth(x), 1e-4);
    float bars = box(fract(x / 0.13), 0.4, 0.6, wxr / 0.13);
    float rails = max(max(box(h, 0.92, 1.01, wh), box(h, -0.01, 0.06, wh)), box(h, 0.74, 0.77, wh));
    float iron = max(bars, rails), blur = smoothstep(0.3, 0.8, max(wh, wxr / 0.13));
    iron = mix(iron, 0.42, blur);
    float pick = fract(seed * 23.7);
    vec3 ironCol = pick < 0.5 ? vec3(0.025, 0.027, 0.03) : pick < 0.8 ? vec3(0.02, 0.06, 0.04) : vec3(0.75, 0.75, 0.72);
    diffuseColor.rgb = mix(vColor.rgb * 0.38, ironCol, iron);
    gRough = mix(0.85, 0.45, iron); gMetal = mix(0.0, 0.3, iron * step(pick, 0.8));
    gNm = vec3(0.0, 0.0, 1.0);
  }
  // steelwork of a lattice tower (src/world/tower.js): painted steel in the vertex colour, floodlit at night
  if (kind > 3.5 && kind < 4.5) {
    // (a colour brighter than 1 is a lamp: dark glass by day, lit at night; the steel keeps its own paint
    // under the floodlights)
    float lampOn = step(1.5, max(vColor.r, max(vColor.g, vColor.b)));
    diffuseColor.rgb = mix(vColor.rgb * (0.94 + 0.12 * vnoise(st * 0.7)), vec3(0.12), lampOn);
    gRough = 0.5; gMetal = 0.25; gNm = vec3(0.0, 0.0, 1.0);
    gEmissive = mix(vColor.rgb * 0.75, vColor.rgb * 1.6, lampOn) * uNight;
  }

  if (kind < 0.5 && cellW > 0.5) {
    float fyAll = v / floorH, row = floor(fyAll), col = floor(u);
    // Per-room random numbers. The seed is interpolated, so it carries rounding noise: hash only
    // integers derived from it (meshing.js stores seeds as multiples of 1/4096).
    float sid = floor(seed * 4096.0 + 0.5);
    vec2 room = vec2(col + mod(sid, 61.0) * 17.0, row + mod(sid, 53.0) * 13.0);
    float fx = fract(u), fy = fract(fyAll);
    float wx = max(fwidth(u), 1e-4), wy = max(fwidth(fyAll), 1e-4);
    vec2 gu = vec2(dFdx(u), dFdy(u)), gf = vec2(dFdx(fyAll), dFdy(fyAll)); // (for the shop names' texture lookups)
    float far = smoothstep(0.2, 0.6, max(wx, wy));                   // the grid aliases far away

    // window rectangle within one bay: [x0, x1] x [y0, y1]
    vec4 r = vec4(0.14, 0.86, 0.3, 0.82);                            // apartments, offices
    if (cat < 0.5) r = vec4(0.26, 0.74, 0.36, 0.78);                 // houses
    else if (cat > 3.5 && cat < 4.5) r = vec4(0.16, 0.84, 0.3, 0.8); // public
    else if (cat > 4.5 && cat < 5.5) r = vec4(0.0, 1.0, 0.26, 1.0);  // curtain wall: glass above a spandrel
    bool shop = row < 0.5 && cat > 1.5 && cat < 3.5;
    // mixed streets (the colonial city): tall, narrow openings, French doors onto the street
    bool colonial = cat > 1.5 && cat < 2.5 && !shop;
    if (colonial) r = vec4(0.3, 0.7, 0.1, 0.86);
    if (shop) r = vec4(0.05, 0.95, 0.03, 0.8);                       // ground-floor shopfront
    // (in the colonial city a shop opens through a tall doorway, not a plate-glass front)
    bool oldShop = shop && cat < 2.5;
    if (oldShop) r = vec4(0.17, 0.83, 0.0, 0.8);
    float valid = step(0.0, v) * step(v, height - 0.9);
    // a house's front door: one ground-floor bay in four or so, a metre wide and 2.1 m high from the floor
    bool house = cat < 0.5, flats = cat > 0.5 && cat < 1.5;
    bool door = house && row < 0.5 && hash12(room + 17.0) < 0.27;
    if (door) r = vec4(0.3, min(0.92, 0.3 + 1.0 / max(cellW, 1.2)), 0.0, min(0.9, 2.1 / floorH));
    // houses and apartments: some bays are plain wall
    if (cat < 2.5 && !shop && !door) valid *= step(0.2, hash12(room + 41.0));
    // a shed: a loading door here and there on the ground, a band of high windows on some bays, the rest blank
    if (cat > 5.5) {
      bool top = v + floorH > height - 0.9;
      if (row < 0.5) { r = vec4(0.2, 0.8, 0.0, 0.62); valid *= step(0.72, hash12(room + 7.0)); }
      else if (top) { r = vec4(0.08, 0.92, 0.55, 0.85); valid *= step(0.45, hash12(vec2(col + mod(sid, 61.0) * 17.0, 3.0))); }
      else valid = 0.0;
    }
    float inWin = box(fx, r.x, r.y, wx) * box(fy, r.z, r.w, wy) * valid;

    // frame and mullions, measured in metres from the window edge
    vec2 wmin = vec2(r.x * cellW, r.z * floorH), wmax = vec2(r.y * cellW, r.w * floorH);
    vec2 pm = vec2(fx * cellW, fy * floorH);
    float edge = min(min(pm.x - wmin.x, wmax.x - pm.x), min(pm.y - wmin.y, wmax.y - pm.y));
    float fw = cat > 4.5 && cat < 5.5 ? 0.045 : 0.065, ew = max(fwidth(edge), 1e-4);
    float frame = 1.0 - smoothstep(fw - ew, fw + ew, edge);
    float panes = max(1.0, floor((wmax.x - wmin.x) / 1.25 + 0.5));
    float mx = fract((pm.x - wmin.x) / (wmax.x - wmin.x) * panes);
    float mw = 0.03 * panes / (wmax.x - wmin.x);
    frame = max(frame, panes > 1.5 ? 1.0 - box(mx, mw, 1.0 - mw, max(fwidth(mx), 1e-4)) : 0.0);
    frame *= 1.0 - far;
    float pane = inWin * (1.0 - frame);
    // louvred wooden shutters: closed over some openings (no glass shows), folded back beside the others
    float closed = colonial ? step(0.55, hash12(room + 91.0)) : oldShop ? step(0.62, hash12(room + 91.0)) : 0.0;
    pane *= 1.0 - closed;

    // interior mapping: intersect the view ray with a room box behind the glass
    vec3 V = normalize(vWPos - cameraPosition);
    vec3 rd = vec3(dot(V, gT) / cellW, dot(V, gB) / floorH, dot(V, gN) / 4.5) + vec3(1e-5, 1e-5, 0.0);
    vec3 ro = vec3(fx, fy, 0.0);
    vec2 tA = (step(0.0, rd.xy) - ro.xy) / rd.xy;
    float tz = -1.0 / min(rd.z, -1e-4);
    float tHit = min(min(tA.x, tA.y), tz);
    vec3 hp = ro + rd * tHit;
    float rh = hash12(room);
    vec3 interior = mix(vec3(0.74, 0.69, 0.6), vec3(0.6, 0.63, 0.68), rh);
    float shade = 0.62;                                              // side walls
    if (tHit == tz) shade = 0.5 + 0.28 * step(0.42, hp.y);          // back wall above a furniture band
    else if (tHit == tA.y) shade = rd.y > 0.0 ? 1.0 : 0.38;         // ceiling, floor
    interior *= shade * mix(1.0, 0.5, clamp(-hp.z, 0.0, 1.0));
    // blinds or curtains pulled part-way down some windows
    float blind = step(0.5, hash12(room + 7.7)) * hash12(room + 3.1);
    float wyLocal = (fy - r.z) / (r.w - r.z);
    if (!shop && wyLocal > 1.0 - blind * 0.85) interior = mix(vec3(0.8, 0.78, 0.72), vec3(0.68, 0.7, 0.74), rh) * 0.75;
    interior = mix(interior, vec3(0.42, 0.42, 0.4), far);            // far away: the average room

    // lit rooms at night: shops and offices more often than homes
    float onRate = shop ? 0.75 : cat > 2.5 ? 0.32 : 0.22;
    // No two buildings alike: one is asleep and the next is busy; many offices are lit by the floor (a whole
    // storey working late, the one above dark).
    float b1 = fract(seed * 11.7), b2 = fract(seed * 17.3), b3 = fract(seed * 23.9);
    onRate *= mix(0.35, 1.9, b1);
    if (!shop && cat > 2.5 && b2 > 0.4) onRate = mix(0.05, 0.9, step(0.5, hash12(vec2(row * 3.0 + mod(sid, 37.0), mod(sid, 53.0)))));
    // A tower at night is mostly dark glass: a few storeys lit as bands, the rest a mirror for the city.
    float tall = smoothstep(70.0, 110.0, height);
    if (!shop) onRate = mix(onRate, 0.02 + 0.8 * step(0.9, hash12(vec2(row * 5.0 + mod(sid, 41.0), mod(sid, 59.0)))), tall);
    onRate = clamp(onRate, 0.0, 0.95);
    // Some rooms stay as they are all night. The others (uWindowLife.x of them) are lived in: every so often,
    // each room on its own clock (90 to 330 s, divided by the pace uWindowLife.y), someone may come in or
    // leave, and the light goes on or off over a second.
    float fickle = step(1.0 - uWindowLife.x, hash12(room + 31.0));
    float period = (90.0 + 240.0 * hash12(room + 37.0)) / max(uWindowLife.y, 0.01);
    float clock = uTime / period + hash12(room + 41.0), slot = floor(clock);
    float lit = mix(step(1.0 - onRate, hash12(room + 43.0 + (slot - 1.0) * 7.0)), step(1.0 - onRate, hash12(room + 43.0 + slot * 7.0)), smoothstep(0.0, 1.2 / period, fract(clock)));
    float on = mix(step(1.0 - onRate, hash12(room + 23.0)), lit, fickle);
    // The colour of the light: homes mostly warm bulbs, some cool, the odd blue of a television; an office
    // building one kind of tube throughout, cool white more often than warm. Brightness varies room by room
    // and building by building.
    float tint = hash12(room + 61.0), office = step(2.5, cat);
    vec3 warm = mix(vec3(1.0, 0.6, 0.3), vec3(1.0, 0.82, 0.6), hash12(room + 67.0));
    // (uNightBlue leans the city towards blue: bluer cool lamps, more of them, more rooms in screen light)
    vec3 cool = mix(vec3(1.0, 0.95, 0.86), mix(vec3(0.78, 0.9, 1.0), vec3(0.42, 0.66, 1.0), uNightBlue), hash12(room + 71.0));
    float coolShare = mix(0.25, mix(0.12, 0.95, step(0.35, b2)), office) + 0.45 * uNightBlue;
    vec3 lamp = mix(warm, cool, step(1.0 - coolShare, mix(tint, 0.5 * b3 + 0.5 * tint, office)));
    lamp = mix(lamp, vec3(0.3, 0.55, 1.0), step(0.93 - 0.22 * uNightBlue, tint) * mix(1.0 - office, 1.0, uNightBlue));
    float glow = mix(0.3, 1.35, hash12(room + 1.3)) * mix(0.65, 1.25, b3);

    // glass: mostly a mirror of the sky; the room behind shows through as emitted light
    vec3 glassTint = cat > 4.5 && cat < 5.5 ? mix(vec3(0.2, 0.3, 0.38), vec3(0.3, 0.33, 0.34), fract(seed * 5.7)) : vec3(0.1, 0.11, 0.12);
    vec3 frameCol = fract(seed * 3.3) < 0.5 ? vec3(0.16, 0.17, 0.18) : vec3(0.62, 0.63, 0.63);
    diffuseColor.rgb = mix(diffuseColor.rgb, frameCol, inWin * frame);
    diffuseColor.rgb = mix(diffuseColor.rgb, glassTint, pane);
    gRough = mix(gRough, 0.45, inWin * frame);
    gRough = mix(gRough, 0.05, pane);
    gMetal = mix(gMetal, 0.92, pane);
    gNm = mix(gNm, normalize(vec3((hash12(room + 5.1) - 0.5) * 0.03, (hash12(room + 9.4) - 0.5) * 0.03, 1.0)), inWin);
    // The colonial city's plasterwork, picked out in white against the colour of the walls: a moulded cornice
    // under the roofline with its shadow beneath, a band at the foot of each upper storey, and a surround round
    // each opening (a wider lintel over it). From afar only the cornice and the bands remain.
    if (cat > 1.5 && cat < 2.5) {
      vec3 trimCol = mix(vec3(0.84, 0.81, 0.74), vec3(0.93, 0.9, 0.84), fract(seed * 7.3));
      float wv = max(fwidth(v), 1e-4);
      float cornice = box(v, height - 0.5, height + 0.12, wv);           // (the parapet above it keeps the wall's colour)
      float under = box(v, height - 0.6, height - 0.5, wv) * (1.0 - far);
      float band = row > 0.5 ? box(fy * floorH, -0.02, 0.14, wv) * (1.0 - 0.7 * far) : 0.0;
      float surround = 0.0;
      if (colonial || oldShop) {
        float e2 = min(min(pm.x - wmin.x + 0.13, wmax.x + 0.13 - pm.x), min(pm.y - wmin.y + 0.1, wmax.y + 0.22 - pm.y));
        surround = (1.0 - inWin) * smoothstep(-0.5, 0.5, e2 / max(fwidth(e2), 1e-4)) * valid * (1.0 - far);
      }
      float trim = max(max(cornice, band), surround) * step(0.0, v);
      diffuseColor.rgb = mix(diffuseColor.rgb, trimCol, trim) * (1.0 - 0.3 * under);
    }
    if (colonial) {
      float k = fract(seed * 13.1), leafW = (r.y - r.x) * 0.5;
      vec3 shutterCol = k < 0.3 ? vec3(0.1, 0.3, 0.18) : k < 0.55 ? vec3(0.34, 0.21, 0.11) : k < 0.8 ? vec3(0.86, 0.86, 0.82) : vec3(0.08, 0.28, 0.4);
      float slats = mix(0.72 + 0.28 * smoothstep(0.35, 0.65, fract(pm.y * 9.0)), 0.9, far);
      float open = (box(fx, r.x - leafW, r.x, wx) + box(fx, r.y, r.y + leafW, wx)) * box(fy, r.z, r.w, wy) * valid * (1.0 - closed) * (1.0 - far);
      float leaves = closed * inWin + open;
      diffuseColor.rgb = mix(diffuseColor.rgb, shutterCol * slats, leaves);
      gRough = mix(gRough, 0.75, leaves); gMetal = mix(gMetal, 0.0, leaves);
      gNm = mix(gNm, vec3(0.0, 0.0, 1.0), leaves);
    }
    if (oldShop) {
      // its doors, panelled and painted: shut across some doorways, folded back beside the others with the shop's
      // glass between them
      float k = fract(seed * 13.1 + hash12(room + 3.3) * 0.4);
      vec3 doorCol = k < 0.3 ? vec3(0.1, 0.3, 0.18) : k < 0.55 ? vec3(0.34, 0.21, 0.11) : k < 0.8 ? vec3(0.42, 0.11, 0.09) : vec3(0.08, 0.28, 0.4);
      float lx = fract((fx - r.x) / (r.y - r.x) * 2.0), ly = fy / r.w;    // across one leaf, up the doorway
      float wl = max(fwidth(lx), 1e-4), wly = max(fwidth(ly), 1e-4);
      float panel = box(lx, 0.16, 0.84, wl) * (box(ly, 0.06, 0.42, wly) + box(ly, 0.5, 0.94, wly)) * (1.0 - far);
      float seam = (1.0 - box(lx, 0.025, 0.975, wl)) * (1.0 - far);
      float open = (box(fx, r.x - 0.12, r.x, wx) + box(fx, r.y, r.y + 0.12, wx)) * box(fy, r.z, r.w, wy) * valid * (1.0 - closed) * (1.0 - far);
      float leaves = closed * inWin + open;
      diffuseColor.rgb = mix(diffuseColor.rgb, doorCol * mix(1.0, 0.8, panel * closed) * (1.0 - 0.5 * seam * closed), leaves);
      gRough = mix(gRough, 0.7, leaves); gMetal = mix(gMetal, 0.0, leaves);
      gNm = mix(gNm, vec3(0.0, 0.0, 1.0), leaves);
    }
    float daylight = (1.0 - uNight) * (shop ? 0.3 : cat > 4.5 && cat < 5.5 ? 0.06 : 0.12);
    float power = gridPower(seed);
    gEmissive = pane * interior * (daylight + uNight * on * glow * 1.25 * lamp * power);
    // The houses and the walk-ups of Puerto Rico, as built: concrete, with aluminium louvre windows (ventanas Miami)
    // more often than glass, iron grilles (rejas) over many of them, a concrete sill under each and a hood over some,
    // a panelled front door, the foot of the wall painted darker, and the edge of the roof slab along the top.
    // (They had been coloured boxes with a few dark panes.)
    if ((house || flats) && !shop) {
      float near = 1.0 - far, wxm = wx * cellW, wym = wy * floorH, hk = fract(seed * 19.3);
      if (door) {
        float k = fract(seed * 13.1);
        vec3 doorCol = k < 0.35 ? vec3(0.62, 0.6, 0.56) : k < 0.6 ? vec3(0.2, 0.12, 0.065) : k < 0.8 ? vec3(0.05, 0.15, 0.19) : vec3(0.28, 0.06, 0.05);
        float lx = (fx - r.x) / (r.y - r.x), ly = fy / r.w, wl = max(fwidth(lx), 1e-4), wly = max(fwidth(ly), 1e-4);
        float panel = box(lx, 0.14, 0.86, wl) * (box(ly, 0.08, 0.44, wly) + box(ly, 0.52, 0.92, wly)) * near;
        diffuseColor.rgb = mix(diffuseColor.rgb, doorCol * (1.0 - 0.2 * panel), inWin * (1.0 - frame));
        gRough = mix(gRough, 0.6, inWin); gMetal = mix(gMetal, 0.0, inWin); gNm = mix(gNm, vec3(0.0, 0.0, 1.0), inWin);
        gEmissive *= 1.0 - inWin; pane = 0.0;
      } else {
        float louv = step(hk, house ? 0.72 : 0.42), L = pane * louv;
        float sl = fract(pm.y / 0.105), wsl = max(fwidth(pm.y) / 0.105, 1e-4), gap = 1.0 - box(sl, 0.12, 1.0, wsl);
        float slat = mix(mix(mix(0.45, 1.0, smoothstep(0.12, 0.95, sl)), 0.1, gap), 0.7, smoothstep(0.25, 0.7, wsl));
        float ak = fract(seed * 37.9);
        vec3 alu = ak < 0.5 ? vec3(0.74, 0.75, 0.76) : ak < 0.8 ? vec3(0.88, 0.88, 0.86) : vec3(0.2, 0.15, 0.11);
        diffuseColor.rgb = mix(diffuseColor.rgb, alu * slat, L);
        gRough = mix(gRough, 0.4, L); gMetal = mix(gMetal, ak < 0.5 ? 0.65 : 0.0, L); gNm = mix(gNm, vec3(0.0, 0.0, 1.0), L);
        gEmissive *= 1.0 - 0.72 * L; // (at night the light leaks between the slats)
        pane *= 1.0 - louv;
        // the sill, and over some windows a concrete hood and its shade
        float across = box(pm.x, wmin.x - 0.08, wmax.x + 0.08, wxm), hooded = step(0.5, fract(seed * 29.1));
        float sill = across * box(pm.y, wmin.y - 0.1, wmin.y - 0.01, wym) * valid * near;
        float hood = across * box(pm.y, wmax.y + 0.02, wmax.y + 0.13, wym) * valid * near * hooded;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.7, 0.69, 0.65), max(sill, hood));
        diffuseColor.rgb *= 1.0 - 0.22 * across * box(pm.y, wmin.y - 0.24, wmin.y - 0.1, wym) * valid * near;
        diffuseColor.rgb *= 1.0 - 0.3 * hooded * across * box(pm.y, wmax.y - 0.22, wmax.y + 0.02, wym) * valid * near;
      }
      // rejas: upright bars a hand apart between rails, white or black
      if (hash12(room + 77.0) < (house ? 0.6 : row < 0.5 ? 0.7 : 0.15)) {
        float gx = fract(pm.x / 0.13), wg = max(fwidth(pm.x) / 0.13, 1e-4), mid = (wmin.y + wmax.y) * 0.5;
        float bars = 1.0 - box(gx, 0.08, 0.92, wg);
        float rail = max(max(box(pm.y, wmin.y + 0.03, wmin.y + 0.065, wym), box(pm.y, wmax.y - 0.065, wmax.y - 0.03, wym)), box(pm.y, mid - 0.017, mid + 0.017, wym));
        float G = mix(max(bars, rail), 0.2, smoothstep(0.3, 0.8, wg)) * inWin * (1.0 - smoothstep(0.8, 2.5, wg));
        vec3 iron = fract(seed * 5.1) < 0.6 ? vec3(0.85, 0.85, 0.83) : vec3(0.04, 0.04, 0.045);
        diffuseColor.rgb = mix(diffuseColor.rgb, iron, G);
        gRough = mix(gRough, 0.5, G); gEmissive *= 1.0 - G; pane *= 1.0 - G;
      }
      // the foot of the wall painted darker; the roof slab's edge and the shade under it
      float wvm = max(fwidth(v), 1e-4), plain = 1.0 - inWin;
      diffuseColor.rgb *= 1.0 - 0.2 * (1.0 - smoothstep(0.75 - wvm, 0.75 + wvm, v)) * step(fract(seed * 43.7), 0.55) * plain;
      float slab = box(v, height - 0.2, height + 0.04, wvm);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.6, 0.59, 0.56) * (0.88 + 0.24 * vnoise(st * 0.6 + seed * 9.0)), slab * 0.8);
      diffuseColor.rgb *= 1.0 - 0.24 * box(v, height - 0.5, height - 0.2, wvm) * near;
    }
    // The sun in the glass. Each pane sits a little out of true and float glass is never quite flat, so the
    // mirrored sun is a hot core with a glare around it that wanders from pane to pane as the view moves. The
    // third, wide term is not physics: the true mirror image is only seen from below the sun's own height, and
    // this lets glass facing the sun catch some of its light from the air too.
    {
      vec3 wobble = vec3(vnoise(st * 0.8 + seed * 9.0) - 0.5, vnoise(st * 0.8 + 31.0 + seed * 9.0) - 0.5, 0.0) * 0.035;
      vec3 paneN = normalize(gT * (gNm.x + wobble.x) + gB * (gNm.y + wobble.y) + gN * gNm.z);
      float s = max(dot(reflect(normalize(vWPos - cameraPosition), paneN), uSunDir), 0.0);
      gGlint = pane * uGlintOn * uSunGlint * (pow(s, 1400.0) * 14.0 + pow(s, 90.0) * 0.35 + pow(s, 7.0) * 0.1) * step(0.0, dot(gN, uSunDir));
    }
    // Some towers (more of them as uNightBlue rises) are lit in one colour throughout: their lit rooms shine
    // blue or golden yellow — a few cyan or violet — instead of white. (Window light only: thin lines of light
    // along edges and floors shimmer at a distance.)
    {
      float pickA = fract(seed * 31.7), hue = fract(seed * 47.3);
      float accent = tall * step(0.7 - 0.45 * uNightBlue, pickA) * uNight;
      vec3 accentCol = hue < 0.42 ? vec3(0.12, 0.38, 1.0) : hue < 0.76 ? vec3(1.0, 0.72, 0.16) : hue < 0.89 ? vec3(0.1, 0.85, 1.0) : vec3(0.75, 0.3, 1.0);
      gEmissive = mix(gEmissive, accentCol * dot(gEmissive, vec3(0.9)), accent * 0.8);
    }
    // The city in the glass of a tower at night. The mirrored view ray is followed down to street level, where
    // the lights of the city lie as a field of points fixed to the ground (a lamp or a window every 26 m or
    // so, warm or cool), so the reflection slides over the glass as the view moves, as a real one does.
    if (tall > 0.0 && uNight > 0.01 && uCityGlass > 0.0) {
      vec3 paneN = normalize(gT * gNm.x + gB * gNm.y + gN * gNm.z), R = reflect(V, paneN);
      float fresnel = 0.1 + 0.9 * pow(1.0 - max(dot(-V, paneN), 0.0), 4.0);
      vec3 city = vec3(0.0);
      if (R.y < -0.015 && vWPos.y > 12.5) {                         // (glass lower than the street lights mirrors none)
        float reach = (vWPos.y - 12.0) / -R.y;                      // metres along the ray to street level
        vec2 g = (vWPos.xz + R.xz * reach) / 26.0, cell = floor(g);
        vec2 at = vec2(hash12(cell + 3.1), hash12(cell + 7.7));
        float d = length(fract(g) - at) * 26.0, kind = hash12(cell + 13.0);
        float spot = exp(-d * d / (3.0 + reach * 0.03)) * step(0.3, kind);
        vec3 tintC = kind > 0.8 - 0.3 * uNightBlue ? mix(vec3(0.8, 0.9, 1.0), vec3(0.4, 0.65, 1.0), uNightBlue) : kind > 0.42 && kind < 0.5 ? vec3(1.0, 0.25, 0.2) : vec3(1.0, 0.72, 0.42);
        city = tintC * spot * 5.0 / (1.0 + reach * reach / 4.0e5);
        city += vec3(1.0, 0.75, 0.5) * 0.035 * smoothstep(0.0, 900.0, reach);  // and their haze towards the horizon
      }
      gEmissive += city * fresnel * pane * tall * uNight * uCityGlass * (1.0 - on * 0.9) * (0.25 + 0.75 * power);
    }
    // (one NaN or infinite pixel here and the bloom spreads it over the whole frame: never let one out)
    if (any(isnan(gEmissive)) || any(isinf(gEmissive))) gEmissive = vec3(0.0);
    gPane = pane * (1.0 - 0.7 * far) * (1.0 - 0.85 * uNight * on); // (a lit room shows itself, not a reflection)
    // the lintel shades the top of the opening
    diffuseColor.rgb *= 1.0 - 0.35 * inWin * (1.0 - smoothstep(0.0, 0.18, wmax.y - pm.y)) * (1.0 - far);

    // sign band over shopfronts: a painted board with dark letters, or now and then a dark one with light letters,
    // and the shop's trade on it, a word from the atlas (shopWords) centred at a fixed share of the board's height
    if (shop) {
      float sign = box(fy, 0.84, 0.985, wy) * box(fx, 0.03, 0.97, wx) * valid * step(0.25, hash12(room + 57.0));
      if (sign > 0.0) { // (the board only: the rest of the shop front skips the lettering)
        float dark = step(0.72, hash12(room + 83.0));
        vec3 hc = hue(hash12(room + 71.0));
        vec3 sc = dark > 0.5 ? hc * 0.22 + 0.025 : mix(hc, vec3(0.93), 0.35 + 0.35 * step(0.45, hash12(room + 89.0))); // (painted boards, not neon)
        vec3 ink = dark > 0.5 ? vec3(0.95, 0.9, 0.78) : mix(hc * 0.3, vec3(0.05), 0.55);
        float k = (0.94 * cellW) / (0.145 * floorH) / 8.0;                // the board's width to height, over the atlas row's 8
        vec2 b = vec2((fx - 0.5) / 0.94, (fy - 0.84) / 0.145);            // across the board -0.5..0.5, up it 0..1
        vec2 auv = vec2(0.5 + b.x * k, (floor(hash12(room + 97.0) * 32.0) + 1.0 - b.y) / 32.0);
        float letters = textureGrad(uShopWords, auv, vec2(gu.x * k, -gf.x / 32.0) / vec2(0.94, 0.145), vec2(gu.y * k, -gf.y / 32.0) / vec2(0.94, 0.145)).r
          * step(0.0, auv.x) * step(auv.x, 1.0) * step(0.0, b.y) * step(b.y, 1.0);
        vec3 face = mix(sc, ink, letters);
        diffuseColor.rgb = mix(diffuseColor.rgb, face * 0.75, sign);
        gEmissive += sign * face * uNight * 0.7 * step(0.33, hash12(room + 61.0)) * gridPower(seed); // (lit boards, not light boxes: the pale ones burnt out white; a third unlit)
        gRough = mix(gRough, 0.4, sign);
      }
    }
  }
}
`;

const NO_PHOTO = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
NO_PHOTO.needsUpdate = true;

// One instance per tile that has a wall photo atlas (they share the program); set it with material.userData.photo.
// The real wall, from a tile's wall photo atlas where one is compiled: too smeared to stand in front of, right from across the city.
const PHOTO_PARS = /* glsl */ `
uniform sampler2D uPhoto;
uniform float uPhotoOn;
uniform vec2 uPhotoRange;
uniform float uPhotoMix;
varying vec2 vPhoto;
`;
const PHOTO_MAIN = /* glsl */ `
{
  vec3 photo = texture2D(uPhoto, vPhoto).rgb; // (sampled outside the branch: derivatives)
  float k = uPhotoOn * uPhotoMix * step(0.0, vPhoto.x) * smoothstep(uPhotoRange.x, uPhotoRange.y, distance(cameraPosition, vWPos));
  diffuseColor.rgb = mix(diffuseColor.rgb, photo * 1.12, k);
  gRough = mix(gRough, 0.85, k);
  gMetal *= 1.0 - k;
}
`;
// A blue tarp over a damaged roof, where synthetic training images ask for one (src/synth: aSynth, src/synth/tarp.js).
// Polyethylene, creased along its length, darker where it is weighted down at the edges.
const TARP_MAIN = /* glsl */ `
if (synthTarp(vWPos, vSynth, vBldg.z) > 0.5) {
  float u = synthTarpU(vWPos, vSynth), crease = 0.5 + 0.5 * sin(u * 4.7 + vnoise(vWPos.xz * 0.6) * 2.5);
  vec3 blue = mix(vec3(0.010, 0.075, 0.33), vec3(0.025, 0.13, 0.46), crease) * (0.92 + 0.16 * vnoise(vWPos.xz * 2.3));
  diffuseColor.rgb = blue;
  gRough = 0.45; gMetal = 0.0; gEmissive = vec3(0.0); gPane = 0.0; gGlint = vec3(0.0);
  gNm = normalize(vec3(cos(u * 4.7) * 0.25, 0.0, 1.0));
}
`;

// The trades on the shopfronts' sign bands (FACADE_MAIN): a column of 32 words, one to a row of 512 x 64 pixels,
// white on black, centred and kept within the middle 240 pixels so a narrow board still shows the whole of it.
// Drawn once, when the first facade compiles.
const SHOP_WORDS = [
  'FARMACIA', 'PANADERÍA', 'COLMADO', 'BARBERÍA', 'JOYERÍA', 'CAFÉ', 'RESTAURANTE', 'LIBRERÍA',
  'BOUTIQUE', 'GALERÍA', 'HELADOS', 'ARTESANÍAS', 'SOUVENIRS', 'ÓPTICA', 'FERRETERÍA', 'ZAPATERÍA',
  'LAVANDERÍA', 'PIZZERÍA', 'REPOSTERÍA', 'FLORISTERÍA', 'MODAS', 'LECHONERA', 'BAR', 'CELULARES',
  'MUEBLERÍA', 'PERFUMERÍA', 'BAZAR', 'LICORES', 'BODEGA', 'SEGUROS', 'TIENDA', 'CAFETERÍA',
];
let shopWordsTexture = null;
function shopWords() {
  if (shopWordsTexture) return shopWordsTexture;
  const W = 512, R = 64, canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = R * SHOP_WORDS.length;
  const g = canvas.getContext('2d');
  g.fillStyle = '#000'; g.fillRect(0, 0, W, canvas.height);
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
  SHOP_WORDS.forEach((w, i) => {
    // (a third in a serif, the old city's lettering; the rest in a heavy condensed sans)
    g.font = i % 3 === 1 ? 'bold 34px Georgia, "Times New Roman", serif' : '800 38px "Avenir Next Condensed", "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    const tw = g.measureText(w).width, fit = Math.min(1, 240 / tw);
    g.save(); g.translate(W / 2, i * R + R / 2 + 2); g.scale(fit, 1); g.fillText(w, 0, 0); g.restore();
  });
  const t = new THREE.CanvasTexture(canvas);
  t.flipY = false; t.colorSpace = THREE.NoColorSpace; t.anisotropy = 8;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  return (shopWordsTexture = t);
}

function facadeMaterial(tex) {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0 });
  m.userData.photo = { value: NO_PHOTO }; m.userData.photoOn = { value: 0 };
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uLampOn: { value: 0 }, uLampMap: shared.uLampMap, // (no lamp light on buildings; the sampler still needs its texture)
      uPhoto: m.userData.photo, uPhotoOn: m.userData.photoOn, uPhotoRange: shared.uPhotoRange, uPhotoMix: shared.uPhotoMix,
      uNight: shared.uNight, uTime: shared.uTime, uWindowLife: shared.uWindowLife, uCityGlass: shared.uCityGlass, uNightBlue: shared.uNightBlue, uGrid: shared.uGrid, uSunDir: shared.uSunDir, uSunGlint: shared.uSunGlint, uGlintOn: shared.uGlintOn, uWallAlb: { value: tex.wall.albedo }, uWallNor: { value: tex.wall.normal },
      uWallScale: { value: tex.wall.scales }, uWallDetail: { value: tex.wall.details }, uShopWords: { value: shopWords() },
    });
    // (vSynth is the same at every vertex of a building, so it is not `flat`: on Chrome's Metal backend a flat
    // varying anywhere in the program has every draw's indices rewritten, or made, first (GL's provoking vertex is
    // the last, Metal's the first), a compute pass and a buffer per draw, some 1 ms a frame over Hato Rey's towers.
    // synthTarp rounds the one component read as an integer.)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute vec4 aFacade;\nattribute vec4 aBldg;\nattribute vec2 aPhoto;\nattribute vec4 aSynth;\nvarying vec4 vFacade;\nvarying vec4 vBldg;\nvarying vec2 vPhoto;\nvarying vec4 vSynth;\n${WORLD_VARYINGS_VERT}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvFacade = aFacade;\nvBldg = aBldg;\nvPhoto = aPhoto;\nvSynth = aSynth;\n${WORLD_VARYINGS_SET}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FACADE_PARS + PHOTO_PARS + 'varying vec4 vSynth;\n' + TARP_GLSL)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FACADE_MAIN + PHOTO_MAIN + TARP_MAIN)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = gRough;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = gMetal;')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + APPLY_NORMAL)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += gEmissive;')
      // (the direct diffuse light is zero in shadow: it tells whether the sun reaches this pane)
      .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\nreflectedLight.directSpecular += gGlint * smoothstep(0.0, 0.002, dot(reflectedLight.directDiffuse, vec3(0.333)));')
      .replace('#include <opaque_fragment>', '#include <opaque_fragment>\ngl_FragColor.a = 1.0 - 0.95 * gPane;');
  };
  m.customProgramCacheKey = () => 'facade-v33';
  return m;
}

// ---------------------------------------------------------------- ground
const ROAD_WEAR = /* glsl */ `
// The asphalt's wear and repairs (after mrdoob's road material in slop-newyork, MIT): hairline block cracking in the
// worn stretches, utility-cut patches and trenches with tar-sealed edges (fresh and dark, or old and pale), potholes,
// tar snakes over the wider cracks, oil drips. Each is traced only while it is wider than a pixel, then settles to its
// mean. wxz: world position; px: metres a pixel spans.
// (smoothstep with its edges either way round: GLSL leaves a reversed smoothstep undefined)
float rss(float a, float b, float x) { float t = clamp((x - a) / (b - a), 0.0, 1.0); return t * t * (3.0 - 2.0 * t); }
float voronoiBorder(vec2 p) {
  vec2 ip = floor(p), fp = fract(p);
  float f1 = 8.0, f2 = 8.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 id = ip + vec2(float(i), float(j));
    vec2 site = vec2(float(i), float(j)) + vec2(hash12(id), hash12(id + vec2(37.1, 11.7))) * 0.8 + 0.1;
    float d = length(fp - site);
    f2 = min(f2, max(f1, d)); f1 = min(f1, d);
  }
  return (f2 - f1) * 0.5;
}
// x: crack coverage, y: signed distance to a patch's edge (< 0 inside), z: pothole (0..1), w: 1 where the cell has a patch
vec4 roadWear(vec2 wxz, float px) {
  float worn = rss(0.5, 0.78, vnoise(wxz * 0.045 + 71.0));
  float crack = 0.0;
  if (worn > 0.001 && px < 0.04) {
    vec2 warp = (vec2(vnoise(wxz * 2.7), vnoise(wxz * 2.7 + 13.0)) - 0.5) * 0.35;
    float border = voronoiBorder(wxz / 0.55 + warp) * 0.55;
    float width = worn * 0.0016 + 0.0012, eff = max(width, px * 0.6);
    crack = (1.0 - rss(eff, eff + px, border)) * (width / eff) * worn * rss(0.04, 0.015, px);
  }
  vec2 pCell = floor(wxz / 11.0);
  float hasPatch = step(0.5, hash12(pCell + vec2(3.7, 8.1))), trench = step(0.6, hash12(pCell + vec2(2.9, 6.3))), alongX = step(0.5, hash12(pCell + vec2(5.5, 9.9)));
  vec2 pCentre = (pCell + 0.5 + (vec2(hash12(pCell + vec2(1.3, 5.9)), hash12(pCell + vec2(9.2, 2.4))) - 0.5) * mix(0.4, 0.08, trench)) * 11.0;
  vec2 cutHalf = vec2(hash12(pCell + vec2(4.4, 0.6)) * 1.8 + 0.6, hash12(pCell + vec2(7.8, 3.1)) * 1.4 + 0.5);
  float trenchLong = hash12(pCell + vec2(0.7, 4.8)) * 2.0 + 2.4, trenchNarrow = hash12(pCell + vec2(6.6, 7.2)) * 0.25 + 0.3;
  vec2 pHalf = mix(cutHalf, mix(vec2(trenchNarrow, trenchLong), vec2(trenchLong, trenchNarrow), alongX), trench);
  vec2 pq = abs(wxz - pCentre) - pHalf;
  float patchDist = max(pq.x, pq.y);
  vec2 hCell = floor(wxz / 7.0);
  vec2 hCentre = (hCell + vec2(hash12(hCell + vec2(2.2, 7.7)), hash12(hCell + vec2(6.1, 1.9))) * 0.6 + 0.2) * 7.0;
  float hRadius = hash12(hCell + vec2(5.3, 4.2)) * 0.24 + 0.12;
  float hDist = length(wxz - hCentre) * ((vnoise(wxz * 6.0) - 0.5) * 0.5 + 1.0);
  float hasHole = step(0.975 - worn * 0.12, hash12(hCell + vec2(8.8, 0.3)));
  float pothole = rss(hRadius + px, hRadius * 0.35, hDist) * hasHole;
  return vec4(crack * (1.0 - step(patchDist, 0.0) * hasPatch), patchDist, pothole, hasPatch);
}
float roadTarSnakes(vec2 wxz, float px) {
  float zone = rss(0.3, 0.48, vnoise(wxz * 0.03 + 17.0));
  if (zone < 0.001 || px > 0.12) return 0.0;
  vec2 warp = (vec2(vnoise(wxz * 0.9), vnoise(wxz * 0.9 + 31.0)) - 0.5) * 0.6;
  float border = voronoiBorder(wxz / 2.4 + warp) * 2.4;
  float keep = rss(0.38, 0.5, vnoise(wxz * 0.6 + 5.0));
  float width = vnoise(wxz * 1.7 + 9.0) * 0.012 + 0.014, eff = max(width, px * 0.6);
  return (1.0 - rss(eff, eff + px, border)) * (width / eff) * zone * keep * rss(0.12, 0.06, px);
}
`;

// Terrain and road surfaces: vertex colour x texture detail, layer from the aLayer attribute
// (roads) or fixed (terrain).
const GROUND_PARS = /* glsl */ `
uniform sampler2DArray uGroundAlb;
uniform sampler2DArray uGroundNor;
uniform float uGroundScale[6];
uniform float uFixedLayer;
uniform sampler2D uOrtho;
uniform vec4 uOrthoRect;
uniform float uOrthoOn;
uniform float uTime;
uniform sampler2D uShore;
uniform vec4 uShoreRect;
uniform vec3 uSunDir;
uniform vec3 uSunGlint;
uniform float uDark;
uniform float uNight;
uniform vec4 uGrid;
uniform sampler2D uNightRoads;
uniform vec4 uNightRoadsRect;
varying float vLayer;
varying vec3 vWPos;
varying vec3 vWNrm;
vec3 gT, gB, gN, gNm;
float gRough;
float gMirror = 0.0; // how much of a mirror this fragment is: water (written to alpha for the reflection pass)
vec3 gGlint = vec3(0.0), gSheen = vec3(0.0); // the sun in the water, where it reaches; the sky round a low sun in it
float gLampGain = 1.0; // the share of the street lamps' light it takes (LAMP_GAIN, on the tiles' ground)
float gSand = 0.0;      // how much it is a beach's sand (a beach area, or open ground the photo shows bright and warm)
float gVeg = 0.0;       // how much it is grass the photo shows (open ground)
${NOISE}
${ROAD_WEAR}
`;
const GROUND_MAIN = /* glsl */ `
{
  gN = normalize(vWNrm);
  gT = normalize(cross(gN, vec3(0.0, 0.0, 1.0)) + vec3(1e-4, 0.0, 0.0));
  gB = cross(gT, gN); // +z on flat ground, matching the texture's v axis
  vec3 tint = diffuseColor.rgb;
  float layer = uFixedLayer >= 0.0 ? uFixedLayer : floor(vLayer + 0.5);
  bool water = layer > 5.5;
  layer = min(layer, 5.0);
  // (grass under a street lamp took its full light and stood out lime green in the night: it takes half)
  gLampGain = water ? 0.3 : abs(layer - 2.0) < 0.5 ? 0.5 : 1.0; // (and water: a pool under a lamp glowed cyan, the brightest thing in the night)
  float sc = uGroundScale[int(layer)];
  vec2 st = abs(gN.y) > 0.5 ? vWPos.xz : vec2(vWPos.x + vWPos.z, vWPos.y);
  vec3 a = texture(uGroundAlb, vec3(st / sc, layer)).rgb * 2.0;
  // a second, larger sample hides the repeat
  vec3 b = texture(uGroundAlb, vec3(st / (sc * 3.7) + 0.37, layer)).rgb * 2.0;
  float blotch = vnoise(st * 0.045);
  diffuseColor.rgb *= mix(a, b, 0.4) * (0.86 + 0.28 * blotch);
  gNm = texture(uGroundNor, vec3(st / sc, layer)).xyz * 2.0 - 1.0;
  gNm = normalize(vec3(gNm.x * 0.8, -gNm.y * 0.8, gNm.z)); // (green up the image, rows down v: as the walls')
  gRough = layer < 0.5 ? 0.86 - 0.12 * blotch : layer > 4.5 ? 0.62 - 0.1 * blotch : 0.93; // (worn adoquines have a sheen)
  // the asphalt of the roads (not the open ground's paving): worn, cracked and patched, the odd pothole (ROAD_WEAR)
  // (the pixel's size taken outside the branch: derivatives need every pixel round it to take them)
  float roadPx = max(length(fwidth(vWPos.xz)), 1e-4);
  if (layer < 0.5 && uFixedLayer < 0.0) {
    vec2 wxz = vWPos.xz;
    float px = roadPx;
    vec4 wear = roadWear(wxz, px);
    float patchCover = rss(px, -px, wear.y) * wear.w;
    float sealW = max(0.022, px * 0.75), patchSeal = (1.0 - rss(sealW, sealW + px, abs(wear.y))) * (0.022 / sealW) * wear.w;
    float fresh = step(0.55, hash12(floor(wxz / 11.0) + vec2(12.9, 6.6)));
    float chips = mix(0.035, rss(0.72, 0.8, vnoise(wxz * 30.0)), rss(0.03, 0.012, px));
    float tar = roadTarSnakes(wxz, px) * (1.0 - patchCover);
    vec2 oilCell = floor(wxz / 2.5);
    vec2 oilCentre = (oilCell + vec2(hash12(oilCell + vec2(4.1, 2.2)), hash12(oilCell + vec2(8.3, 6.7))) * 0.6 + 0.2) * 2.5;
    float oilDist = length(wxz - oilCentre) * ((vnoise(wxz * 5.0) - 0.5) * 0.8 + 1.0), oilR = hash12(oilCell + vec2(1.9, 9.4)) * 0.25 + 0.1;
    float oil = rss(oilR + px, oilR * 0.3, oilDist) * step(0.66, hash12(oilCell + vec2(7.7, 3.3))) * (hash12(oilCell + vec2(2.6, 5.1)) * 0.6 + 0.4);
    vec3 base = diffuseColor.rgb;
    vec3 patchCol = mix(mix(base, vec3(dot(base, vec3(0.33))) * 1.25, 0.45) * 1.06, base * 0.62, fresh);
    diffuseColor.rgb = mix(base, patchCol, patchCover) * (1.0 - patchSeal * 0.5) + chips * 0.02 * (1.0 - patchCover * fresh);
    diffuseColor.rgb *= (1.0 - tar * 0.62) * (1.0 - oil * 0.45) * (1.0 - wear.x * 0.65) * (1.0 - wear.z * 0.45);
    gRough = clamp(gRough - patchSeal * 0.3 - tar * 0.38 - oil * 0.18 - patchCover * fresh * 0.06 + wear.z * 0.06, 0.3, 1.0);
  }
  // the open ground (not roads, which have their own surface) shows the aerial photo: car parks, yards, gardens
  if (uFixedLayer >= 0.0 && uOrthoOn > 0.5) {
    vec2 ouv = (vWPos.xz - uOrthoRect.xy) / uOrthoRect.zw;
    if (ouv.x > 0.0 && ouv.x < 1.0 && ouv.y > 0.0 && ouv.y < 1.0) {
      vec3 photo = texture2D(uOrtho, vec2(ouv.x, 1.0 - ouv.y)).rgb;
      // The photo is five metres to the pixel: shown as it is, it was smooth blots of colour, and taken as albedo
      // (a photograph is exposed to be seen) it lit up pale. The open lots of an industrial park lay like a field
      // of snow at midday, and at dawn a car park read as a beach and a lagoon. Here it only says what the ground
      // is: grass where it is green, bare earth where it is warm, paving where it is grey (the white of a roof the
      // map has no building for among them). Each is drawn in its own texture at a reflectance it could have,
      // lighter or darker as the photo is, with a little of the photo's own colour.
      vec2 gst = st / uGroundScale[2], dst = st / uGroundScale[3], pst = st / uGroundScale[0];
      float veg = smoothstep(-0.005, 0.04, photo.g - max(photo.r, photo.b));
      gVeg = veg;
      float warm = (1.0 - veg) * smoothstep(0.004, 0.04, photo.r - photo.b);
      gSand = warm * smoothstep(0.25, 0.5, dot(photo, vec3(0.3, 0.59, 0.11)));
      float pl = dot(photo, vec3(0.3, 0.59, 0.11)), lit = smoothstep(0.03, 0.55, pl);
      vec3 grassTex = texture(uGroundAlb, vec3(gst, 2.0)).rgb * 2.0, dirtTex = texture(uGroundAlb, vec3(dst, 3.0)).rgb * 2.0;
      // (paving that is light in the photo is concrete, a yard or a driveway, in slabs with their joints; only the dark
      // is asphalt: every yard between the houses had been a cracked car park)
      vec3 gn = normalize(cross(dFdx(vWPos), dFdy(vWPos)));                       // (slabs are laid on the level, and not on a lawn)
      float slabbed = smoothstep(0.07, 0.2, pl) * (1.0 - smoothstep(0.0, 0.4, veg)) * (1.0 - smoothstep(0.0, 0.3, warm)) * smoothstep(0.965, 0.992, abs(gn.y));
      vec3 paveTex = mix(texture(uGroundAlb, vec3(pst, 0.0)).rgb, texture(uGroundAlb, vec3(dst, 3.0)).rgb, slabbed) * 2.0;
      vec3 grassCol = mix(vec3(0.042, 0.064, 0.024), vec3(0.115, 0.16, 0.052), lit);   // under trees .. open lawn
      vec3 dirtCol = mix(vec3(0.105, 0.082, 0.058), vec3(0.285, 0.22, 0.15), lit);
      vec3 paveCol = mix(vec3(0.082, 0.082, 0.078), vec3(0.34, 0.335, 0.32), lit);
      vec3 cls = mix(mix(paveCol * paveTex, dirtCol * dirtTex, warm), grassCol * grassTex, veg);
      // (and broken up at 3 m and 12 m wherever a pixel is finer than that)
      float px = max(max(fwidth(st.x), fwidth(st.y)), 1e-3);
      float detail = mix(1.0, 0.8 + 0.4 * vnoise(st * 0.33), 1.0 - smoothstep(0.7, 3.0, px))
                   * mix(1.0, 0.85 + 0.3 * vnoise(st * 0.083 + 7.1), 1.0 - smoothstep(3.0, 12.0, px)) * (0.92 + 0.16 * blotch);
      vec2 jq = vWPos.xz / 3.2, jf = abs(fract(jq) - 0.5), jw = fwidth(jq);
      float joint = (1.0 - smoothstep(0.0, 0.012 + jw.x, 0.5 - jf.x)) + (1.0 - smoothstep(0.0, 0.012 + jw.y, 0.5 - jf.y));
      float slabTone = 0.93 + 0.14 * hash12(floor(jq) + 3.7);
      cls *= mix(1.0, 1.45 * slabTone * (1.0 - 0.3 * min(joint, 1.0) * (1.0 - smoothstep(0.03, 0.25, max(jw.x, jw.y)))), slabbed);
      diffuseColor.rgb = mix(cls, photo * 0.55, 0.2) * detail;
      gNm = mix(mix(texture(uGroundNor, vec3(pst, 0.0)).xyz, texture(uGroundNor, vec3(dst, 3.0)).xyz, warm), texture(uGroundNor, vec3(gst, 2.0)).xyz, veg) * 2.0 - 1.0;
      gNm = normalize(vec3(gNm.x * 0.55, -gNm.y * 0.55, gNm.z));
    }
  }
  // Grass is not one green: patches tens of metres across burnt toward straw where it is dry, and others darker and
  // lusher (a park or a lawn had been a single even green from the air, like baize)
  float grassy = abs(layer - 2.0) < 0.5 && uFixedLayer < 0.0 ? 1.0 : gVeg;
  if (grassy > 0.01 && !water) {
    vec2 q = vWPos.xz;
    float dry = smoothstep(0.5, 0.78, 0.65 * vnoise(q * 0.011 + 3.1) + 0.35 * vnoise(q * 0.047 + 8.2));
    float lush = smoothstep(0.55, 0.85, vnoise(q * 0.019 + 1.7)) * (1.0 - dry);
    vec3 g = diffuseColor.rgb;
    float lum = dot(g, vec3(0.3, 0.59, 0.11));
    g = mix(g, lum * vec3(1.5, 1.18, 0.5), dry * 0.6);   // straw
    g = mix(g, g * vec3(0.75, 0.88, 0.68), lush * 0.6);  // deep green
    diffuseColor.rgb = mix(diffuseColor.rgb, g, grassy);
  }
  // A beach: the sand below the reach of the waves is wet, darker and with a sheen, and the last of each wave
  // runs up it as a thin edge of foam and drains back. (The sand had been one dry cream plane to the waterline.)
  if (abs(layer - 4.0) < 0.5) gSand = 1.0;
  if (!water && gSand > 0.01 && vWPos.y < 1.2) {
    float lvl = vWPos.y + 0.12 * (vnoise(st * 0.13) - 0.5);
    float wetSand = (1.0 - smoothstep(0.35, 0.95, lvl)) * gSand;
    diffuseColor.rgb *= mix(vec3(1.0), vec3(0.4, 0.38, 0.36), wetSand);
    gRough = mix(gRough, 0.28, wetSand);
    float reach = 0.1 + 0.2 * (0.5 + 0.5 * sin(uTime * 0.45 + vnoise(st * 0.05) * 6.0));
    float swash = smoothstep(reach - 0.05, reach - 0.01, lvl) * (1.0 - smoothstep(reach - 0.01, reach + 0.02, lvl));
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.75, 0.78, 0.78), gSand * swash * smoothstep(0.35, 0.7, vnoise(st * 0.6 + uTime * 0.2)));
  }
  if (water) {
    // Which water, told by its colour (meshing.js): the open sea and the bay, a lagoon or a river, or a pool
    float pool = step(0.3, tint.b), sea = (1.0 - pool) * step(0.12, tint.b);
    vec2 p = vWPos.xz;
    float px = max(max(fwidth(p.x), fwidth(p.y)), 1e-3);         // metres one pixel spans here
    // metres to the nearest land, and how open to the ocean (water.js); open water where the map does not reach
    vec2 suv = (p - uShoreRect.xy) / max(uShoreRect.zw, vec2(1.0));
    bool mapped = suv.x > 0.0 && suv.x < 1.0 && suv.y > 0.0 && suv.y < 1.0;
    vec2 sh = mapped ? texture2D(uShore, suv).rg : vec2(1.0);
    float shore = sh.r * 510.0, open = sea * smoothstep(0.2, 0.75, sh.g);
    float calm = mix(mix(0.3, 1.0, open), 0.07, pool);           // how big its waves are
    // The waves: the trade-wind sea from the east-northeast running west-southwest, as a sum of crests from 40 m
    // down to a hand's breadth, each one left out before it is too fine for its pixel (no shimmer far off). The
    // crests bend and the swell rises and falls from place to place, so no stretch of sea repeats the next.
    // Their slopes give the normal; the sun is mirrored in them.
    vec2 slope = vec2(0.0);
    vec2 warp = (vec2(vnoise(p * 0.004), vnoise(p * 0.004 + 17.3)) - 0.5) * 140.0;
    float swell = 0.5 + vnoise(p * 0.011 + vec2(uTime * 0.012, 0.0));
    for (int i = 0; i < 9; i++) {
      float fi = float(i), len = 40.0 * pow(0.62, fi);
      float ang = 2.76 + 1.25 * (fract(sin(fi * 12.9898 + 4.1) * 43758.5453) - 0.5); // direction of travel (x east, z south)
      vec2 dir = vec2(cos(ang), sin(ang));
      float k = 6.2832 / len, w = sqrt(9.81 * k);
      // (the longest crests gentler: at their full height, from the air, the sea near the shore lay in even
      // parallel bands like corduroy)
      float steep = mix(0.03, 0.085, fi / 8.0) * (1.0 - smoothstep(len * 0.12, len * 0.4, px)) * (i < 4 ? swell : 1.0) * (i < 3 ? 0.55 : 1.0);
      slope += dir * steep * cos(k * dot(dir, p + warp * (1.0 - fi / 9.0)) - w * uTime + fi * 1.7);
    }
    {
      // and a cross-chop that breaks the crests up
      vec2 q = p * 0.7 + vec2(uTime * 0.31, -uTime * 0.17);
      float n0 = vnoise(q), nx = vnoise(q + vec2(0.15, 0.0)), nz = vnoise(q + vec2(0.0, 0.15));
      slope += vec2(nx - n0, nz - n0) * 0.5 * (1.0 - smoothstep(0.06, 0.25, px));
    }
    slope *= calm;
    // The colour of the water itself: a deep Atlantic blue offshore, turquoise over the sand of the shallows;
    // lagoons and rivers darker and greener, pools their own blue
    // (the turquoise only where the shallows are open to the ocean: the bay, a harbour, its water greener and
    // darker; it had been a lagoon's turquoise beside the navy Atlantic)
    float harbour = sea * (1.0 - smoothstep(0.15, 0.6, sh.g));
    float shallow = sea * (1.0 - harbour) * (1.0 - smoothstep(4.0, 120.0, shore + 30.0 * (vnoise(p * 0.02) - 0.5)));
    vec3 body = mix(vec3(0.0035, 0.026, 0.07), vec3(0.02, 0.16, 0.18), shallow * shallow);
    body = mix(body, vec3(0.007, 0.04, 0.05), harbour * 0.8);
    body = mix(body, mix(tint * vec3(0.5, 0.6, 0.55), tint, pool), 1.0 - sea);
    // The surf, where the ocean reaches the shore (the north coast takes the Atlantic swell; the bay and the
    // lagoons lie still): broken lines of white water rolling in, and the wash at the edge
    float foam = 0.0;
    if (open > 0.0 && shore < 60.0) {
      float n = vnoise(p * 0.035 + vec2(uTime * 0.02, 0.0)), fine = vnoise(p * 0.55 + vec2(-uTime * 0.25, uTime * 0.1));
      float band = fract(shore / 24.0 + uTime * 0.055 + n * 1.6);
      float crest = smoothstep(0.0, 0.03, band) * (1.0 - smoothstep(0.03, 0.3, band));
      foam = crest * (1.0 - smoothstep(8.0, 42.0, shore)) * smoothstep(0.4, 0.85, 0.65 * fine + 0.6 * n);
      foam = max(foam, (1.0 - smoothstep(2.0, 10.0, shore)) * smoothstep(0.3, 0.7, fine));
      foam *= open * (1.0 - smoothstep(0.6, 4.0, px) * 0.5);
    }
    diffuseColor.rgb = mix(body, vec3(0.78, 0.82, 0.82), foam);
    gNm = normalize(mix(vec3(-slope, 1.0), vec3(0.0, 0.0, 1.0), foam));
    // smooth up close; far off the waves are finer than a pixel and the sun's glitter spreads into a broad path
    gRough = mix(mix(0.07, 0.22, smoothstep(0.3, 6.0, px)), 0.65, foam);
    vec3 V = normalize(cameraPosition - vWPos);
    float c = clamp(V.y, 0.0, 1.0), fresnel = 0.02 + 0.98 * pow(1.0 - c, 5.0);
    {
      // The sun in the waves: a facet here and there turned just so throws it back, sparks up close that merge
      // into the glitter path towards the horizon. And with the sun low, the sea takes the colour of the sky
      // around it (the environment map's sky does not have the sunset in it).
      vec3 n = normalize(gT * gNm.x + gB * gNm.y + gN * gNm.z);
      float s = max(dot(reflect(-V, n), uSunDir), 0.0), sharp = mix(1600.0, 40.0, smoothstep(0.3, 25.0, px));
      gGlint = uSunGlint * pow(s, sharp) * (sharp + 1.0) * 0.006 * mix(0.25, 1.0, fresnel) * (1.0 - foam) * step(0.0, uSunDir.y);
      vec3 R = reflect(-V, n);
      float fw = 0.02 + 0.98 * pow(1.0 - max(dot(V, n), 0.0), 5.0); // (by the wave's own face: the waves show)
      float toward = pow(max(dot(normalize(R.xz + 1e-5), normalize(uSunDir.xz + 1e-5)), 0.0), 5.0);
      gSheen = uSunGlint * 0.05 * toward * fw * (1.0 - smoothstep(0.02, 0.4, uSunDir.y)) * (1.0 - foam);
      // by night the waves mirror the navy of the night sky (atmosphere.js draws it after the environment map
      // is made, so the map is near black), and the glow of the city low over the horizon
      float low = 1.0 - smoothstep(0.0, 0.35, R.y);
      // (no brighter than the sky it mirrors: with more of the city's glow in it, the sea at night lay lighter than
      // the sky above the horizon, mauve, a sheet of fog)
      gSheen += fw * uDark * (vec3(0.018, 0.031, 0.068) + vec3(0.016, 0.011, 0.007) * low * low) * (1.0 - foam);
    }
    // the reflection pass (reflections.js) mirrors the city in it, by water's Fresnel
    // (looked down on, water mirrors next to nothing: those pixels are left out of the pass, which saves it the work)
    gMirror = fresnel * smoothstep(0.03, 0.06, fresnel) * (1.0 - foam) * (1.0 - 0.6 * pool);
  }
}
`;

// Beyond the lamp light map (lamplight.js draws it round what the view looks at, up to 2.4 km across), the tiles
// that are in kept no light at night: from the air they were black holes in the city, their edges stepped tile by
// tile, among the distant ground's lit streets (far.js). Out there their streets take the same lines of light.
const FAR_STREETS = /* glsl */ `
{
  vec2 lu = vec2(vWPos.x - uLampRect.x, uLampRect.y - vWPos.z) / (2.0 * uLampRect.z) + 0.5;
  vec2 le = smoothstep(vec2(0.0), vec2(0.08), lu) * (1.0 - smoothstep(vec2(0.92), vec2(1.0), lu));
  vec2 ruv = (vWPos.xz - uNightRoadsRect.xy) / max(uNightRoadsRect.zw, vec2(1.0));
  float inArea = step(0.0, ruv.x) * step(ruv.x, 1.0) * step(0.0, ruv.y) * step(ruv.y, 1.0);
  float road = inArea * texture2D(uNightRoads, ruv).r;
  float power = uGrid.z < 0.0 ? 1.0 : mix(1.0, 0.0, 1.0 - smoothstep(uGrid.z - uGrid.w, uGrid.z, distance(vWPos.xz, uGrid.xy)));
  vec3 sodium = mix(vec3(1.0, 0.85, 0.68), vec3(1.0, 0.6, 0.28), smoothstep(0.3, 0.75, road));
  totalEmissiveRadiance += (1.0 - le.x * le.y) * road * 0.22 * sodium * uNight * power * smoothstep(0.5, 0.8, vWNrm.y);
}
`;

function groundMaterial(tex, { fixedLayer = -1, ...params } = {}) {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.92, ...params });
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uGroundAlb: { value: tex.ground.albedo }, uGroundNor: { value: tex.ground.normal },
      uGroundScale: { value: tex.ground.scales }, uFixedLayer: { value: fixedLayer },
      uOrtho: shared.uOrtho, uOrthoRect: shared.uOrthoRect, uOrthoOn: shared.uOrthoOn,
      uLampOn: shared.uLampOn, uLampMap: shared.uLampMap, uLampRect: shared.uLampRect,
      uTime: shared.uTime, uShore: shared.uShore, uShoreRect: shared.uShoreRect, uSunDir: shared.uSunDir, uSunGlint: shared.uSunGlint, uDark: shared.uDark,
      uNightRoads: shared.uNightRoads, uNightRoadsRect: shared.uNightRoadsRect, uGrid: shared.uGrid, uNight: shared.uNight,
    });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute float aLayer;\nvarying float vLayer;\n${WORLD_VARYINGS_VERT}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvLayer = aLayer;\n${WORLD_VARYINGS_SET}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + GROUND_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + GROUND_MAIN)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = gRough;')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + APPLY_NORMAL)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += gSheen * (1.0 - smoothstep(15000.0, 40000.0, length(vWPos - cameraPosition)));\n' + FAR_STREETS)
      // (the direct diffuse light is zero in shadow: it tells whether the sun reaches the water there)
      .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\nreflectedLight.directSpecular += gGlint * smoothstep(0.0, 0.002, dot(reflectedLight.directDiffuse, vec3(0.333)));' +
        // (open ground: grass, scrub and dirt mask their own sheen. Seen at a grazing angle from the air, the
        // Fresnel sheen of a rough plane mirrored the bright horizon, and every lot round PR-22 lay like satin)
        '\n#ifdef MATTE\nreflectedLight.indirectSpecular *= MATTE; reflectedLight.directSpecular *= MATTE;\n#endif')
      .replace('#include <opaque_fragment>', '#include <opaque_fragment>\ngl_FragColor.a = 1.0 - 0.95 * gMirror;');
  };
  m.customProgramCacheKey = () => 'ground-v19';
  return m;
}

// Distant buildings (meshing.js blockMesh): their flat wall colour, darkened in a grid of windows by storey
// and bay worked out from the world position, a scatter of them lit at night. Far away the grid blurs into
// its average instead of shimmering.
function blocksMaterial() {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0 });
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uLampOn = { value: 0 }; shader.uniforms.uLampMap = shared.uLampMap; // (no lamp light up here; the sampler still needs its texture)
    shader.uniforms.uNight = shared.uNight; shader.uniforms.uGrid = shared.uGrid;
    shader.uniforms.uLoaded = shared.uLoaded; shader.uniforms.uLoadedRect = shared.uLoadedRect;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${WORLD_VARYINGS_VERT}\nattribute vec2 aTile;\nvarying vec2 vTile;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${WORLD_VARYINGS_SET}\nvTile = aTile;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uNight;\nuniform vec4 uGrid;\nuniform sampler2D uLoaded;\nuniform vec4 uLoadedRect;\nvarying vec3 vWPos;\nvarying vec3 vWNrm;\nvarying vec2 vTile;\n${NOISE}`)
      // the building's tile is in in full: its detailed version stands here
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        if (texture2D(uLoaded, ((vTile + 0.5) * ${TILE_SIZE}.0 - uLoadedRect.xy) / uLoadedRect.zw).r > 0.5) discard;`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        if (abs(vWNrm.y) < 0.5) {
          vec2 t = normalize(vec2(-vWNrm.z, vWNrm.x));
          vec2 g = vec2(dot(vWPos.xz, t) / 3.2, vWPos.y / 3.3), cell = floor(g), f = fract(g);
          float blur = smoothstep(0.25, 0.7, max(fwidth(g.x), fwidth(g.y)));
          float win = mix(step(0.25, f.x) * step(f.x, 0.75) * step(0.3, f.y) * step(f.y, 0.8), 0.25, blur);
          // At night no two buildings alike (one asleep, the next busy), a storey here and there lit right
          // across, warm bulbs or cool tubes; from afar each is the share of its rooms that are lit, not an
          // even glow over every wall.
          vec2 bld = floor(vWPos.xz / 41.0);
          float busy = hash12(bld * 1.7 + 3.0), rate = mix(0.05, 0.5, busy * busy);
          float storey = step(0.62, hash12(vec2(cell.y * 1.3, bld.x * 7.0 + bld.y)));
          rate = mix(rate, 0.85, storey * step(0.5, busy));
          float lit = mix(step(1.0 - rate, hash12(cell + bld * 7.0)), rate, blur);
          vec3 tube = mix(vec3(1.0, 0.72, 0.42), vec3(0.82, 0.9, 1.0), step(0.6, hash12(bld + 11.0)));
          diffuseColor.rgb *= 0.9 - 0.5 * win; // (as dark as a detailed facade is with its glass, from afar)
          // (an apagón: dark inside the spreading edge, but for the odd generator)
          float power = uGrid.z < 0.0 ? 1.0 : mix(1.0, step(0.95, hash12(floor(vWPos.xz / 37.0))) * 0.5,
            1.0 - smoothstep(uGrid.z - uGrid.w, uGrid.z, distance(vWPos.xz, uGrid.xy)));
          totalEmissiveRadiance += win * lit * uNight * tube * 1.3 * power;
        }`);
  };
  m.customProgramCacheKey = () => 'blocks-v5';
  return m;
}

export function createMaterials(tex) {
  return {
    facade: facadeMaterial(tex),
    facadeFor: () => facadeMaterial(tex), // a tile's own instance, for its wall photos
    // Ground not covered by roads or buildings: private lots, car parks, yards.
    // (the open ground takes less of the street lamps' light than the street: their pools bleached the photo it
    // wears, lots and yards, near white, and from above at dawn the land beside PR-22 read as snow)
    terrain: Object.assign(groundMaterial(tex, { fixedLayer: 3, color: new THREE.Color().setRGB(0.2, 0.2, 0.185) }), { defines: { LAMP_GAIN: '0.4', MATTE: '0.3' } }),
    road: Object.assign(groundMaterial(tex, { vertexColors: true, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2 }), { defines: { LAMP_GAIN: 'gLampGain' } }),
    // lane lines and crossings: drawn over the road surface, with a stronger depth bias so they never flicker
    paint: groundMaterial(tex, { vertexColors: true, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -8 }),
    // a bridge's deck paved like the road (flyovers.js): over whatever the tiles drape beneath it at about its height,
    // a creek's water above all, which showed through it as a dark band across PR-22
    deck: groundMaterial(tex, { vertexColors: true, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -12 }),
    // (just over the deck: with a stronger bias the dashes showed through the parapet beside them)
    deckPaint: groundMaterial(tex, { vertexColors: true, polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -14 }),
    // static models of a tile (bridges, street furniture, trees): plain painted surfaces, seen from both sides
    models: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05, side: THREE.DoubleSide }),
    blocks: blocksMaterial(),
    // the open sea beyond the area: the water of the tiles' sea polygons (meshing.js SEA), as one plane
    sea: groundMaterial(tex, { fixedLayer: 6, color: new THREE.Color().setRGB(0.07, 0.33, 0.44, THREE.SRGBColorSpace) }),
  };
}
