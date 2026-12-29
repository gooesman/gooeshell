import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Columns2, Plus, Rows2, Ungroup } from 'lucide-react';
import { sessionAddress, sessionName } from '../shared/sessions';
import type { SessionInfo } from '../shared/types';
import { detachPane, leaves, mergePage, movePage, syncTabs, type Edge, type Pane } from './terminal-layout';
import './terminal-workspace.css';

export function useTerminalPages(sessions: SessionInfo[]) {
  const [pages, setPages] = useState<Pane[]>(() => [crypto.randomUUID()]);
  const groups = useMemo(() => pages.map(leaves), [pages]);
  const tabs = useMemo(() => groups.flat(), [groups]);
  const [activeId, setActiveId] = useState(tabs[0]);
  const byTab = useMemo(() => new Map(sessions.map(s => [s.tabId || s.id, s])), [sessions]);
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
  const merge = (source: string, target: string, edge: Edge) => {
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
  return { tabs, setTabs, activeTabId, activeId, setActiveId, byTab, groups, heads, selected,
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
  const pane = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-pane-tab][data-visible="true"]');
  const target = pane?.dataset.paneTab;
  if (!pane || !target || group.includes(target)) return null;
  const { left, top, width, height } = pane.getBoundingClientRect();
  const dx = (x - left) / width - .5, dy = (y - top) / height - .5;
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const edge = horizontal ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'top' : 'bottom');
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
  const start = useRef<{ x: number; y: number; source: string; pointer: number } | null>(null);
  const dragged = useRef(false);
  const [drop, setDrop] = useState<Drop | null>(null);
  useLayoutEffect(() => {
    bar.current?.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, workspace.activeTabId]);
  const cancel = useCallback(() => {
    start.current = null;
    setDrop(null);
  }, []);
  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && start.current) {
        event.preventDefault(); event.stopPropagation(); dragged.current = true; cancel();
      }
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancel);
    return () => { window.removeEventListener('keydown', escape, true); window.removeEventListener('blur', cancel); };
  }, [cancel]);
  const drag = (event: React.PointerEvent<HTMLDivElement>, finish: boolean) => {
    const origin = start.current;
    if (!origin || event.pointerId !== origin.pointer) return;
    const { clientX: x, clientY: y, currentTarget: strip } = event;
    const source = origin.source;
    const group = groups.find(ids => ids.includes(source));
    if (!group || (!dragged.current && Math.hypot(x - origin.x, y - origin.y) < 5)) {
      if (finish) cancel();
      return;
    }
    dragged.current = true;
    const bounds = strip.getBoundingClientRect();
    if (!finish && y >= bounds.top && y <= bounds.bottom) {
      if (x < bounds.left + 24) strip.scrollLeft -= 20;
      if (x > bounds.right - 24) strip.scrollLeft += 20;
    }
    const hit = dropAt(strip, group, byTab.has(source), x, y);
    if (!finish) { setDrop(hit); return; }
    cancel();
    if (!hit) return;
    if ('edge' in hit) merge(source, hit.target, hit.edge);
    else setPages(current => movePage(current, source, hit.target, hit.after));
  };
  return <div className="tabbar" ref={bar} role="tablist" aria-label="终端标签"
    onPointerMove={e => drag(e, false)} onPointerUp={e => drag(e, true)}
    onPointerCancel={cancel} onLostPointerCapture={cancel}>
    {heads.map((id, i) => {
      const group = groups[i], session = byTab.get(id);
      const title = session ? sessionName(session) : '新标签页';
      return <div role="tab" tabIndex={0} aria-selected={i === selected} key={group[0]} data-workspace-tab={id}
        data-tab-color={colors[id]} style={{ '--tab-color': colors[id] } as React.CSSProperties}
        data-tab-kind={session ? 'terminal' : 'home'} className={'terminal-tab' + (i === selected ? ' active' : '')}
        title={session ? '拖动排序，拖到其他终端区域可合并分屏' : '拖动排序'}
        onPointerDown={e => {
          if (e.button !== 0 || (e.target as Element).closest('button')) return;
          e.preventDefault();
          dragged.current = false;
          start.current = { x: e.clientX, y: e.clientY, source: id, pointer: e.pointerId };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onContextMenu={event => menu(event, id, session)}
        onClick={e => { if (!dragged.current || !e.detail) activate(id); }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(id); } }}>
        <span aria-hidden="true" style={{ color: !session || closed[session.id] ? 'var(--text-subtle)' : 'var(--connected)' }}>{session ? '●' : '○'}</span>
        <span>{title}</span>
        {group.length > 1 ? <button className="tab-close tab-group" title="拆分为独立标签页"
          onClick={e => { e.stopPropagation(); separate(id); }} onKeyDown={e => e.stopPropagation()}><Ungroup size={13} />{group.length}</button>
          : <button className="tab-close" title="关闭标签页" aria-label={'关闭' + title} onClick={e => { e.stopPropagation(); close(id); }} onKeyDown={e => e.stopPropagation()}>×</button>}
      </div>;
    })}
    <button type="button" className="icon-button" title="新建标签页" aria-label="新建标签页" onClick={create}><Plus size={15} strokeWidth={1.7} /></button>
    {drop && ('edge' in drop ? <div className="pane-drop" style={drop.style}><span>放在{{ left: '左', right: '右', top: '上', bottom: '下' }[drop.edge]}侧</span></div> :
      <div className="tab-insertion" style={drop.style} />)}
  </div>;
}

export function MergeTargets({ workspace, source, close }: { workspace: Workspace; source: string; close: () => void }) {
  const { groups, byTab, merge } = workspace;
  return <div className="merge-targets">
    <p>选择目标终端，将当前标签页放在它的右侧或下方。</p>
    {groups.map((ids, index) => !ids.includes(source) && ids.map((target, i) => {
      const session = byTab.get(target);
      if (!session) return null;
      const place = (edge: Edge) => { merge(source, target, edge); close(); };
      return <div key={target} className="merge-target">
        <div><strong>{index + 1}{ids.length > 1 && '.' + (i + 1)} · {sessionName(session)}</strong><span>{sessionAddress(session)}</span></div>
        <button className="button small secondary" onClick={() => place('right')}><Columns2 size={14} />左右分屏</button>
        <button className="button small secondary" onClick={() => place('bottom')}><Rows2 size={14} />上下分屏</button>
      </div>;
    }))}
  </div>;
}
