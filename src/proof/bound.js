/**
 * How sure can a sample make us?
 *
 * The drill reads a random handful of chunks and compares each with its
 * fingerprint. If the vault holds N chunks of which D are damaged, and k chunks
 * were drawn without replacement, the number of damaged chunks among them
 * follows the hypergeometric distribution. Seeing f or fewer damaged ones is
 * unlikely when D is large, so D has an upper limit at any confidence we pick.
 * With no failures this is close to the "rule of three": k clean draws make us
 * 95% sure that fewer than about 3/k of the chunks are damaged.
 */

// Lanczos approximation of ln(gamma(x)), good to about 15 digits for x > 0.
const LANCZOS = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7
];

function logGamma(x) {
    if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
    x -= 1;
    let sum = LANCZOS[0];
    for (let i = 1; i < LANCZOS.length; i++) sum += LANCZOS[i] / (x + i);
    const t = x + 7.5;
    return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(sum);
}

function logChoose(n, k) {
    if (k < 0 || k > n) return -Infinity;
    return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1);
}

/** P(at most `failed` damaged chunks among `drawn`), when `damaged` of `population` are damaged. */
export function probabilityAtMost(failed, population, damaged, drawn) {
    const total = logChoose(population, drawn);
    let sum = 0;
    for (let x = 0; x <= Math.min(failed, damaged, drawn); x++) {
        sum += Math.exp(logChoose(damaged, x) + logChoose(population - damaged, drawn - x) - total);
    }
    return Math.min(1, sum);
}

/**
 * The most damaged chunks the sample cannot rule out.
 *
 * @param {object} sample
 * @param {number} sample.population  chunks the draws came from
 * @param {number} sample.probed      chunks drawn and read back
 * @param {number} [sample.failed]    of those, how many did not match
 * @param {number} [sample.confidence] for example 0.95
 * @returns {{ damaged: number, fraction: number, exact: boolean } | null}
 *   null when nothing was drawn. `exact` is true when every chunk was read.
 */
export function upperBound({ population, probed, failed = 0, confidence = 0.95 }) {
    if (!(population > 0) || !(probed > 0)) return null;
    if (probed >= population) return { damaged: failed, fraction: failed / population, exact: true };
    const alpha = 1 - confidence;
    // P(at most `failed` bad draws) only falls as D grows, so search for the last D that stays likely.
    let low = failed;
    let high = population;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (probabilityAtMost(failed, population, middle, probed) >= alpha) low = middle;
        else high = middle - 1;
    }
    return { damaged: low, fraction: low / population, exact: false };
}

/** How many clean draws make us `confidence` sure that under `fraction` of the chunks are damaged. */
export function drawsNeeded({ population, fraction, confidence = 0.95 }) {
    if (!(population > 0) || !(fraction > 0)) return null;
    const allowed = Math.max(0, Math.ceil(fraction * population) - 1);
    let low = 1;
    let high = population;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const bound = upperBound({ population, probed: middle, failed: 0, confidence });
        if (bound.damaged <= allowed) high = middle;
        else low = middle + 1;
    }
    return low;
}

/** "0.9%", "0.33%" or "under 0.01%". */
export function percent(fraction) {
    if (fraction === 0) return '0%';
    const value = fraction * 100;
    if (value < 0.01) return 'under 0.01%';
    return `${value >= 10 ? value.toFixed(0) : value >= 1 ? value.toFixed(1) : value.toFixed(2).replace(/0$/, '')}%`;
}
