import test from 'node:test';
import assert from 'node:assert/strict';
import {scaleAtDistance} from '../magnification.js';

test('scale is maximal at the pointer and returns to one outside the influence radius', () => {
    assert.equal(scaleAtDistance(0), 1.3);
    assert.equal(scaleAtDistance(1.7), 1);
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
