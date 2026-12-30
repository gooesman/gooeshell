import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Columns2, Plus, Rows2, Ungroup, X } from 'lucide-react';
import { sessionAddress, sessionName } from '../shared/sessions';
import type { SessionInfo } from '../shared/types';
import { detachPane, leaves, mergePage, movePage, syncTabs, type Edge, type Pane } from './terminal-layout';
import { paneAt, sideName, useTerminalDrag } from './terminal-drag';
import './terminal-workspace.css';

export function useTerminalPages(sessions: SessionInfo[]) {
  const [pages, setPages] = useState<Pane[]>(() => [crypto.randomUUID()]);
  const groups = useMemo(() => pages.map(leaves), [pages]);
  const tabs = useMemo(() => groups.flat(), [groups]);
  const [activeId, setActiveId] = useState(tabs[0]);
  const byTab = useMemo(() => new Map(sessions.map(s => [s.tabId || s.id, s])), [sessions]);
  // Session order survives page moves, pane swaps and reconnects.
  const serials = useMemo(() => {
    const names = new Map<string, string[]>();
    for (const [id, session] of byTab) {
      const name = sessionName(session);
      const ids = names.get(name);
      if (ids) ids.push(id);
      else names.set(name, [id]);
    }
    const result = new Map<string, number>();
    for (const ids of names.values()) {
      if (ids.length > 1) ids.forEach((id, i) => result.set(id, i + 1));
    }
    return result;
  }, [byTab]);
  const activeTabId = sessions.find(s => s.id === activeId)?.tabId || activeId;
  const selected = groups.findIndex(ids => ids.includes(activeTabId));

  // The session controllers add and remove individual tabs, even inside a split.
  const setTabs = useCallback((change: React.SetStateAction<string[]>) => {
    setPages(current => syncTabs(current, typeof change === 'function' ? change(current.flatMap(leaves)) : change));
  }, []);
  const recent = useRef<string[]>([]);
  useLayoutEffect(() => {
    recent.current = [activeTabId, ...recent.current.filter(id => id !== activeTabId && tabs.includes(id))];
  }, [tabs, activeTabId]);
  const heads = useMemo(() => groups.map(ids => ids.includes(activeTabId) ? activeTabId :
    recent.current.find(id => ids.includes(id)) || ids[0]), [groups, activeTabId]);
  const activate = useCallback((id: string) => setActiveId(byTab.get(id)?.id || id), [byTab]);
  const merge = (source: string, target: string, edge: Edge | 'x' | 'y') => {
    if (!byTab.has(source) || !byTab.has(target)) return;
    setPages(current => mergePage(current, source, target, edge));
    activate(source);
  };
  const detach = (id: string) => {
    setPages(current => detachPane(current, id));
    activate(id);
  };
  const separate = (id: string) => {
    setPages(current => current.flatMap(page => leaves(page).includes(id) ? leaves(page) : [page]));
    activate(id);
  };
  return { tabs, setTabs, activeTabId, activeId, setActiveId, byTab, serials, groups, heads, selected,
    page: pages[selected], setPages, activate, merge, detach, separate };
}

export type Workspace = ReturnType<typeof useTerminalPages>;
type Drop = { target: string; style: React.CSSProperties } & ({ edge: Edge } | { after: boolean });

function dropAt(bar: HTMLElement, group: string[], terminal: boolean, x: number, y: number): Drop | null {
  const strip = bar.getBoundingClientRect();
  if (y >= strip.top && y <= strip.bottom && x >= strip.left && x <= strip.right) {
    const tabs = Array.from(bar.querySelectorAll<HTMLElement>('[data-workspace-tab]'));
    const over = tabs.find(tab => x < tab.getBoundingClientRect().right) || tabs.at(-1);
    const target = over?.dataset.workspaceTab;
    if (!over || !target || group.includes(target)) return null;
    const box = over.getBoundingClientRect();
    const after = x >= box.left + box.width / 2;
    return { target, after, style: { left: after ? box.right + 1 : box.left - 3, top: box.top, height: box.height } };
  }
  if (!terminal) return null;
  const pane = paneAt(x, y);
  if (!pane || group.includes(pane.target)) return null;
  const { target, edge, box: { left, top, width, height } } = pane;
  const horizontal = edge === 'left' || edge === 'right';
  return { target, edge, style: {
    left: edge === 'right' ? left + width / 2 : left, top: edge === 'bottom' ? top + height / 2 : top,
    width: horizontal ? width / 2 : width, height: horizontal ? height : height / 2,
  } };
}

