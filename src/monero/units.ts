// Amount helpers. 1 XMR = 10^12 atomic units (piconero).

export const ATOMIC_PER_XMR = 1_000_000_000_000n;

export function formatXmr(atomic: bigint | string | number, maxDecimals = 12): string {
  const v = BigInt(atomic);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / ATOMIC_PER_XMR;
  let frac = (abs % ATOMIC_PER_XMR).toString().padStart(12, '0').slice(0, maxDecimals).replace(/0+$/, '');
  if (!frac && maxDecimals < 12 && abs % ATOMIC_PER_XMR !== 0n && whole === 0n) {
    // tiny non-zero amount that would round to 0: show more precision
    frac = (abs % ATOMIC_PER_XMR).toString().padStart(12, '0').replace(/0+$/, '');
  }
  return `${neg ? '-' : ''}${whole.toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
}

/** Parse a user-entered XMR amount ("1.5", "0,25") to atomic units. */
export function parseXmr(input: string): bigint {
  const s = input.trim().replace(',', '.');
  if (!/^\d+(\.\d{0,12})?$/.test(s) && !/^\.\d{1,12}$/.test(s)) throw new Error('Enter an amount like 0.25 (max 12 decimals)');
  const [w, f = ''] = s.split('.');
  const v = BigInt(w || '0') * ATOMIC_PER_XMR + BigInt(f.padEnd(12, '0') || '0');
  if (v <= 0n) throw new Error('Amount must be greater than zero');
  return v;
}
