export function pct(values: number[], p: number): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}
export const ms = (x: number) => (Number.isNaN(x) ? 'n/a' : x.toFixed(x < 10 ? 1 : 0));
export function summary(values: number[]) {
  return { n: values.length, p50: pct(values, 0.5), p95: pct(values, 0.95), max: Math.max(...values) };
}
