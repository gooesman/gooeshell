import type { HostProfile } from '../shared/types';

export function remoteDirectoryScope(profile: Pick<HostProfile, 'id' | 'host' | 'port' | 'username' | 'jumpHost'>) {
  const { id, host, port, username, jumpHost } = profile;
  return 'remote.' + JSON.stringify([id, host, port, username, jumpHost?.host, jumpHost?.port, jumpHost?.username]);
}

export type DirectoryTrail = { paths: string[]; index: number };

export function visitDirectory(trail: DirectoryTrail | undefined, path: string, index?: number): DirectoryTrail {
  if (trail && index !== undefined && trail.paths[index] === path) return { paths: trail.paths, index };
  if (trail && trail.paths[trail.index] === path) return trail;
  const paths = trail ? trail.paths.slice(0, trail.index + 1) : [];
  paths.push(path);
  if (paths.length > 100) paths.shift();
  return { paths, index: paths.length - 1 };
}

type Change = { left?: number; right?: number; before?: string; after?: string };

// Strip identical edges, then align changed lines with a bounded longest-common-subsequence table.
export function compareLines(local: string, remote: string) {
  const a = local.split('\n'), b = remote.split('\n');
  let i = 0, endA = a.length, endB = b.length;
  while (i < endA && i < endB && a[i] === b[i]) i++;
  while (endA > i && endB > i && a[endA-1] === b[endB-1]) { endA--; endB--; }
  const start = i, width = endB - i + 1, cells = width * (endA - i + 1);
  const byPosition = cells > 1_000_000;
  const table = new Uint32Array(byPosition ? 0 : cells);
  const offset = (x: number, y: number) => (x - start) * width + (y - start);
  if (!byPosition) for (let x = endA-1; x >= start; x--) for (let y = endB-1; y >= start; y--) {
    const p = offset(x,y);
    table[p] = a[x] === b[y] ? table[p+width+1]+1 : Math.max(table[p+width], table[p+1]);
  }
  const changes: Change[] = [];
  let j = start;
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) { i++; j++; continue; }
    if (changes.length >= 200) return { changes, byPosition, truncated: true };
    const p = offset(i,j);
    const change: Change = {};
    const remove = i < endA && (j === endB || byPosition || table[p+width] >= table[p+1]);
    const add = j < endB && (i === endA || byPosition || !remove || table[p+width+1] === table[p]);
    if (remove) { change.left = i + 1; change.before = a[i++]; }
    if (add) { change.right = j + 1; change.after = b[j++]; }
    changes.push(change);
  }
  return { changes, byPosition, truncated: false };
}
