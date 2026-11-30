// Shared by the streets page and its calculator (/streets/build), so both measure streets the same way.
(function (root) {
  const LAT0 = 38.9, LNG0 = -77.03;
  const KX = Math.cos(LAT0 * Math.PI / 180) * 111320, KY = 110540;   // meters per degree around DC
  const project = (lat, lng) => [(lng - LNG0) * KX, (lat - LAT0) * KY];
  const unproject = (x, y) => [y / KY + LAT0, x / KX + LNG0];
  const EPOCH = Date.UTC(2013, 0, 1);
  const dayOf = iso => Math.floor((Date.parse(iso + "T12:00:00Z") - EPOCH) / 864e5);
  const dateOf = day => new Date(EPOCH + day * 864e5 + 12 * 3600e3);

  function decode(s) {
    const pts = []; let i = 0, lat = 0, lng = 0;
    while (i < s.length) {
      for (let k = 0; k < 2; k++) {
        let sh = 0, r = 0, b;
        do { b = s.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32);
        const v = r & 1 ? ~(r >> 1) : r >> 1;
        if (k === 0) lat += v; else lng += v;
      }
      pts.push([lat / 1e5, lng / 1e5]);
    }
    return pts;
  }
  function encode(pts) {
    let out = "", plat = 0, plng = 0;
    for (const [lat, lng] of pts) {
      const a = Math.round(lat * 1e5), b = Math.round(lng * 1e5);
      for (let v of [a - plat, b - plng]) {
        v = v < 0 ? ~(v << 1) : v << 1;
        while (v >= 0x20) { out += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
        out += String.fromCharCode(v + 63);
      }
      plat = a; plng = b;
    }
    return out;
  }

  // Length of a [lat, lng] line in meters, and the cumulative distance at each vertex.
  function measure(latlngs) {
    const xy = latlngs.map(p => project(p[0], p[1])), cum = [0];
    for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
    return { xy, cum, length: cum[cum.length - 1] };
  }
  // How many evenly spaced samples a street of this length gets (about every STEP meters, ends included).
  const STEP = 10;
  const samplesFor = length => Math.max(2, Math.ceil(length / STEP) + 1);
  // The point at distance d along a measured line.
  function at(m, d) {
    const { xy, cum } = m;
    let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
    const seg = cum[i] - cum[i - 1] || 1, t = Math.max(0, Math.min(1, (d - cum[i - 1]) / seg));
    return [xy[i - 1][0] + (xy[i][0] - xy[i - 1][0]) * t, xy[i - 1][1] + (xy[i][1] - xy[i - 1][1]) * t];
  }
  // Which way the line runs at distance d (a unit vector).
  function heading(m, d) {
    const { xy, cum } = m;
    let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
    const dx = xy[i][0] - xy[i - 1][0], dy = xy[i][1] - xy[i - 1][1], l = Math.hypot(dx, dy) || 1;
    return [dx / l, dy / l];
  }
  // The piece of a measured line between distances d0 and d1, as [lat, lng] points.
  function cut(m, d0, d1) {
    const out = [unproject(...at(m, d0))];
    for (let i = 1; i < m.cum.length - 1; i++) if (m.cum[i] > d0 && m.cum[i] < d1) out.push(unproject(...m.xy[i]));
    out.push(unproject(...at(m, d1)));
    return out;
  }

  root.Streets = { project, unproject, dayOf, dateOf, decode, encode, measure, samplesFor, at, heading, cut, STEP };
})(typeof window !== "undefined" ? window : globalThis);
