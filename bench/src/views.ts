import type { View } from './db.ts';

// Views of the single-viewer page test. The first four are the phase 2 views. The others were added after the third
// review: a vendor filter (reads the rollups), and filters that read the events (family alone, outcome class).
export const pageViews: View[] = [
  { name: 'operator, no filter', scope: 'platform' },
  { name: 'busy tenant t01', scope: 'tenant', tenant: 't01' },
  { name: 'small tenant t10', scope: 'tenant', tenant: 't10' },
  { name: 'operator, family=withdrawal, latency>=300 ms', scope: 'platform', family: 'withdrawal', minLatency: 300 },
  { name: 'operator, vendor v1', scope: 'platform', vendor: 'v1' },
  { name: 'operator, family=purchase', scope: 'platform', family: 'purchase' },
  { name: 'operator, outcome=declined', scope: 'platform', outcomeClass: 'declined' },
  { name: 'operator, outcome=timeout', scope: 'platform', outcomeClass: 'timeout' },
  { name: 'busy tenant t01, outcome=declined', scope: 'tenant', tenant: 't01', outcomeClass: 'declined' },
];

// Ten different views for the concurrent test: 3 operator views, 3 busy tenants, 4 small tenants (as in phase 2).
export const soakViews: View[] = [
  { name: 'op all', scope: 'platform' },
  { name: 'op vendor v1', scope: 'platform', vendor: 'v1' },
  { name: 'op withdrawal>=300ms', scope: 'platform', family: 'withdrawal', minLatency: 300 },
  { name: 't01', scope: 'tenant', tenant: 't01' },
  { name: 't02 purchase', scope: 'tenant', tenant: 't02', family: 'purchase' },
  { name: 't03 >=200ms', scope: 'tenant', tenant: 't03', minLatency: 200 },
  { name: 't10', scope: 'tenant', tenant: 't10' },
  { name: 't20', scope: 'tenant', tenant: 't20' },
  { name: 't30 transfer', scope: 'tenant', tenant: 't30', family: 'transfer' },
  { name: 't40', scope: 'tenant', tenant: 't40' },
];

// Fifty tenant viewers: every tenant, no filter (the third review's case).
export const tenantViews: View[] = Array.from({ length: 50 }, (_, i) => {
  const t = `t${String(i + 1).padStart(2, '0')}`;
  return { name: t, scope: 'tenant', tenant: t };
});
