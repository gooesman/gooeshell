import React, { useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, X } from 'lucide-react';
import type { SessionInfo } from '../shared/types';
import { sessionName, sessionAddress } from '../shared/sessions';
import { leaves, movePane, resizePane, type Edge, type Pane } from './terminal-layout';
import { paneAt, sideName, useTerminalDrag } from './terminal-drag';
import type { Workspace } from './TerminalTabs';

type Box = { left: number; top: number; width: number; height: number };
type Split = Exclude<Pane, string>;
const gap = 6;

function outerEdge(area: HTMLElement, x: number, y: number): Edge | undefined {
  const box = area.getBoundingClientRect();
  const distances = [x - box.left, box.right - x, y - box.top, box.bottom - y];
  const nearest = Math.min(...distances);
  if (nearest >= 0 && nearest <= 8) return (['left', 'right', 'top', 'bottom'] as const)[distances.indexOf(nearest)];
}

function minimum(pane: Pane, axis: Split['axis']): number {
  if (typeof pane === 'string') return axis === 'x' ? 160 : 90;
  const a = minimum(pane.first, axis), b = minimum(pane.second, axis);
  return pane.axis === axis ? a + b + gap : Math.max(a, b);
}

function Divider({ node, box, position, limit, setPages }: {
  node: Split; box: Box; position: number; limit: (length: number) => number; setPages: Workspace['setPages'];
}) {
  const vertical = node.axis === 'x';
  const length = (vertical ? box.width : box.height) - gap;
  const drag = useRef<{ pointer: number; start: number; at: number } | null>(null);
  const coordinate = (event: React.PointerEvent) => vertical ? event.clientX : event.clientY;
  const resize = (value: number) => {
    const ratio = limit(value) / length;
    setPages(current => resizePane(current, leaves(node.first)[0], leaves(node.second)[0], ratio));
  };
  return <div role="separator" className="pane-divider" aria-label={vertical ? '调整左右终端宽度' : '调整上下终端高度'}
    aria-orientation={vertical ? 'vertical' : 'horizontal'} tabIndex={0} aria-valuenow={Math.round(100 * position / length)}
    title="拖动调整大小，双击平分" style={vertical ? { ...box, left: box.left + position, width: gap } : { ...box, top: box.top + position, height: gap }}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.preventDefault();
      drag.current = { pointer: e.pointerId, start: coordinate(e), at: position };
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={e => {
      const from = drag.current;
      if (from && from.pointer === e.pointerId) resize(from.at + coordinate(e) - from.start);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onDoubleClick={() => resize(length / 2)}
    onKeyDown={e => {
      const keys = vertical ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (!keys.includes(e.key)) return;
      e.preventDefault(); resize(position + (e.key === keys[0] ? -16 : 16));
    }} />;
}

export function TerminalGrid({ workspace, region, sessions, closed, colors, close, inert, background, render, children }: {
  workspace: Workspace; region: React.RefObject<HTMLElement | null>; sessions: SessionInfo[];
  closed: Record<string, string>; colors: Record<string, string>; close: (id: string) => void;
  inert: boolean; background: string; children: React.ReactNode;
  render: (session: SessionInfo, visible: boolean) => React.ReactNode;
}) {
  const { page, activeId, setActiveId, setPages, detach } = workspace;
  const split = !!page && typeof page !== 'string';
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = region.current;
    if (!element || !split) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [region, split]);

  // Keep xterm instances as keyed siblings. Only their rectangles change when the tree changes.
  const boxes = new Map<string, Box>();
  const dividers: React.ReactNode[] = [];
  const place = (node: Pane, box: Box, output: Map<string, Box>) => {
    if (typeof node === 'string') { output.set(node, box); return; }
    const vertical = node.axis === 'x';
    const length = Math.max(1, (vertical ? box.width : box.height) - gap);
    const a = minimum(node.first, node.axis), b = minimum(node.second, node.axis);
    const scale = Math.min(1, length / (a + b));
    const limit = (n: number) => Math.round(Math.max(a * scale, Math.min(length - b * scale, n)));
    const position = limit(length * node.ratio);
    const offset = position + gap;
    if (output === boxes) dividers.push(<Divider key={leaves(node.second)[0]} node={node} box={box} position={position} limit={limit} setPages={setPages} />);
    place(node.first, vertical ? { ...box, width: position } : { ...box, height: position }, output);
    place(node.second, vertical ? { ...box, left: box.left + offset, width: length - position }
      : { ...box, top: box.top + offset, height: length - position }, output);
  };
  const bounds = { ...size, left: 0, top: 0 };
  if (split && size.width && size.height) place(page, bounds, boxes);

  const { begin, drop, cancel, handlers } = useTerminalDrag((source, area, x, y) => {
    if (!boxes.has(source)) return null;
    const outer = boxes.size > 2 ? outerEdge(area, x, y) : undefined;
    const hit = outer ? { target: source, edge: outer, swap: false } : paneAt(x, y);
    if (!hit || !boxes.has(hit.target) || (!outer && hit.target === source)) return null;
    const target = hit.target;
    const edge: Edge | 'center' = hit.swap ? 'center' : hit.edge;
    // Removing the source can expand its sibling. Preview the final rectangle, not half the old target.
    const [next] = movePane([page], source, target, edge, !!outer);
    if (next === page) return null;
    const preview = new Map<string, Box>();
    place(next, bounds, preview);
    return { target, edge, whole: !!outer, box: preview.get(source) };
  }, (source, hit) => setPages(current => movePane(current, source, hit.target, hit.edge, hit.whole)));
  useLayoutEffect(cancel, [page, inert, cancel]);

  return <section className="terminal-region" ref={region} inert={inert} {...handlers}>
    {sessions.map(session => {
      const id = session.tabId || session.id;
      const box = boxes.get(id);
      const active = session.id === activeId;
      const visible = !!box || active;
      const focus = () => { if (visible && !active) setActiveId(session.id); };
      return <div key={id} data-terminal-session={session.id} data-session-kind={session.kind || 'ssh'}
        data-pane-tab={id} data-active={active} data-visible={visible}
        className={'terminal-instance' + (!visible ? ' hidden' : box ? ' split-pane' : '')}
        style={{ background, ...box }} onPointerDownCapture={focus} onFocusCapture={focus}>
        {box && <div className="pane-header" data-tab-color={colors[id]} style={{ '--tab-color': colors[id] } as React.CSSProperties}
          title={sessionAddress(session) + ' · 拖到其他窗格中央交换位置，拖到边缘分屏'} onPointerDown={e => {
          if (!begin(e, id)) return;
          e.currentTarget.parentElement?.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')?.focus({ preventScroll: true });
        }}>
          <i style={{ background: closed[session.id] ? 'var(--text-subtle)' : 'var(--connected)' }} />
          <span>{sessionName(session)}</span>
          {workspace.serials.has(id) && <small className="tab-serial">{workspace.serials.get(id)}</small>}
          <button title="移到独立标签页" aria-label="移到独立标签页" onClick={() => detach(id)}><ArrowUpRight size={14} /></button>
          <button title="关闭此终端" aria-label="关闭此终端" onClick={() => close(id)}><X size={14} /></button>
        </div>}
        {render(session, visible)}
      </div>;
    })}
    {dividers}
    {drop && <div className="pane-drop" style={drop.box}>
      <span>{drop.edge === 'center' ? '交换位置' : `放在${drop.whole ? '整页' : ''}${sideName[drop.edge]}侧`}</span>
    </div>}
    {children}
  </section>;
}
