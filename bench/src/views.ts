import type { View } from './db.ts';

// The four views of the page test (Roberto's brief for phase 2).
export const pageViews: View[] = [
  { name: 'operator, no filter', scope: 'platform' },
  { name: 'busy tenant t01', scope: 'tenant', tenant: 't01' },
  { name: 'small tenant t10', scope: 'tenant', tenant: 't10' },
  { name: 'operator, family=withdrawal, latency>=300 ms', scope: 'platform', family: 'withdrawal', minLatency: 300 },
];

// Ten different views for the concurrent test: 3 operator views, 3 busy tenants, 4 small tenants.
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
