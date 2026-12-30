// Runs one load test of bench/ against the product database and records the database container's CPU once a second, from its
// cgroup counters, next to the harness's own output. Saved to bench/results/dbcpu-<test>-<time>.json.
//   node scripts/db-cpu.ts soak | soak:tenants
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const test = process.argv[2] ?? 'soak';
const root = new URL('..', import.meta.url).pathname;
const CPUS = 4; // the container's limit (docker-compose.yml)

const loop = `i=0; while [ $i -lt 150 ]; do echo "$(date +%s.%N) $(awk '/^usage_usec|^throttled_usec/ {printf "%s ", $2}' /sys/fs/cgroup/cpu.stat)"; sleep 1; i=$((i+1)); done`;
const sampler = spawn('docker', ['compose', 'exec', '-T', 'postgres', 'sh', '-c', loop], { cwd: root });
const raw: { at: number; t: number; usage: number; throttled: number }[] = [];
createInterface({ input: sampler.stdout }).on('line', (l) => {
  const [t, usage, throttled] = l.trim().split(/\s+/).map(Number);
  raw.push({ at: Date.now(), t, usage, throttled });
});
const samplerEnded = new Promise((r) => sampler.on('close', r));
await new Promise((r) => setTimeout(r, 3000));

let started = 0;
const bench = spawn('npm', ['run', test], {
  cwd: `${root}bench`,
  env: { ...process.env, BENCH_ENV_FILE: '../.env', BENCH_DB_PORT: '55433' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
createInterface({ input: bench.stdout }).on('line', (l) => {
  if (l.startsWith('soak:')) started = Date.now();
  console.log(l);
});
const code = await new Promise<number>((r) => bench.on('close', r));
await samplerEnded;

// Cores used between two samples, by seconds since the harness started its viewers.
const samples = raw.slice(1).map((s, i) => ({
  second: Math.round((s.at - started) / 1000),
  cores: (s.usage - raw[i].usage) / 1e6 / (s.t - raw[i].t),
}));
const summary = (from: number, to: number) => {
  const x = samples.filter((s) => s.second > from && s.second <= to).map((s) => s.cores);
  return {
    seconds: x.length,
    meanCores: +(x.reduce((a, b) => a + b, 0) / x.length).toFixed(2),
    maxCores: +Math.max(...x).toFixed(2),
    secondsAtLimit: x.filter((c) => c >= 0.95 * CPUS).length,
  };
};
const report = { test, cpus: CPUS, warmUp: summary(0, 10), measured: summary(10, 70), samples };
console.log(`\nDATABASE CPU (limit ${CPUS} cores)`);
console.table({ 'warm-up, 0 to 10 s': report.warmUp, 'measured, 10 to 70 s': report.measured });
writeFileSync(
  `${root}bench/results/dbcpu-${test.replace(':', '-')}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
  JSON.stringify(report, null, 1),
);
process.exit(code);
