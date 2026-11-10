import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFee, perByteFor } from '../../src/monero/fees.ts';
import { formatXmr, parseXmr } from '../../src/monero/units.ts';
import { estimateHeightAt, NETWORKS } from '../../src/monero/networks.ts';

const est = (fees: number[]) => ({ fee: BigInt(fees[0]), fees: fees.map(BigInt), quantizationMask: 10000n });

test('fee check: normal fee passes, inflated fee is blocked', () => {
  const honest = [est([20000, 80000, 320000, 4000000]), est([20000, 80000, 320000, 4000000])];
  const weight = 1500;
  const expected = 80000n * 1500n;
  assert.equal(checkFee(expected, weight, 2, honest).level, 'ok');
  assert.equal(checkFee(expected + expected / 10n, weight, 2, honest).level, 'ok', 'quantization slack');
  assert.equal(checkFee(expected * 2n, weight, 2, honest).level, 'warn');
  assert.equal(checkFee(expected * 50n, weight, 2, honest).level, 'block', 'malicious node inflating fees');
  assert.equal(checkFee(0n, weight, 2, honest).level, 'block');
  assert.equal(checkFee(expected, weight, 2, []).level, 'warn', 'cannot verify without independent nodes');
});

test('fee check uses the median, so one lying witness cannot unblock a bad fee', () => {
  const ests = [est([20000, 80000]), est([20000, 80000]), est([20000000, 80000000])];
  assert.equal(checkFee(80000n * 1500n * 50n, 1500, 2, ests).level, 'block');
});

test('perByteFor falls back to legacy multipliers', () => {
  assert.equal(perByteFor({ fee: 100n, fees: [], quantizationMask: 1n }, 3), 2500n);
  assert.equal(perByteFor(est([1, 2, 3, 4]), 0), 2n, 'default priority = normal');
});

test('formatXmr / parseXmr', () => {
  assert.equal(formatXmr(100000000000n), '0.1');
  assert.equal(formatXmr(1234567890123456n), '1,234.567890123456');
  assert.equal(formatXmr(0n), '0');
  assert.equal(parseXmr('0.1'), 100000000000n);
  assert.equal(parseXmr('1,5'), 1500000000000n);
  assert.equal(parseXmr('.000000000001'), 1n);
  assert.throws(() => parseXmr('0'));
  assert.throws(() => parseXmr('1.0000000000001'), /12 decimals/);
  assert.throws(() => parseXmr('abc'));
});

test('restore height estimate follows the real block-time history and errs early', () => {
  const [h, t] = NETWORKS.stagenet.timeline.at(-1)!;
  assert.equal(estimateHeightAt('stagenet', new Date(t * 1000), 0), h);
  assert.equal(estimateHeightAt('stagenet', new Date((t + 86400) * 1000), 1), h, 'one day of margin = 720 blocks');
  assert.equal(estimateHeightAt('mainnet', new Date('2014-04-18T00:00:00Z')), 0);
  // mainnet had 60s blocks until the v2 fork at 1009827 (March 2016)
  const fork = estimateHeightAt('mainnet', new Date(1458748658 * 1000), 0);
  assert.equal(fork, 1009827);
  const mid2015 = estimateHeightAt('mainnet', new Date('2015-07-01T00:00:00Z'), 0);
  assert.ok(mid2015 > 600_000 && mid2015 < 650_000, `mid-2015 ≈ 620k, got ${mid2015}`);
  const jan2020 = estimateHeightAt('mainnet', new Date('2020-01-01T00:00:00Z'), 0);
  assert.ok(Math.abs(jan2020 - 2_010_000) < 15_000, `Jan 2020 ≈ 2.01M, got ${jan2020}`);
  assert.ok(estimateHeightAt('mainnet', new Date(), 3) < estimateHeightAt('mainnet', new Date(), 0));
});