export function TerminalTabs({ workspace, colors, closed, menu, close, create }: {
  workspace: Workspace; colors: Record<string, string>; closed: Record<string, string>;
  menu: (event: React.MouseEvent, id: string, session?: SessionInfo) => void;
  close: (id: string) => void; create: () => void;
}) {
  const { heads, groups, byTab, selected, activate, setPages, merge, separate } = workspace;
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    bar.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, workspace.activeTabId]);
  const { begin, dragged, drop, handlers } = useTerminalDrag<Drop>((source, strip, x, y, finish) => {
    const group = groups.find(ids => ids.includes(source));
    if (!group) return null;
    const bounds = strip.getBoundingClientRect();
    if (!finish && y >= bounds.top && y <= bounds.bottom) {
      if (x < bounds.left + 24) strip.scrollLeft -= 20;
      if (x > bounds.right - 24) strip.scrollLeft += 20;
    }
    return dropAt(strip, group, byTab.has(source), x, y);
  }, (source, hit) => {
    if ('edge' in hit) merge(source, hit.target, hit.edge);
    else setPages(current => movePage(current, source, hit.target, hit.after));
  });
  return <div className="tabbar" ref={bar} role="tablist" aria-label="终端标签" {...handlers}>
    {heads.map((id, i) => {
      const group = groups[i], session = byTab.get(id);
      const title = session ? sessionName(session) : '新标签页';
      const serial = workspace.serials.get(id);
      return <div role="tab" tabIndex={0} aria-selected={i === selected} key={group[0]} data-workspace-tab={id}
        data-tab-color={colors[id]} style={{ '--tab-color': colors[id] } as React.CSSProperties}
        data-tab-kind={session ? 'terminal' : 'home'} className={'terminal-tab' + (i === selected ? ' active' : '')}
        title={session ? '拖动排序，拖到其他终端区域可合并分屏' : '拖动排序'}
        onPointerDown={e => begin(e, id)}
        onContextMenu={event => menu(event, id, session)}
        onClick={e => { if (!dragged.current || !e.detail) activate(id); }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(id); } }}>
        <span className="tab-status" aria-hidden="true" style={{ color: !session || closed[session.id] ? 'var(--text-subtle)' : 'var(--connected)' }} />
        <span>{title}</span>
        {serial && <small className="tab-serial">{serial}</small>}
        {group.length > 1 ? <button className="tab-close tab-group" title="拆分为独立标签页"
          onClick={e => { e.stopPropagation(); separate(id); }} onKeyDown={e => e.stopPropagation()}><Ungroup size={13} />{group.length}</button>
          : <button className="tab-close" title="关闭标签页" aria-label={'关闭' + title + (serial ? ' ' + serial : '')} onClick={e => { e.stopPropagation(); close(id); }} onKeyDown={e => e.stopPropagation()}><X size={13} strokeWidth={1.8} /></button>}
      </div>;
    })}
    <button type="button" className="icon-button" title="新建标签页" aria-label="新建标签页" onClick={create}><Plus size={17} strokeWidth={1.7} /></button>
    {drop && ('edge' in drop ? <div className="pane-drop" style={drop.style}><span>放在{sideName[drop.edge]}侧</span></div> :
      <div className="tab-insertion" style={drop.style} />)}
  </div>;
}

export function MergeTargets({ workspace, source, close }: { workspace: Workspace; source: string; close: () => void }) {
  const { groups, byTab, merge } = workspace;
  return <div className="merge-targets">
    <p>按标签栏顺序合并，靠前的标签放在左侧或上方。</p>
    {groups.map((ids, index) => !ids.includes(source) && ids.map((target, i) => {
      const session = byTab.get(target);
      if (!session) return null;
      const place = (axis: 'x' | 'y') => { merge(source, target, axis); close(); };
      return <div key={target} className="merge-target">
        <div><strong>{index + 1}{ids.length > 1 && '.' + (i + 1)} · {sessionName(session)}</strong><span>{sessionAddress(session)}</span></div>
        <button className="button small secondary" onClick={() => place('x')}><Columns2 size={14} />左右分屏</button>
        <button className="button small secondary" onClick={() => place('y')}><Rows2 size={14} />上下分屏</button>
      </div>;
    }))}
  </div>;
}
