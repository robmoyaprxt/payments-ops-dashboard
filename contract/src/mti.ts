import type { MessageClass } from './event.ts';

// The message class comes from the request's MTI (design 2a, R-DATA-10).
const CLASS_BY_MTI: Record<string, MessageClass> = {
  '0100': 'authorization',
  '0200': 'financial',
  '0120': 'advice',
  '0220': 'advice',
  '0400': 'reversal',
  '0420': 'reversal',
  '0800': 'network',
};

export function messageClassOf(mti: string): MessageClass | null {
  return CLASS_BY_MTI[mti] ?? null;
}
