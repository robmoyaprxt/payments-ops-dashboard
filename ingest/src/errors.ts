// What a failed batch means (D-04, R-DATA-03). The ingest service treats the errors of a database write in four ways:
//   transient     the database cannot be reached or is not available right now: retry the same write, for as long as it takes;
//   bad_data      the database refused the data itself (a value out of range, a failed constraint): one event can poison a batch;
//   no_partition  an event inside the 24-hour window has no partition: stop without committing and alert, Kafka keeps the events;
//   unclassified  anything else (a bug, a permission, a missing table): also stop without committing and alert. Retrying forever
//                 would hide it, and skipping events would lose data.
export type DbErrorKind = 'transient' | 'bad_data' | 'no_partition' | 'unclassified';

const NETWORK = /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|ECONNABORTED|EHOSTUNREACH)$/;
const NETWORK_MESSAGE = /connection terminated|timeout exceeded when trying to connect|client has encountered a connection error|server closed the connection|the database system is (starting up|shutting down|in recovery)/i;

export function classifyDbError(e: unknown): DbErrorKind {
  const err = e as { code?: string; message?: string };
  const code = err.code ?? '', message = err.message ?? '';
  if (code === '23514' && /no partition/i.test(message)) return 'no_partition';   // before the class 23 rule below
  if (/^(22|23)/.test(code)) return 'bad_data';       // 22: data exception (value out of range, bad text, NUL byte). 23: integrity constraint (not null, check, unique)
  if (/^(08|53|40)/.test(code)) return 'transient';   // 08: connection exception. 53: out of resources. 40: serialization failure, deadlock
  if (['57P01', '57P02', '57P03', '57014', '55P03', '25006'].includes(code)) return 'transient';   // shutdown, cannot connect now, timeout, lock timeout, read-only (failover)
  if (NETWORK.test(code) || NETWORK_MESSAGE.test(message)) return 'transient';
  return 'unclassified';
}

export const sqlState = (e: unknown): string => (e as { code?: string }).code ?? 'none';
