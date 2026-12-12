// The city's road graph (public/tiles/<area>/roads.json, written by tools/pipeline/compile.mjs) as a SUMO
// network: the simulation drives on the same centrelines, lanes and levels the renderer paints, so every
// simulated car sits in a painted lane. The graph is the one road format: whatever supplies the centrelines
// (OSM today), SUMO and the renderer read them from here.
//
//   world (x east, z south, y up)  ->  SUMO (x east, y north, z up): (x, -z, y), no offset (the frames coincide)
//   edge i of roads.json            ->  SUMO edge "e<i>" along it, "r<i>" against it (two-way roads)
//
// A run of roads joined end to end with nothing else meeting them (OSM splits a way wherever a tag changes) is one
// SUMO edge, named after its last piece (the one that arrives at the junction): net/merged.json lists the pieces,
// for run.py to give each its speeds. (Each node is a junction SUMO builds; netconvert cuts the edges back to their
// junctions' shapes, and a piece between two close ones was left a metre or none long: a car could not stop on it,
// so it waited across the junction behind, and the streets locked one another.)
//
// Writes data/sim/<area>/net/{plain.nod.xml, plain.edg.xml, plain.con.xml, merged.json, lanes.json, inside.json, source.json} and runs netconvert to
// data/sim/<area>/<area>.net.xml.gz.
// Usage: node tools/sim/network.mjs [--area=sanjuan] [--no-check] [--no-merge] [--no-painted] [--no-zipper] [--no-ror] [--no-service] [--no-ramp-speed] [--ramps] [--no-zip-ramps] [--no-accel] [--join=18]
//        [--cluster=20] [--reach=45] [--netconvert=--opt,value,...]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { resolveArea, ROOT } from '../pipeline/config.mjs';
import { roadLanes, paintOf, accelLanes } from '../../src/shared/roadway.js';

