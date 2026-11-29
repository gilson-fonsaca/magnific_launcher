// SPDX-License-Identifier: GPL-3.0-or-later

const MIN_SCALE = 1;
const MAX_SCALE = 1.6;

/** Continuous, bounded icon scale for a normalized pointer distance. */
export function scaleAtDistance(distance, maxScale = 1.3, radius = 2.5, curvePower = 1) {
    if (!Number.isFinite(distance) || distance < 0) return MIN_SCALE;
    const maximum = Number.isFinite(maxScale) ? Math.max(MIN_SCALE, Math.min(MAX_SCALE, maxScale)) : 1.3;
    const influence = Number.isFinite(radius) ? Math.max(0.5, Math.min(4, radius)) : 2.5;
    const curve = Number.isFinite(curvePower) ? Math.max(1, Math.min(4, Math.round(curvePower))) : 1;
    const t = Math.max(0, Math.min(1, 1 - distance / influence));
    const smooth = t * t * (3 - 2 * t);
    return Math.max(MIN_SCALE, Math.min(maximum,
        MIN_SCALE + (maximum - MIN_SCALE) * Math.pow(smooth, curve)));
}

/**
 * Top edge of the wave-shaped dock background, sampled as a polyline.
 *
 * `peaks` are icon centres ({x, lift}) where `lift` is how far the background
 * must rise above `top` over that icon. The edge runs from the end of the
 * top-left corner (left + radius) to the start of the top-right corner
 * (right - radius). It is a monotone cubic (Fritsch–Carlson) interpolation of
 * the peaks: smooth through every icon, no flat steps, and never outside the
 * range of its neighbouring peaks, so it never dips below `top`. Beyond the
 * first and last icon the lift stays level, so the corners rise with an icon
 * at the dock's end instead of cutting its wave.
 */
export function waveTopEdge(peaks, left, right, top, radius = 0, step = 2) {
    const start = left + Math.max(0, radius);
    const end = right - Math.max(0, radius);
    if (![left, right, top].every(Number.isFinite) || end <= start)
        return [{x: left, y: top}, {x: right, y: top}];

    const nodes = [];
    for (const p of (Array.isArray(peaks) ? peaks : [])
        .filter(p => Number.isFinite(p?.x) && Number.isFinite(p?.lift))
        .map(p => ({x: Math.max(start, Math.min(end, p.x)), lift: Math.max(0, p.lift)}))
        .sort((a, b) => a.x - b.x)) {
        const last = nodes[nodes.length - 1];
        if (last && p.x - last.x < 0.5) last.lift = Math.max(last.lift, p.lift);
        else nodes.push(p);
    }
    if (!nodes.length) return [{x: start, y: top}, {x: end, y: top}];
    if (nodes[0].x > start) nodes.unshift({x: start, lift: nodes[0].lift});
    if (nodes[nodes.length - 1].x < end) nodes.push({x: end, lift: nodes[nodes.length - 1].lift});
    if (nodes.length === 1) return [{x: start, y: top - nodes[0].lift}, {x: end, y: top - nodes[0].lift}];

    // Fritsch–Carlson tangents.
    const n = nodes.length;
    const h = [];
    const delta = [];
    for (let i = 0; i < n - 1; i++) {
        h.push(nodes[i + 1].x - nodes[i].x);
        delta.push((nodes[i + 1].lift - nodes[i].lift) / h[i]);
    }
    const m = new Array(n);
    m[0] = delta[0];
    m[n - 1] = delta[n - 2];
    for (let i = 1; i < n - 1; i++) {
        if (delta[i - 1] * delta[i] <= 0) {
            m[i] = 0;
        } else {
            const w1 = 2 * h[i] + h[i - 1];
            const w2 = h[i] + 2 * h[i - 1];
            m[i] = (w1 + w2) / (w1 / delta[i - 1] + w2 / delta[i]);
        }
    }
    // Level ends: the lift is flat beyond the first and last icons.
    m[0] = 0;
    m[n - 1] = 0;

    const points = [];
    const sample = Math.max(0.5, step);
    for (let i = 0; i < n - 1; i++) {
        const a = nodes[i];
        const b = nodes[i + 1];
        const count = Math.max(1, Math.ceil(h[i] / sample));
        for (let k = i === 0 ? 0 : 1; k <= count; k++) {
            const t = k / count;
            const t2 = t * t;
            const t3 = t2 * t;
            const lift = (2 * t3 - 3 * t2 + 1) * a.lift + (t3 - 2 * t2 + t) * h[i] * m[i] +
                (-2 * t3 + 3 * t2) * b.lift + (t3 - t2) * h[i] * m[i + 1];
            const lo = Math.min(a.lift, b.lift);
            const hi = Math.max(a.lift, b.lift);
            points.push({x: a.x + h[i] * t, y: top - Math.max(lo, Math.min(hi, lift))});
        }
    }
    return points;
}

/**
 * Sideways offsets that make room for magnified icons.
 *
 * `items` are {x, width, extra} in row order, where `extra` is the width an
 * icon gained. With a finite `anchor`, the point of the row at that position
 * does not move (icons before it move back, icons after it move forward).
 * Without one (NaN), the row stays centred: it grows by the same amount at
 * both ends. The extension uses the centred form; anchoring at the pointer
 * made the end icons slide while moving along the dock.
 * Returns each item's offset, how far the row extends past each end, and
 * `offsetAt(position)` for anything else in the row (e.g. separators).
 */
export function spreadOffsets(items, anchor) {
    const list = Array.isArray(items) ? items : [];
    const covered = position => list.reduce((sum, item) => {
        const width = Math.max(1, item.width);
        const fraction = Math.max(0, Math.min(1, (position - item.x) / width));
        return sum + Math.max(0, item.extra) * fraction;
    }, 0);
    const total = list.reduce((sum, item) => sum + Math.max(0, item.extra), 0);
    const pivot = Number.isFinite(anchor) ? covered(anchor) : total / 2;
    let before = 0;
    const offsets = list.map(item => {
        const extra = Math.max(0, item.extra);
        const offset = before + extra / 2 - pivot;
        before += extra;
        return offset;
    });
    return {
        offsets,
        before: pivot,
        after: total - pivot,
        offsetAt: position => covered(position) - pivot,
    };
}
