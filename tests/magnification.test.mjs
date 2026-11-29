import test from 'node:test';
import assert from 'node:assert/strict';
import {scaleAtDistance} from '../magnification.js';

test('scale is maximal at the pointer and returns to one outside the influence radius', () => {
    assert.equal(scaleAtDistance(0), 1.3);
    assert.equal(scaleAtDistance(2.5), 1);
    assert.equal(scaleAtDistance(4), 1);
});

test('scale decreases continuously and monotonically with distance', () => {
    let previous = scaleAtDistance(0);
    for (let i = 1; i <= 400; i++) {
        const current = scaleAtDistance(i / 250);
        assert.ok(current <= previous);
        assert.ok(current >= 1 && current <= 1.3);
        previous = current;
    }
    assert.ok(Math.abs(scaleAtDistance(0.8) - scaleAtDistance(0.801)) < 0.001);
});

test('configured scale is bounded and invalid inputs remain finite', () => {
    assert.equal(scaleAtDistance(0, 8), 1.6);
    assert.equal(scaleAtDistance(0, 0.2), 1);
    for (const distance of [NaN, Infinity, -Infinity, -1])
        assert.equal(scaleAtDistance(distance), 1);
});

import {waveTopEdge} from '../magnification.js';

test('wave edge spans between the corners and passes through every icon peak', () => {
    const points = waveTopEdge([{x: 30, lift: 4}, {x: 50, lift: 20}, {x: 70, lift: 4}], 0, 100, 30, 10);
    assert.equal(points[0].x, 10);
    assert.equal(points.at(-1).x, 90);
    for (const [x, lift] of [[30, 4], [50, 20], [70, 4]]) {
        const p = points.find(q => Math.abs(q.x - x) < 1e-9);
        assert.ok(p, `missing point at ${x}`);
        assert.ok(Math.abs(p.y - (30 - lift)) < 1e-9);
    }
});

test('wave edge is ordered, never dips below the top and has no flat steps around a peak', () => {
    const points = waveTopEdge([{x: 95, lift: 5}, {x: -20, lift: 8}, {x: 40, lift: -3}, {x: NaN, lift: 4},
        {x: 55, lift: 18}], 0, 100, 30, 10);
    for (let i = 1; i < points.length; i++) assert.ok(points[i].x > points[i - 1].x);
    for (const p of points) {
        assert.ok(p.x >= 10 && p.x <= 90);
        assert.ok(p.y <= 30 && p.y >= 30 - 18);
    }
    // Strictly rising on the way up to the peak (no staircase plateaus).
    const rising = points.filter(p => p.x > 41 && p.x < 54);
    for (let i = 1; i < rising.length; i++) assert.ok(rising[i].y < rising[i - 1].y);
});

test('the corners rise with an icon at the end of the dock', () => {
    const points = waveTopEdge([{x: 15, lift: 12}, {x: 50, lift: 2}], 0, 100, 30, 10);
    assert.equal(points[0].y, 18);
    assert.equal(points.at(-1).y, 28);
});

test('wave edge without room or peaks is a flat line', () => {
    assert.deepEqual(waveTopEdge([], 0, 100, 30, 10), [{x: 10, y: 30}, {x: 90, y: 30}]);
    assert.deepEqual(waveTopEdge([{x: 5, lift: 9}], 0, 10, 30, 10), [{x: 0, y: 30}, {x: 10, y: 30}]);
});

import {spreadOffsets} from '../magnification.js';

const row = extras => extras.map((extra, i) => ({x: i * 50, width: 50, extra}));

test('spread keeps the point under the anchor fixed', () => {
    const items = row([0, 6, 15, 6, 0]);
    // Anchor at the centre of the middle icon: it does not move, its
    // neighbours move away by half of their own and its extra width.
    const {offsets, before, after} = spreadOffsets(items, 125);
    assert.equal(offsets[2], 0);
    assert.equal(offsets[1], -(6 / 2 + 15 / 2));
    assert.equal(offsets[3], 15 / 2 + 6 / 2);
    assert.equal(before + after, 27);
    assert.equal(before, 6 + 7.5);
});

test('spread at the first icon pushes everything else to the right', () => {
    const items = row([15, 6, 0, 0]);
    const {offsets, before, after} = spreadOffsets(items, 25);
    assert.equal(offsets[0], 0);
    assert.ok(offsets[1] > 0 && offsets[3] >= offsets[1]);
    assert.equal(before, 7.5);
    assert.equal(after, 13.5);
});

test('spread is continuous as the anchor moves and centres without an anchor', () => {
    const items = row([3, 9, 15, 9, 3]);
    let previous = spreadOffsets(items, 0).offsets;
    for (let a = 1; a <= 250; a++) {
        const current = spreadOffsets(items, a).offsets;
        current.forEach((o, i) => assert.ok(Math.abs(o - previous[i]) <= 0.31));
        previous = current;
    }
    const centred = spreadOffsets(items, NaN);
    assert.equal(centred.before, centred.after);
    assert.equal(spreadOffsets(items, 125).offsetAt(125), 0);
});
