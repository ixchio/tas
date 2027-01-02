import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { drawsNeeded, percent, probabilityAtMost, upperBound } from '../src/proof/bound.js';

/** The same bound by multiplying probabilities one draw at a time: too slow for real vaults, fine as a check. */
function bruteForce(population, drawn, alpha = 0.05) {
    let best = 0;
    for (let damaged = 0; damaged <= population; damaged++) {
        let probability = 1;
        for (let index = 0; index < drawn; index++) probability *= (population - damaged - index) / (population - index);
        if (probability > alpha * (1 + 1e-9)) best = damaged;
        else break;
    }
    return best;
}

describe('What a sample of chunks proves', () => {
    it('agrees with a draw-by-draw calculation', () => {
        for (const [population, drawn] of [[100, 10], [1000, 50], [2500, 120], [5000, 298], [37, 5]]) {
            assert.equal(
                upperBound({ population, probed: drawn }).damaged,
                bruteForce(population, drawn),
                `${drawn} clean draws from ${population}`
            );
        }
    });

    it('needs about 300 clean draws to be 95% sure under 1%, and 458 for 99%', () => {
        // The numbers behind the drill's defaults, from a vault of 87,000 chunks.
        assert.equal(drawsNeeded({ population: 87000, fraction: 0.01, confidence: 0.95 }), 298);
        assert.equal(drawsNeeded({ population: 87000, fraction: 0.01, confidence: 0.99 }), 458);
        const bound = upperBound({ population: 87000, probed: 298 });
        assert.ok(bound.fraction < 0.01 && bound.fraction > 0.0099, String(bound.fraction));
    });

    it('is exact when every chunk was read, and says nothing when none was', () => {
        assert.deepEqual(upperBound({ population: 20, probed: 20 }), { damaged: 0, fraction: 0, exact: true });
        assert.deepEqual(upperBound({ population: 20, probed: 20, failed: 3 }), { damaged: 3, fraction: 0.15, exact: true });
        assert.equal(upperBound({ population: 20, probed: 0 }), null);
        assert.equal(upperBound({ population: 0, probed: 0 }), null);
    });

    it('gets tighter with more draws and looser with a failure', () => {
        const few = upperBound({ population: 5000, probed: 50 }).fraction;
        const many = upperBound({ population: 5000, probed: 500 }).fraction;
        const withFailure = upperBound({ population: 5000, probed: 500, failed: 2 }).fraction;
        assert.ok(many < few);
        assert.ok(withFailure > many);
        assert.ok(upperBound({ population: 5000, probed: 500, failed: 2 }).damaged >= 2);
        assert.ok(upperBound({ population: 5000, probed: 500, confidence: 0.99 }).fraction > many);
    });

    it('is a probability, and falls as more chunks are damaged', () => {
        let last = 1;
        for (let damaged = 0; damaged <= 40; damaged += 5) {
            const p = probabilityAtMost(0, 200, damaged, 30);
            assert.ok(p >= 0 && p <= last + 1e-12);
            last = p;
        }
        // Every chunk damaged: five draws cannot show fewer than five bad ones.
        assert.equal(probabilityAtMost(4, 10, 10, 5), 0);
        assert.equal(probabilityAtMost(5, 10, 10, 5), 1);
    });

    it('prints a fraction the way a person says it', () => {
        assert.equal(percent(0), '0%');
        assert.equal(percent(0.0033), '0.33%');
        assert.equal(percent(0.0099), '0.99%');
        assert.equal(percent(0.05), '5.0%');
        assert.equal(percent(0.12), '12%');
        assert.equal(percent(0.000001), 'under 0.01%');
    });
});