const area = resolveArea();
const flag = (k) => !process.argv.includes(`--no-${k}`);
const opt = (k, d) => { const a = process.argv.find((v) => v.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const tiles = path.join(ROOT, 'public/tiles', area.id), out = path.join(ROOT, 'data/sim', area.id);
fs.mkdirSync(path.join(out, 'net'), { recursive: true });
const roadsText = fs.readFileSync(path.join(tiles, 'roads.json'));
const roads = JSON.parse(roadsText);
// the roads this network was built on, by their hash: run.py writes it into the run's index, tools/deploy.sh refuses a
// run whose roads are not the tiles' (a run on other roads drives its cars off the painted lanes), simtraffic.js warns
const source = { roads: crypto.createHash('sha1').update(roadsText).digest('hex') };
const lanesFile = path.join(tiles, 'lanes.json');
const painted = flag('painted') && fs.existsSync(lanesFile) ? JSON.parse(fs.readFileSync(lanesFile, 'utf8')).edges : null;
const t0 = Date.now(), log = (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s ${m}`);

// junction priority by road class: who gives way to whom where there are no lights
const PRIORITY = { motorway: 13, trunk: 12, primary: 11, secondary: 10, tertiary: 9, unclassified: 7, residential: 6, living_street: 5, service: 4 };
const RAMP_SPEED = { motorway: 56, trunk: 48 }; // km/h (35 and 30 mph): an untagged ramp of an expressway, of a trunk road
const LANE = 3.0;   // lane width (m): roadsplit.mjs builds carriageways of 3 m lanes
const NARROW = 2.6; // a two-way street of one shared lane: two narrow ones, a car's width either side of the line
const WIDEST = 4.5; // (a lane no wider: a one-lane ramp is painted as wide as it is paved, 7 m; SUMO's junctions grow with it)
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const f = (v) => Math.round(v * 100) / 100;
const fast = (e) => /^(motorway|trunk)(_link)?$/.test(e.highway);
const lanesOf = roadLanes(roads.edges);

// Driveways, car parks, a petrol station's forecourt (OSM's unnamed service ways: 430 km of them) are left out: where
// one met a signalled crossing, the lights gave it a phase of its own, and the avenue waited for an empty car park.
// (Named ones stay: the airport's departures and arrivals levels, a hospital's streets, a frontage road.)
const driveway = (e) => flag('service') && e.highway === 'service' && !e.name;
const edges = [];
roads.edges.forEach((e, i) => {
  if (e.a === e.b || driveway(e)) return;
  const pts = [];
  for (let k = 0; k < e.pts.length; k += 3) pts.push([e.pts[k], -e.pts[k + 2], e.pts[k + 1]]);
  let len = 0;
  for (let k = 1; k < pts.length; k++) len += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
  if (len < 0.5) return;
  const hw = e.highway.replace('_link', ''), link = e.highway.endsWith('_link');
  const priority = (PRIORITY[hw] ?? 5) - (link ? 1 : 0);
  // A ramp with no limit tagged is not driven at its expressway's (the compiler's default for it, osm.mjs): on paper
  // it was as fast as the mainline and often shorter, and the fastest way left the expressway by a ramp and came
  // straight back on. A quarter of the cars round PR-22 and PR-18 were routed so, 5,900 an hour over one single-lane
  // pair on PR-22. (--no-ramp-speed: the expressway's limit, as before)
  const rampKmh = link && flag('ramp-speed') && e.maxspeedTagged === false ? RAMP_SPEED[hw] : null;
  const speed = Math.max(4, Math.min(e.maxspeed, rampKmh ?? Infinity) / 3.6);
  const attrs = { src: i, priority, speed: f(speed), name: e.name ?? e.ref ?? '', fast: fast(e), link };
  if (e.oneway) {
    const p = e.oneway === -1 ? [...pts].reverse() : pts, [a, b] = e.oneway === -1 ? [e.b, e.a] : [e.a, e.b];
    // The expressway in the lanes the tiles paint (lanetable.mjs measured them from the carriageway; elsewhere, a ramp
    // or a deck, by the rule markings.mjs paints them with): the lanes OSM counts are sometimes more than are painted,
    // and a car rode down a painted line between two of them (src/world/simtraffic.js relane)
    let lanes = Math.max(1, e.lanes), width = LANE;
    if (painted && attrs.fast) {
      const t = painted[i], p = t ?? paintOf(e, Math.max(1, lanesOf(e) || e.lanes || 1));
      lanes = p.lanes; width = Math.min(WIDEST, p.lw);
    } else if (painted && lanes >= 2) {
      // (a street: its lanes as wide as they are painted, where the paint has as many)
      const p = paintOf(e, lanes);
      if (p.lanes === lanes) width = Math.min(WIDEST, p.lw);
    }
    edges.push({ id: `e${i}`, from: a, to: b, lanes, width, spread: 'center', pts: p, ...attrs });
  } else {
    // lanes each way: the tagged split, else half the road each (a single shared lane: one narrow lane each way)
    const fwd = e.lanesForward ?? (e.lanes >= 2 ? Math.floor(e.lanes / 2) : 1);
    const bwd = e.lanesBackward ?? (e.lanes >= 2 ? Math.max(1, e.lanes - fwd) : 1);
    let width = e.lanes >= 2 ? LANE : NARROW;
    if (painted && fwd === bwd && fwd >= 1 && e.lanes >= 2) {
      // (the lanes as wide as they are painted, where the paint divides the street into as many, half each way)
      const p = paintOf(e, fwd + bwd);
      if (p.lanes === fwd + bwd) width = Math.min(WIDEST, p.lw);
    }
    edges.push({ id: `e${i}`, from: e.a, to: e.b, lanes: fwd, width, spread: 'right', pts, ...attrs });
    edges.push({ id: `r${i}`, from: e.b, to: e.a, lanes: bwd, width, spread: 'right', pts: [...pts].reverse(), ...attrs });
  }
});

// Pinches. Where two expressways (or a ramp of two lanes) join, OSM sometimes has the stretch after the join
// narrower than what joins it and narrower than what comes after: PR-22 at Kennedy, 4 lanes and a ramp's 2 into 4
// for 62 m, then 5; PR-18 into PR-22 at Hato Rey, 2 and 2 into 2 for 300 m, then 4. SUMO zips them lane by lane
// there, and in the published morning the queues behind ran back half a kilometre and more with the road beyond
// empty. Such a stretch (under 400 m) is given as many lanes as come into it, up to as many as go on beyond it.
// The compiler now does the same (tools/pipeline/pinches.mjs), so that the tiles pave and paint what SUMO drives; this
// is left as a guard, and finds none on tiles compiled since. (--no-pinch: as the roads have them)
if (flag('pinch')) {
  const into = new Map(), outOf = new Map();
  for (const e of edges) if (e.fast) { (into.get(e.to) ?? into.set(e.to, []).get(e.to)).push(e); (outOf.get(e.from) ?? outOf.set(e.from, []).get(e.from)).push(e); }
  const len = (e) => { let s = 0; for (let k = 1; k < e.pts.length; k++) s += Math.hypot(e.pts[k][0] - e.pts[k - 1][0], e.pts[k][1] - e.pts[k - 1][1]); return s; };
  let n = 0;
  for (const e of edges) {
    if (!e.fast || e.link || len(e) > 400) continue;
    // (a ramp of one lane joins by its acceleration lane, below: not counted)
    const ins = (into.get(e.from) ?? []).filter((o) => o.src !== e.src && (!o.link || o.lanes >= 2)), outs = (outOf.get(e.to) ?? []).filter((o) => o.src !== e.src && !o.link);
    if (ins.length < 2 || !outs.length) continue; // (a join, and a road going on)
    const inLanes = ins.reduce((s, o) => s + o.lanes, 0), beyond = Math.max(...outs.map((o) => o.lanes));
    const want = Math.min(inLanes, beyond);
    if (want > e.lanes) { log(`  ${e.id} (${e.name || 'unnamed'}): ${e.lanes} lanes between ${inLanes} joining and ${beyond} beyond -> ${want}`); e.lanes = want; n++; }
  }
  log(`${n} pinches at joins widened`);
}

// Lane drops. OSM draws a toll plaza as stretches of five, six or eight lanes, and where a road narrows SUMO
// connects only as many lanes as there are beyond: the rest are dead ends whose drivers must find a gap at
// walking pace, and at the rush hour the expressway stops there (PR-22 at Buchanan, 6 lanes into 2 and an exit,
// locked the west side of the city). An expressway stretch is made at most one lane wider than all the lanes
// leaving its end, from the end back upstream, so a road narrows a lane at a time as drivers merge.
{
  const outOf = new Map();
  for (const e of edges) if (e.fast) (outOf.get(e.from) ?? outOf.set(e.from, []).get(e.from)).push(e);
  let n = 0;
  for (let pass = 0; pass < 6; pass++) {
    let changed = 0;
    for (const e of edges) {
      if (!e.fast || e.link) continue;
      const on = (outOf.get(e.to) ?? []).filter((o) => o.src !== e.src); // (not the other way back)
      if (!on.length) continue;
      const room = on.reduce((s, o) => s + o.lanes, 0) + 1;
      if (e.lanes > room) { e.lanes = room; changed++; }
    }
    n += changed;
    if (!changed) break;
  }
  log(`${n} expressway stretches narrowed to the lanes beyond them`);
}

// Where SUMO drives a road in more or fewer lanes than the tiles paint on it: the client fits each car into the
// painted lanes (simtraffic.js relane, by the run's index.lanes), and where SUMO has more, two cars side by side in
// SUMO are drawn in one lane, one inside the other (PR-18 at Hato Rey, 2026-11). Printed, the longest first; --lanes-out=<file>
// writes them all.
{
  const len = (e) => { let s = 0; for (let k = 1; k < e.pts.length; k++) s += Math.hypot(e.pts[k][0] - e.pts[k - 1][0], e.pts[k][1] - e.pts[k - 1][1]); return s; };
  const rows = [];
  for (const e of edges) {
    const r = roads.edges[e.src];
    let paint;
    if (e.fast && e.spread === 'center') paint = (painted?.[e.src] ?? paintOf(r, Math.max(1, lanesOf(r) || r.lanes || 1))).lanes;
    else if (e.spread === 'center') paint = paintOf(r, e.lanes).lanes;
    else continue; // (a two-way street: SUMO's lanes either side of the line, the client places them as SUMO does)
    if (paint === e.lanes) continue;
    const m = e.pts[e.pts.length >> 1];
    rows.push({ id: e.id, name: e.name || r.highway, sumo: e.lanes, paint, len: Math.round(len(e)), at: [Math.round(m[0]), Math.round(-m[1])], fast: e.fast });
  }
  rows.sort((a, b) => b.len - a.len);
  const more = rows.filter((r) => r.sumo > r.paint), km = (rs) => (rs.reduce((s, r) => s + r.len, 0) / 1000).toFixed(1);
  log(`lanes, SUMO's against the paint, one-way roads: ${rows.length} differ (${km(rows)} km); SUMO has more on ${more.length} ` +
    `(${km(more)} km; expressway ${more.filter((r) => r.fast).length}, ${km(more.filter((r) => r.fast))} km)`);
  for (const r of more.filter((r) => r.fast).slice(0, 12)) log(`  ${r.id.padEnd(8)} ${String(r.name).slice(0, 28).padEnd(28)} SUMO ${r.sumo} paint ${r.paint} ${String(r.len).padStart(5)} m at (${r.at})`);
  if (opt('lanes-out', '')) fs.writeFileSync(opt('lanes-out', ''), JSON.stringify(rows));
}

const signals = new Set(roads.signals);
// the lanes SUMO drives each one-way expressway piece with, and their width (run.py puts them in the run's index:
// the client moves each car from SUMO's lanes into the painted ones)
const laneTable = {};
for (const e of edges) if (e.fast && e.spread === 'center') laneTable[e.src] = [e.lanes, f(e.width)];

// Runs of pieces: a node that only joins two roads (no light, nothing else meeting there), the same road either side
// (lanes, width, class, speed), joins them.
const inAt = new Map(), outAt = new Map();
for (const e of edges) {
  (inAt.get(e.to) ?? inAt.set(e.to, []).get(e.to)).push(e);
  (outAt.get(e.from) ?? outAt.set(e.from, []).get(e.from)).push(e);
}
const merged = {};
let mergedEdges = edges;
if (flag('merge')) {
  const same = (a, b) => a.lanes === b.lanes && Math.abs(a.width - b.width) < 0.35 && a.priority === b.priority &&
    Math.abs(a.speed - b.speed) < 0.6 && a.spread === b.spread && a.fast === b.fast && a.link === b.link;
  const next = new Map(), prev = new Map();
  for (const [node, ins] of inAt) {
    if (signals.has(node)) continue;
    const outs = outAt.get(node) ?? [];
    const srcs = new Set([...ins, ...outs].map((e) => e.src));
    if (srcs.size !== 2 || ins.length !== outs.length || ins.length > 2) continue;
    const pairs = ins.map((a) => [a, outs.find((b) => b.src !== a.src)]);
    if (pairs.some(([a, b]) => !b || !same(a, b))) continue;
    for (const [a, b] of pairs) { next.set(a, b); prev.set(b, a); }
  }
  mergedEdges = [];
  const done = new Set();
  const emit = (chain) => {
    for (const e of chain) done.add(e);
    if (chain.length === 1) { mergedEdges.push(chain[0]); return; }
    const last = chain.at(-1), pts = [...chain[0].pts];
    for (const e of chain.slice(1)) pts.push(...e.pts.slice(1));
    mergedEdges.push({ ...chain[0], id: last.id, to: last.to, pts, name: chain.find((e) => e.name)?.name ?? '' });
    merged[last.id] = chain.map((e) => e.id);
  };
  for (const e of edges) {
    if (done.has(e) || prev.has(e)) continue;
    const chain = [e];
    for (let n = next.get(e); n && !done.has(n) && !chain.includes(n); n = next.get(n)) chain.push(n);
    emit(chain);
  }
  for (const e of edges) if (!done.has(e)) emit([e]); // (a ring of pieces with no end: left as it is)
  log(`${edges.length - mergedEdges.length} joins: ${mergedEdges.length} edges`);
}

// Acceleration lanes (src/shared/roadway.js accelLanes, which the client paves): where a ramp of one lane joins the
// expressway, its first ACCEL metres a lane wider, that lane to the outside of the main lanes (which stay where they
// are painted: the edge's line moved over by half a lane), the ramp into it and the main lanes on into theirs; at
// its end the lane stops, and its cars change lanes before (as netconvert's own guessed ones do, --ramps). Before
// the merge, where OSM draws the ramp converging across the outer lanes, the ramp runs alongside in the lane's line
// from where it reaches it (the client paves that too): it was laid on the outer lane, and the two queued through
// each other (PR-18 into Avenida Piñero, 50 cars inside one another at 7:30).
const extraNodes = new Map(), connections = [];
let accels = 0, approaches = 0, approachLen = 0;
if (flag('accel')) {
  const byStart = new Map();
  for (const e of mergedEdges) if (e.fast && e.spread === 'center' && !e.link) byStart.set(`${e.from}|${e.src}`, e);
  const byId = new Map(mergedEdges.map((e) => [e.id, e]));
  const len2 = (p, q) => Math.hypot(q[0] - p[0], q[1] - p[1]);
  for (const a of accelLanes(roads, painted)) {
    const me = byStart.get(`${a.node}|${a.edge}`);
    const main = mergedEdges.find((e) => e.to === a.node && e.fast && !e.link && e.spread === 'center'), ramp = mergedEdges.find((e) => e.to === a.node && e.link);
    // the ramp's last stretch alongside the expressway, in the lane's line, where OSM draws it converging across the
    // outer lanes (accelLanes' approach): cut back along its shape, then the tail (roadway.js gives it, x z y). (Also
    // where the lane itself is not built below: the ramp then joins at the node from beside the outer lane.)
    if (ramp && a.rampTail) {
      const R = ramp.pts; let t = 0, j = R.length - 1;
      for (; j > 0; j--) { const d = len2(R[j - 1], R[j]); if (t + d >= a.cutBack) break; t += d; }
      if (j > 0) { ramp.pts = [...R.slice(0, j), ...a.rampTail.map(([x, y, z]) => [x, -z, y])]; approaches++; approachLen += -a.line[0][3]; }
    }
    if (!me || !main || !ramp) continue;
    // where the lane ends, along the edge's line (SUMO's frame: x, -z, y)
    const P = me.pts; let s = 0, k = 1;
    for (; k < P.length; k++) { const d = len2(P[k - 1], P[k]); if (s + d >= a.len) break; s += d; }
    if (k >= P.length - 0) { if (s < 60) continue; k = P.length - 1; }
    const f = Math.min(1, (a.len - s) / (len2(P[k - 1], P[k]) || 1));
    const X = P[k - 1].map((v, c) => v + (P[k][c] - v) * f);
    if (len2(X, P.at(-1)) < 5) continue; // (nothing of the road left after it)
    const head = [...P.slice(0, k), X], tail = [X, ...P.slice(k)];
    // (the wider stretch's line, moved to the right of the way so that its main lanes stay where they were: the new
    // lane centred a lane past the painted ones, a.n of them a.sw wide)
    const lanes = me.lanes + 1, shift = (a.n / 2 + 0.5) * a.sw - ((lanes - 1) / 2) * me.width;
    const off = head.map((p, i) => {
      const q0 = head[Math.max(0, i - 1)], q1 = head[Math.min(head.length - 1, i + 1)], dx = q1[0] - q0[0], dy = q1[1] - q0[1], l = Math.hypot(dx, dy) || 1;
      return [p[0] + (dy / l) * shift, p[1] - (dx / l) * shift, p[2]];
    });
    const node = `x${a.node}`;
    extraNodes.set(node, X);
    const piece = { ...me, id: `${me.id}-acc`, to: node, lanes, pts: off };
    Object.assign(me, { from: node, pts: tail });
    mergedEdges.push(piece);
    if (merged[me.id]) merged[piece.id] = merged[me.id]; else merged[piece.id] = [me.id];
    // the ramp into the new lane, the main lanes on into theirs; at the end, the main lanes on, the new one stopping
    connections.push([ramp.id, piece.id, 0, 0]);
    for (let j = 0; j < Math.min(main.lanes, lanes - 1); j++) connections.push([main.id, piece.id, j, j + 1]);
    for (let j = 0; j < me.lanes; j++) connections.push([piece.id, me.id, j + 1, j]);
    accels++;
  }
  log(`${accels} acceleration lanes (of ${accelLanes(roads, painted).length} the client paves); ${approaches} ramps alongside before them (${(approachLen / 1000).toFixed(1)} km)`);
}

// Nodes: lights (right on red, as Puerto Rico drives: after a stop, unless a sign says otherwise), and where two
// expressway carriageways join into fewer lanes than they bring, a zipper (each lane's drivers in turn: a priority
// junction made one of them wait for a gap that, at the rush hour, never came). (A ramp is not a zipper: the
// expressway's own lanes took turns with the ramp's. Nor does netconvert guess it a lane of its own, --ramps.guess:
// it widened the road beyond what the tiles pave, a lane or two for 100 m where any ramp met one, Avenida Piñero
// included, and moved the road's lanes over to make room: 73 km of lanes in San Juan where a car stood past the
// paving, off a deck's edge or on the sidewalk, 25 km without. --ramps brings the guessing back.)
const used = new Map(); // node -> [in, out]
for (const e of mergedEdges) {
  (used.get(e.from) ?? used.set(e.from, [[], []]).get(e.from))[1].push(e);
  (used.get(e.to) ?? used.set(e.to, [[], []]).get(e.to))[0].push(e);
}
// Junctions OSM draws as several nodes a few metres apart (a dual carriageway crossing a street: four), joined into
// one: netconvert's own joining (--junctions.join) leaves many of them apart, the pieces between them cut back to
// nothing by the junctions' shapes, and SUMO then locks them against one another. Nodes where three or more roads
// meet, or lights, joined along a piece shorter than CLUSTER metres, as long as the whole stays within REACH.
const CLUSTER = +opt('cluster', 20), REACH = +opt('reach', 45);
const parent = new Map(), members = new Map();
const find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
const roadsAt = (k) => new Set([...used.get(k)[0], ...used.get(k)[1]].map((e) => e.src)).size;
const xz = (k) => [roads.nodes[k][0], roads.nodes[k][2]];
let joins = 0;
if (CLUSTER > 0) {
  const junction = (k) => signals.has(k) || roadsAt(k) >= 3;
  for (const k of used.keys()) if (junction(k)) { parent.set(k, k); members.set(k, [k]); }
  const len2d = (e) => { let s = 0; for (let i = 1; i < e.pts.length; i++) s += Math.hypot(e.pts[i][0] - e.pts[i - 1][0], e.pts[i][1] - e.pts[i - 1][1]); return s; };
  const short = mergedEdges.filter((e) => parent.has(e.from) && parent.has(e.to) && len2d(e) < CLUSTER).sort((a, b) => len2d(a) - len2d(b));
  for (const e of short) {
    const a = find(e.from), b = find(e.to);
    if (a === b) continue;
    const all = [...members.get(a), ...members.get(b)];
    let wide = false;
    for (let i = 0; i < all.length && !wide; i++) for (let j = i + 1; j < all.length; j++) {
      const [x0, z0] = xz(all[i]), [x1, z1] = xz(all[j]);
      if (Math.hypot(x1 - x0, z1 - z0) > REACH) { wide = true; break; }
    }
    if (wide) continue;
    parent.set(b, a); members.set(a, all); members.delete(b); joins++;
  }
}
const clusters = [...members.values()].filter((m) => m.length > 1);
log(`${clusters.length} junctions joined from ${clusters.reduce((s, m) => s + m.length, 0)} nodes`);
const inCluster = new Set(clusters.flat());
// The pieces inside a joined junction are no longer SUMO's edges (its internal lanes drive them): a signal head
// over one shows the lights of the way in that carries straight on along it (run.py: signals.json links)
const inside = {};
{
  const root = (k) => (parent.has(k) ? find(k) : k);
  const heading = (p, end) => { const [a, b] = end ? [p.at(-2), p.at(-1)] : [p[0], p[1]]; const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; };
  for (const e of mergedEdges) {
    if (!inCluster.has(e.from) || root(e.from) !== root(e.to)) continue;
    const h = heading(e.pts, false);
    let best = null, bd = -2;
    for (const o of used.get(e.from)[0]) {
      if (inCluster.has(o.from) && root(o.from) === root(e.from)) continue; // (another piece inside)
      const g = heading(o.pts, true), d = g[0] * h[0] + g[1] * h[1];
      if (d > bd) { bd = d; best = o; }
    }
    if (best) for (const id of merged[e.id] ?? [e.id]) inside[id] = best.id;
  }
}

// (a joined junction is one node, where its nodes were on average, a light if any of them was one; netconvert's own
// <join> made a joined junction of lights a priority junction: 430 of the 658 lights went out)
const lightType = flag('ror') ? 'traffic_light_right_on_red' : 'traffic_light';
const nodeId = new Map(); // roads node -> SUMO node id
for (const m of clusters) for (const k of m) nodeId.set(k, `c${Math.min(...m)}`);
const idOf = (k) => nodeId.get(k) ?? `n${k}`;
let zips = 0, lights = 0;
// (a ramp that joins the expressway in fewer lanes than they bring, a zipper too: the ramp and the outer lane take
// turns, the other lanes drive on; without its guessed acceleration lane it gave way to the outer lane, waiting for
// a gap that at the rush hour seldom came: 2,280 cars teleported at seven tenths of the demand where 1,338 zipped.
// --no-zip-ramps: they give way)
const zipRamps = flag('zip-ramps');
const nodeXml = ['<nodes>'];
for (const [k, [ins, outs]] of used) {
  if (nodeId.has(k)) continue;
  const [x, y, z] = roads.nodes[k] ?? (() => { const [sx, sy, sz] = extraNodes.get(k); return [sx, sz, -sy]; })();
  let type = '';
  if (signals.has(k)) { type = lightType; lights++; }
  else if (flag('zipper') && ins.length >= 2 && outs.length === 1 && [...ins, ...outs].every((e) => e.fast && e.spread === 'center') &&
    (!ins.some((e) => e.link) || zipRamps) && ins.reduce((s, e) => s + e.lanes, 0) > outs[0].lanes) { type = 'zipper'; zips++; }
  nodeXml.push(`  <node id="n${k}" x="${f(x)}" y="${f(-z)}" z="${f(y)}"${type ? ` type="${type}"` : ''}/>`);
}
for (const m of clusters) {
  const p = m.map((k) => roads.nodes[k]), avg = (j) => p.reduce((s, q) => s + q[j], 0) / p.length;
  const lit = m.some((k) => signals.has(k));
  if (lit) lights++;
  nodeXml.push(`  <node id="${idOf(m[0])}" x="${f(avg(0))}" y="${f(-avg(2))}" z="${f(avg(1))}"${lit ? ` type="${lightType}"` : ''}/>`);
}
nodeXml.push('</nodes>');
const shape = (p) => p.map(([x, y, z]) => `${f(x)},${f(y)},${f(z)}`).join(' ');
const edgeXml = ['<edges>'];
let dropped = 0;
for (const e of mergedEdges) {
  const a = idOf(e.from), b = idOf(e.to);
  if (a === b && nodeId.has(e.from)) { dropped++; continue; } // (inside a joined junction: its internal lanes drive it)
  edgeXml.push(`  <edge id="${e.id}" from="${a}" to="${b}" priority="${e.priority}" numLanes="${e.lanes}" speed="${e.speed}" width="${f(e.width)}"` +
    ` spreadType="${e.spread}"${e.name ? ` name="${esc(e.name)}"` : ''} shape="${shape(e.pts)}"/>`);
}
edgeXml.push('</edges>');
fs.writeFileSync(path.join(out, 'net/plain.nod.xml'), nodeXml.join('\n'));
fs.writeFileSync(path.join(out, 'net/plain.edg.xml'), edgeXml.join('\n'));
fs.writeFileSync(path.join(out, 'net/plain.con.xml'), ['<connections>', ...connections.map(([a, b, i, j]) => `  <connection from="${a}" to="${b}" fromLane="${i}" toLane="${j}"/>`), '</connections>'].join('\n'));
fs.writeFileSync(path.join(out, 'net/merged.json'), JSON.stringify(merged));
fs.writeFileSync(path.join(out, 'net/lanes.json'), JSON.stringify(laneTable));
fs.writeFileSync(path.join(out, 'net/inside.json'), JSON.stringify(inside));
fs.writeFileSync(path.join(out, 'net/source.json'), JSON.stringify(source));
log(`plain network: ${used.size - nodeId.size + clusters.length} nodes (${lights} with lights, ${zips} zippers), ` +
  `${mergedEdges.length - dropped} directed edges from ${roads.edges.length} roads`);

const bin = path.join(ROOT, '.venv-sim/bin/netconvert');
const netFile = path.join(out, `${area.id}.net.xml.gz`);
execFileSync(bin, [
  '--node-files', path.join(out, 'net/plain.nod.xml'), '--edge-files', path.join(out, 'net/plain.edg.xml'),
  '--connection-files', path.join(out, 'net/plain.con.xml'),
  '--output-file', netFile,
  '--offset.disable-normalization',                 // SUMO's frame is the world's
  '--junctions.join', '--junctions.join-dist', opt('join', '18'), // a crossing OSM draws as several nodes is one junction
  ...(process.argv.includes('--ramps') ? ['--ramps.guess'] : []), // (acceleration and deceleration lanes: see the zippers above)
  '--tls.join', '--tls.default-type', 'actuated',    // (the heads show what the run recorded: simsignals.js)
  '--default.junctions.type', 'priority',            // (not right-before-left: Puerto Rico's side streets give way to the main road)
  '--no-turnarounds.except-deadend',
  '--remove-edges.isolated',
  '--output.street-names',
  '--no-warnings', '--ignore-errors',
  ...(opt('netconvert', '') ? opt('netconvert', '').split(',') : []),
], { stdio: 'inherit' });
log(`netconvert -> ${path.relative(ROOT, netFile)} (${(fs.statSync(netFile).size / 1e6).toFixed(1)} MB)`);
// what the network must pass before a run is made on it (tools/sim/checknet.py: no junction link starting behind
// its lane); it fails the build (--no-check: built anyway, for a look at what fails)
if (flag('check')) execFileSync(path.join(ROOT, '.venv-sim/bin/python'), [path.join(ROOT, 'tools/sim/checknet.py'), netFile], { stdio: 'inherit' });
