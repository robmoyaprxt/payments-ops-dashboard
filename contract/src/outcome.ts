import mapping from './outcome-codes.json' with { type: 'json' };
import type { OutcomeClass } from './event.ts';

type Mapping = { default: Record<string, string>; vendors: Record<string, Record<string, string>> };

// R-DATA-08: each vendor's response codes map to a common outcome class through configuration; a vendor can override the
// default table. An unknown code becomes `unmapped`, which platform operators see, so a new code is noticed (design 2a).
export function classifyOutcome(vendorId: string, code: string, table: Mapping = mapping as Mapping): OutcomeClass {
  const cls = table.vendors[vendorId]?.[code] ?? table.default[code];
  return (cls as OutcomeClass | undefined) ?? 'unmapped';
}
