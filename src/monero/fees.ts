// Fee sanity check. The wallet computes the fee from the connected node's
// fee estimate, so a malicious node could make you overpay. Before sending we
// compare the fee with estimates from independent nodes and refuse fees that
// are far above what the rest of the network reports.

import type { FeeEstimate } from './daemon.ts';

export interface FeeCheck {
  level: 'ok' | 'warn' | 'block';
  message: string;
  expected?: bigint; // highest fee independent nodes would ask for this tx
}

// wallet2 priorities 1..4 = low, normal, elevated, priority
const LEGACY_MULTIPLIERS = [1n, 5n, 25n, 1000n];

export function perByteFor(est: FeeEstimate, priority: number): bigint {
  const p = Math.min(4, Math.max(1, priority || 2));
  if (est.fees.length >= p) return est.fees[p - 1];
  return est.fee * LEGACY_MULTIPLIERS[p - 1];
}

function median(values: bigint[]): bigint {
  const s = values.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[Math.floor(s.length / 2)];
}

/**
 * @param fee     fee of the created transaction (atomic units)
 * @param weight  transaction weight in bytes
 * @param priority wallet2 priority (1..4; 0 = default = normal)
 * @param independent fee estimates from nodes other than the one used to build the tx
 */
export function checkFee(fee: bigint, weight: number, priority: number, independent: FeeEstimate[]): FeeCheck {
  if (fee <= 0n) return { level: 'block', message: 'Transaction has no fee' };
  if (!independent.length) {
    return { level: 'warn', message: 'Could not compare the fee with other nodes. Check that it looks reasonable.' };
  }
  // fee quantization rounds up; allow for it plus a margin for estimate drift
  const perByte = median(independent.map((e) => perByteFor(e, priority)));
  const expected = perByte * BigInt(Math.max(1, Math.ceil(weight)));
  if (fee > expected * 3n) {
    return {
      level: 'block',
      expected,
      message: 'This fee is far higher than other nodes ask for. The node you are connected to may be malicious — switch node and try again.',
    };
  }
  if (fee > expected * 3n / 2n) {
    return { level: 'warn', expected, message: 'The fee is somewhat higher than other nodes report.' };
  }
  return { level: 'ok', expected, message: 'Fee matches what independent nodes report.' };
}
