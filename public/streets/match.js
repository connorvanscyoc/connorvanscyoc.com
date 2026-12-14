// Map matching for /streets: works out the route each activity actually took through DC's street network,
// so only streets on that route get colored. Hidden Markov model + Viterbi (Newson & Krumm 2009):
// each GPS point could be on any street within reach; the best route is the one whose distances along
// the streets agree with the straight-line distances between GPS points, while staying close to them.
// Off the network (trails, parks, outside DC) the route pauses and picks up again on the next street.
(function (root) {
  const OPT = {
    radius: 35,       // streets this close to a GPS point can be where it really was (m)
    sigma: 12,        // GPS noise (m)
    beta: 20,         // how strictly street distance must match straight-line distance (m)
    maxDetour: 120,   // a step whose street route differs from the straight line by more than this breaks the route (m)
    step: 20,         // GPS points are taken about this far apart (m)
    maxGap: 120,      // a jump in the GPS bigger than this breaks the route (m)
    k: 5,             // candidate streets per point
    turnPenalty: 2.5, // emission penalty for a street running across the direction of travel
    minChain: 80,     // a matched route shorter than this is noise (m)
    minPiece: 30,     // a partly covered block needs at least this much from one activity (m)
    onStreet: 12,
    support: 15,      // a partly covered block's piece needs GPS points within this distance...
    supportShare: 0.6,// ...along at least this share of it (m, fraction)     // where a route starts or stops, trim points already drifting farther than this off the street (m)
    snap: 3           // block ends this close together are the same intersection (m)
  };

  class Heap {
    constructor() { this.k = []; this.v = []; }
    push(key, val) { const k = this.k, v = this.v; let i = k.length; k.push(key); v.push(val);
      while (i > 0) { const p = (i - 1) >> 1; if (k[p] <= k[i]) break; [k[p], k[i]] = [k[i], k[p]]; [v[p], v[i]] = [v[i], v[p]]; i = p; } }
    pop() { const k = this.k, v = this.v, top = v[0], tk = k[0], lk = k.pop(), lv = v.pop();
      if (k.length) { k[0] = lk; v[0] = lv; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < k.length && k[l] < k[m]) m = l; if (r < k.length && k[r] < k[m]) m = r; if (m === i) break;
        [k[m], k[i]] = [k[i], k[m]]; [v[m], v[i]] = [v[i], v[m]]; i = m; } }
      return [tk, top]; }
    get size() { return this.k.length; }
  }

  // parts: [{ xy: [[x, y], ...] (meters), cum: [...], length }]
  function buildNetwork(parts, opt = {}) {
    const o = { ...OPT, ...opt };
    const nodes = [], keyOf = new Map();
    const nodeAt = (x, y) => {
      const gx = Math.round(x / o.snap), gy = Math.round(y / o.snap);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const id = keyOf.get((gx + dx) + "," + (gy + dy));
        if (id !== undefined && Math.hypot(nodes[id].x - x, nodes[id].y - y) <= o.snap) return id;
      }
      const id = nodes.length; nodes.push({ x, y, adj: [] }); keyOf.set(gx + "," + gy, id); return id;
    };
    const edges = parts.map((p, i) => {
      const a = nodeAt(...p.xy[0]), b = nodeAt(...p.xy[p.xy.length - 1]);
      nodes[a].adj.push(i); if (b !== a) nodes[b].adj.push(i);
      return { a, b, len: p.length, xy: p.xy, cum: p.cum };
    });
    // segment index for finding nearby streets
    const C = 50, cells = new Map();
    edges.forEach((e, ei) => {
      for (let s = 1; s < e.xy.length; s++) {
        const [x0, y0] = e.xy[s - 1], [x1, y1] = e.xy[s];
        const cx0 = Math.floor((Math.min(x0, x1) - o.radius) / C), cx1 = Math.floor((Math.max(x0, x1) + o.radius) / C);
        const cy0 = Math.floor((Math.min(y0, y1) - o.radius) / C), cy1 = Math.floor((Math.max(y0, y1) + o.radius) / C);
        for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
          const k = cx + "," + cy; let l = cells.get(k); if (!l) cells.set(k, l = []); l.push(ei, s);
        }
      }
    });
    return { nodes, edges, cells, C, o };
  }

  // Streets near (x, y): [{ e, s (distance along), d (distance away), hx, hy (street direction) }]
  function candidates(net, x, y, hx, hy) {
    const { edges, cells, C, o } = net, best = new Map();
    const l = cells.get(Math.floor(x / C) + "," + Math.floor(y / C)); if (!l) return [];
    for (let i = 0; i < l.length; i += 2) {
      const ei = l[i], s = l[i + 1], e = edges[ei];
      const [x0, y0] = e.xy[s - 1], [x1, y1] = e.xy[s], dx = x1 - x0, dy = y1 - y0, L2 = dx * dx + dy * dy || 1e-9;
      const t = Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / L2));
      const d = Math.hypot(x - x0 - t * dx, y - y0 - t * dy);
      if (d > o.radius) continue;
      const b = best.get(ei);
      if (!b || d < b.d) { const L = Math.sqrt(L2); best.set(ei, { e: ei, s: e.cum[s - 1] + t * L, d, hx: dx / L, hy: dy / L }); }
    }
    const out = [...best.values()];
    for (const c of out) {
      const cos = (hx || hy) ? Math.abs(c.hx * hx + c.hy * hy) : 1;
      c.score = -0.5 * (c.d / o.sigma) ** 2 - o.turnPenalty * (1 - cos);
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, o.k);
  }

  // Shortest street distances from node `from`, up to `limit` meters. Returns Map node -> [dist, viaEdge, prevNode].
  function dijkstra(net, from, limit) {
    const { nodes, edges } = net, dist = new Map([[from, [0, -1, -1]]]), h = new Heap(); h.push(0, from);
    while (h.size) {
      const [d, n] = h.pop(); if (d > dist.get(n)[0]) continue; if (d > limit) break;
      for (const ei of nodes[n].adj) {
        const e = edges[ei], m = e.a === n ? e.b : e.a, nd = d + e.len;
        if (nd > limit) continue;
        const cur = dist.get(m); if (!cur || nd < cur[0]) { dist.set(m, [nd, ei, n]); h.push(nd, m); }
      }
    }
    return dist;
  }

  // Street distance from candidate a to candidate b, and how (for marking the route afterwards).
  function route(net, a, b, cache, limit) {
    const E = net.edges, ea = E[a.e], eb = E[b.e];
    if (a.e === b.e) return { d: Math.abs(b.s - a.s), same: true };
    let best = null;
    const exits = [[ea.a, a.s, "a"], [ea.b, ea.len - a.s, "b"]], entries = [[eb.a, b.s, "a"], [eb.b, eb.len - b.s, "b"]];
    for (const [u, cu, ue] of exits) {
      if (cu > limit) continue;
      let dj = cache.get(u); if (!dj) { dj = dijkstra(net, u, limit); cache.set(u, dj); }
      for (const [v, cv, ve] of entries) {
        const hit = dj.get(v); if (!hit) continue;
        const d = cu + hit[0] + cv;
        if (!best || d < best.d) best = { d, u, v, ue, ve };
      }
    }
    return best;
  }
  function pathEdges(cacheEntry, v) {   // node path back to the Dijkstra source, as edge ids
    const out = []; let n = v;
    for (;;) { const [, ei, prev] = cacheEntry.get(n); if (ei < 0) break; out.push(ei); n = prev; }
    return out.reverse();
  }

  // Match one activity. pts: [[x, y], ...] in meters (already limited to DC), day: number.
  // Adds covered intervals to `cover` (Map edge -> [[s0, s1, day], ...]); returns stats.
  function matchActivity(net, pts, day, cover) {
    const o = net.o;
    // resample every ~o.step m, splitting at big GPS jumps
    const runs = []; let cur = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (cur.length) {
        const q = cur[cur.length - 1], g = Math.hypot(p[0] - q[0], p[1] - q[1]);
        if (p.gap || g > 5000) { runs.push(cur); cur = []; }
        else if (g > o.step) { const n = Math.floor(g / o.step); for (let k = 1; k <= n; k++) cur.push([q[0] + (p[0] - q[0]) * k / (n + 1), q[1] + (p[1] - q[1]) * k / (n + 1)]); }
        else if (g < o.step * 0.5 && i < pts.length - 1) continue;
      }
      cur.push([p[0], p[1]]);
    }
    if (cur.length) runs.push(cur);
    let gpsLen = 0, matchedLen = 0, chainGps = 0, chains = 0, offNet = 0, worst = null, unsupported = 0;
    const mine = new Map();   // this activity's intervals, per edge
    const add = (e, s0, s1) => { if (s1 - s0 < 0.5) return; let l = mine.get(e); if (!l) mine.set(e, l = []); l.push([Math.max(0, s0), Math.min(net.edges[e].len, s1)]); };

    // all of this activity's (resampled) GPS points, gridded, to check pieces against later
    const G = 20, grid = new Map();
    for (const run of runs) for (const [x, y] of run) { const k = Math.floor(x / G) + "," + Math.floor(y / G); let l = grid.get(k); if (!l) grid.set(k, l = []); l.push(x, y); }
    const gpsNear = (x, y, r) => { const cx = Math.floor(x / G), cy = Math.floor(y / G), R = Math.ceil(r / G);
      for (let dx = -R; dx <= R; dx++) for (let dy = -R; dy <= R; dy++) { const l = grid.get((cx + dx) + "," + (cy + dy)); if (!l) continue;
        for (let i = 0; i < l.length; i += 2) if (Math.hypot(l[i] - x, l[i + 1] - y) <= r) return true; } return false; };
    const pointAt = (e, d) => { const { xy, cum } = net.edges[e]; let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
      const seg = cum[i] - cum[i - 1] || 1, t = Math.max(0, Math.min(1, (d - cum[i - 1]) / seg));
      return [xy[i - 1][0] + (xy[i][0] - xy[i - 1][0]) * t, xy[i - 1][1] + (xy[i][1] - xy[i - 1][1]) * t]; };

    for (const run of runs) {
      for (let i = 1; i < run.length; i++) gpsLen += Math.hypot(run[i][0] - run[i - 1][0], run[i][1] - run[i - 1][1]);
      let chain = [];   // [{ cands, back: [...] }]
      const finish = () => {
        if (chain.length < 2) { chain = []; return; }
        // best final state, then walk back
        const last = chain[chain.length - 1];
        let bi = 0; for (let j = 1; j < last.cands.length; j++) if (last.score[j] > last.score[bi]) bi = j;
        const picks = new Array(chain.length); picks[chain.length - 1] = bi;
        for (let t = chain.length - 1; t > 0; t--) picks[t - 1] = chain[t].back[picks[t]];
        // Trim the ends: leaving or joining the streets (into a park, onto a trail), the GPS drifts off the
        // street before the route breaks, and those drifting points would color the street beside them.
        let t0 = 0, t1 = chain.length - 1;
        while (t0 < t1 && chain[t0].cands[picks[t0]].d > o.onStreet) t0++;
        while (t1 > t0 && chain[t1].cands[picks[t1]].d > o.onStreet) t1--;
        let len = 0, straight = 0; const marks = [];
        for (let t = t0 + 1; t <= t1; t++) straight += Math.hypot(chain[t].x - chain[t - 1].x, chain[t].y - chain[t - 1].y);
        for (let t = t0 + 1; t <= t1; t++) {
          const a = chain[t - 1].cands[picks[t - 1]], b = chain[t].cands[picks[t]], r = chain[t].route[picks[t]];
          len += r.d;
          if (r.same) { marks.push([a.e, Math.min(a.s, b.s), Math.max(a.s, b.s)]); continue; }
          marks.push(r.ue === "a" ? [a.e, 0, a.s] : [a.e, a.s, net.edges[a.e].len]);
          for (const ei of pathEdges(r.cache.get(r.u), r.v)) marks.push([ei, 0, net.edges[ei].len]);
          marks.push(r.ve === "a" ? [b.e, 0, b.s] : [b.e, b.s, net.edges[b.e].len]);
        }
        if (len >= o.minChain) {
          for (const m of marks) add(...m); matchedLen += len; chainGps += straight; chains++;
          const extra = len - straight; if (!worst || extra > worst.extra) worst = { extra: Math.round(extra), x: Math.round(chain[t0].x), y: Math.round(chain[t0].y) };
        }
        chain = [];
      };
      const cache = new Map();
      for (let i = 0; i < run.length; i++) {
        const [x, y] = run[i], nx = run[Math.min(i + 1, run.length - 1)], px = run[Math.max(i - 1, 0)];
        let hx = nx[0] - px[0], hy = nx[1] - px[1]; const hl = Math.hypot(hx, hy); if (hl) { hx /= hl; hy /= hl; }
        const cands = candidates(net, x, y, hx, hy);
        if (!cands.length) { offNet++; finish(); continue; }
        if (!chain.length) { chain.push({ cands, score: cands.map(c => c.score), back: [], route: [], x, y }); continue; }
        const prev = chain[chain.length - 1], straight = Math.hypot(x - prev.x, y - prev.y);
        const limit = straight + o.maxDetour + 2 * o.radius;
        if (cache.size > 400) cache.clear();
        const score = [], back = [], routes = [];
        for (let j = 0; j < cands.length; j++) {
          let bs = -Infinity, bk = -1, br = null;
          for (let a = 0; a < prev.cands.length; a++) {
            if (prev.score[a] === -Infinity) continue;
            const r = route(net, prev.cands[a], cands[j], cache, limit); if (!r) continue;
            const dev = Math.abs(r.d - straight); if (dev > o.maxDetour) continue;
            const sc = prev.score[a] - dev / o.beta + cands[j].score;
            if (sc > bs) { bs = sc; bk = a; br = r.same ? r : { ...r, cache }; }
          }
          score.push(bs); back.push(bk); routes.push(br);
        }
        if (score.every(s => s === -Infinity)) {   // no sensible way to get here along streets: break the route
          finish(); chain.push({ cands, score: cands.map(c => c.score), back: [], route: [], x, y }); continue;
        }
        // Dijkstra results are needed later to rebuild the path, so keep the ones this step used
        const keep = new Map(); for (const r of routes) if (r && !r.same) keep.set(r.u, cache.get(r.u));
        for (const r of routes) if (r && !r.same) r.cache = keep;
        chain.push({ cands, score, back, route: routes, x, y });
      }
      finish();
    }

    // Merge this activity's intervals per block; a partly covered block needs a real stretch of it.
    for (const [e, l] of mine) {
      l.sort((p, q) => p[0] - q[0]);
      const merged = []; for (const [s0, s1] of l) { const m = merged[merged.length - 1]; if (m && s0 <= m[1] + 2) m[1] = Math.max(m[1], s1); else merged.push([s0, s1]); }
      const len = net.edges[e].len, whole = merged.reduce((t, [a, b]) => t + b - a, 0) >= len - 2 * o.snap - 4;
      for (const [s0, s1] of merged) {
        if (!whole && s1 - s0 < o.minPiece) continue;
        if (!whole) {   // a piece of a block (not the whole thing): the GPS has to actually be on it
          let n = 0, ok = 0;
          for (let d = s0; d <= s1; d += 5) { n++; if (gpsNear(...pointAt(e, d), o.support)) ok++; }
          if (ok < o.supportShare * n) { unsupported++; continue; }
        }
        let c = cover.get(e); if (!c) cover.set(e, c = []); c.push([s0, s1, day]);
      }
    }
    return { gpsLen, matchedLen, chainGps, chains, offNet, worst, unsupported };
  }

  root.Matcher = { OPT, buildNetwork, candidates, matchActivity };
})(typeof window !== "undefined" ? window : globalThis);
