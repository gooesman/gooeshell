// Leaves identify stable tabs. Reconnecting changes a session ID, not its layout.
export type Pane = string | { axis: 'x' | 'y'; first: Pane; second: Pane; ratio: number };
export type Edge = 'left' | 'right' | 'top' | 'bottom';

export function leaves(pane: Pane): string[] {
  return typeof pane === 'string' ? [pane] : [...leaves(pane.first), ...leaves(pane.second)];
}

function pageIndex(pages: Pane[], id: string) {
  return pages.findIndex(page => leaves(page).includes(id));
}

// Only descend through unchanged nodes. Removing a child promotes its sibling.
function edit(pane: Pane, change: (node: Pane) => Pane | undefined): Pane | undefined {
  const next = change(pane);
  if (next !== pane || typeof pane === 'string') return next;
  const first = edit(pane.first, change);
  const second = edit(pane.second, change);
  if (first === undefined) return second;
  if (second === undefined) return first;
  return first === pane.first && second === pane.second ? pane : { ...pane, first, second };
}

export function syncTabs(pages: Pane[], tabs: string[]): Pane[] {
  const pending = new Set(tabs);
  const next: Pane[] = [];
  for (const page of pages) {
    const kept = edit(page, node => typeof node === 'string' && !pending.delete(node) ? undefined : node);
    if (kept !== undefined) next.push(kept);
  }
  next.push(...pending);
  return next.length === pages.length && next.every((page, i) => page === pages[i]) ? pages : next;
}

export function movePage(pages: Pane[], source: string, target: string, after: boolean): Pane[] {
  const from = pageIndex(pages, source), to = pageIndex(pages, target);
  if (from < 0 || to < 0 || from === to) return pages;
  const at = to + (after ? 1 : 0) - (from < to ? 1 : 0);
  if (at === from) return pages;
  const next = pages.slice();
  next.splice(from, 1);
  next.splice(at, 0, pages[from]);
  return next;
}

function splitPane(source: Pane, target: Pane, edge: Edge): Exclude<Pane, string> {
  const before = edge === 'left' || edge === 'top';
  return {
    axis: edge === 'left' || edge === 'right' ? 'x' : 'y',
    first: before ? source : target,
    second: before ? target : source,
    ratio: 0.5,
  };
}

export function mergePage(pages: Pane[], source: string, target: string, edge: Edge | 'x' | 'y'): Pane[] {
  const from = pageIndex(pages, source), to = pageIndex(pages, target);
  if (from < 0 || to < 0 || from === to) return pages;
  if (edge === 'x') edge = from < to ? 'left' : 'right';
  if (edge === 'y') edge = from < to ? 'top' : 'bottom';
  const split = splitPane(pages[from], target, edge);
  const next = pages.slice();
  next[to] = edit(pages[to], node => node === target ? split : node)!;
  next.splice(from, 1);
  return next;
}

export function movePane(pages: Pane[], source: string, target: string, edge: Edge | 'center', whole = false): Pane[] {
  const index = pageIndex(pages, source);
  const page = pages[index];
  if (index < 0 || typeof page === 'string' || !leaves(page).includes(target)) return pages;
  if (source === target && (!whole || edge === 'center')) return pages;
  const next = pages.slice();
  if (edge === 'center') {
    next[index] = edit(page, node => node === source ? target : node === target ? source : node)!;
    return next;
  }

  // Collapse the old slot before splitting the destination. Keep an existing divider when reordering its children.
  let parent: Exclude<Pane, string> | undefined;
  const remaining = edit(page, node => {
    if (typeof node !== 'string' && (node.first === source || node.second === source)) parent = node;
    return node === source ? undefined : node;
  })!;
  const split = splitPane(source, whole ? remaining : target, edge);
  if (parent?.axis === split.axis) {
    if (parent.first === split.first && parent.second === split.second) return pages;
    if (parent.first === split.second && parent.second === split.first) split.ratio = parent.ratio;
  }
  next[index] = whole ? split : edit(remaining, node => node === target ? split : node)!;
  return next;
}

export function detachPane(pages: Pane[], id: string): Pane[] {
  const index = pageIndex(pages, id);
  if (index < 0 || pages[index] === id) return pages;
  const remaining = edit(pages[index], node => node === id ? undefined : node)!;
  const next = pages.slice();
  next.splice(index, 1, remaining, id);
  return next;
}

function firstLeaf(pane: Pane): string {
  while (typeof pane !== 'string') pane = pane.first;
  return pane;
}

export function resizePane(pages: Pane[], first: string, second: string, ratio: number): Pane[] {
  if (!(ratio > 0 && ratio < 1)) return pages;
  const index = pageIndex(pages, first);
  if (index < 0) return pages;
  const resized = edit(pages[index], node => {
    if (typeof node === 'string' || firstLeaf(node.second) !== second || firstLeaf(node.first) !== first || node.ratio === ratio) return node;
    return { ...node, ratio };
  })!;
  if (resized === pages[index]) return pages;
  const next = pages.slice();
  next[index] = resized;
  return next;
}
