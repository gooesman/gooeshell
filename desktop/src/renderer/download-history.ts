import type { TransferInfo } from '../shared/types';

type HistoryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const key = 'gooeshell.download-history.v1';

export function updateTransferRows(previous: TransferInfo[], transfer: TransferInfo): TransferInfo[] {
  const index = previous.findIndex(item => item.id === transfer.id);
  if (index < 0) return [transfer, ...previous];
  const next = [...previous];
  next[index] = transfer;
  if (index > 0 && transfer.direction === 'download' && transfer.state === 'completed' && previous[index].state !== 'completed') {
    next.splice(index, 1);
    next.unshift(transfer);
  }
  return next;
}

// An empty array means the user opted in but has no downloads. No key means disabled.
function load(storage?: HistoryStorage): unknown[] | undefined {
  try {
    const raw = (storage ?? localStorage).getItem(key);
    if (!raw || raw.length > 1024 * 1024) return;
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value)) return value;
  } catch { /* Unavailable storage or invalid JSON. */ }
}

function localName(path: string): string | undefined {
  if (path.length > 4096 || /[\x00-\x1f\x7f]/.test(path)) return;
  const windows = /^[a-z]:[\\/]/i.test(path);
  if (!windows && (!path.startsWith('/') || path.includes('\\'))) return;
  const parts = path.slice(windows ? 3 : 1).split(/[\\/]/);
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return;
    if (windows && (/[<>:"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) return;
  }
  return parts.at(-1);
}

function downloads(values: unknown[]): TransferInfo[] {
  const rows: TransferInfo[] = [], seen = new Set<string>();
  for (const value of values) {
    if (!value || typeof value !== 'object') continue;
    const { id, direction, state, destination, total, done, mode, origin } = value as Partial<TransferInfo>;
    if (direction !== 'download' || state !== 'completed' || typeof destination !== 'string'
      || typeof id !== 'string' || !/^[\w.-]{1,128}$/.test(id) || seen.has(id)
      || typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || done !== total
      || (mode !== undefined && mode !== 'direct' && mode !== 'archive')
      || (origin !== undefined && origin !== 'manual' && origin !== 'mcp')) continue;
    const name = localName(destination);
    if (!name) continue;
    seen.add(id);
    rows.push({ id, direction, state, destination, total, done, mode, origin, name, source: '', sessionId: '' });
    if (rows.length === 100) break;
  }
  return rows;
}

export function downloadHistoryEnabled(storage?: HistoryStorage): boolean {
  return load(storage) !== undefined;
}

export function readDownloadHistory(storage?: HistoryStorage): TransferInfo[] {
  return downloads(load(storage) ?? []);
}

export function saveDownloadHistory(enabled: boolean, transfers: TransferInfo[], storage?: HistoryStorage): void {
  try {
    const target = storage ?? localStorage;
    if (!enabled) { target.removeItem(key); return; }
    const rows = downloads(transfers).map(({ id, direction, state, destination, total, done, mode, origin }) =>
      ({ id, direction, state, destination, total, done, mode, origin }));
    target.setItem(key, JSON.stringify(rows));
  } catch { /* Storage may be disabled or full. Transfers must keep working. */ }
}
