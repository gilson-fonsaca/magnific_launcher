// SPDX-License-Identifier: GPL-3.0-or-later

const MIN_SCALE = 1;
const MAX_SCALE = 1.6;

/** Continuous, bounded icon scale for a normalized pointer distance. */
export function scaleAtDistance(distance, maxScale = 1.3, radius = 1.7, curvePower = 2) {
    if (!Number.isFinite(distance) || distance < 0) return MIN_SCALE;
    const maximum = Number.isFinite(maxScale) ? Math.max(MIN_SCALE, Math.min(MAX_SCALE, maxScale)) : 1.3;
    const influence = Number.isFinite(radius) ? Math.max(0.5, Math.min(4, radius)) : 1.7;
    const curve = Number.isFinite(curvePower) ? Math.max(1, Math.min(4, Math.round(curvePower))) : 2;
    const t = Math.max(0, Math.min(1, 1 - distance / influence));
    const smooth = t * t * (3 - 2 * t);
    return Math.max(MIN_SCALE, Math.min(maximum,
        MIN_SCALE + (maximum - MIN_SCALE) * Math.pow(smooth, curve)));
}
