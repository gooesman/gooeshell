import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import type { Edge } from './terminal-layout';

export function paneAt(x: number, y: number) {
  const handle = document.elementFromPoint(x, y);
  const pane = handle?.closest<HTMLElement>('[data-pane-tab][data-visible="true"]');
  const target = pane?.dataset.paneTab;
  if (!pane || !target) return null;
  const box = pane.getBoundingClientRect();
  const dx = (x - box.left) / box.width - .5, dy = (y - box.top) / box.height - .5;
  const edge: Edge = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'top' : 'bottom');
  const swap = !!handle?.closest('.pane-header') || Math.max(Math.abs(dx), Math.abs(dy)) <= .2;
  return { target, box, edge, swap };
}

export const sideName = { left: '左', right: '右', top: '上', bottom: '下' };

// Capture on the handle so crossing a divider or an xterm never starts a text selection.
export function useTerminalDrag<T>(
  locate: (source: string, area: HTMLElement, x: number, y: number, finish: boolean) => T | null,
  commit: (source: string, drop: T) => void,
) {
  const start = useRef<{ x: number; y: number; source: string; pointer: number } | null>(null);
  const dragged = useRef(false);
  const [drop, setDrop] = useState<T | null>(null);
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
  const begin = (e: PointerEvent<HTMLElement>, source: string) => {
    if (e.button !== 0 || !e.isPrimary || (e.target as Element).closest('button')) return false;
    e.preventDefault();
    dragged.current = false;
    start.current = { x: e.clientX, y: e.clientY, source, pointer: e.pointerId };
    e.currentTarget.setPointerCapture(e.pointerId);
    return true;
  };
  const drag = (event: PointerEvent<HTMLElement>, finish: boolean) => {
    const origin = start.current;
    if (!origin || event.pointerId !== origin.pointer) return;
    const { clientX: x, clientY: y } = event;
    if (!dragged.current && Math.hypot(x - origin.x, y - origin.y) < 5) {
      if (finish) cancel();
      return;
    }
    dragged.current = true;
    const hit = locate(origin.source, event.currentTarget, x, y, finish);
    if (!finish) { setDrop(hit); return; }
    cancel();
    if (hit) commit(origin.source, hit);
  };
  return { begin, dragged, drop, cancel, handlers: {
    onPointerMove: (e: PointerEvent<HTMLElement>) => drag(e, false),
    onPointerUp: (e: PointerEvent<HTMLElement>) => drag(e, true),
    onPointerCancel: cancel, onLostPointerCapture: cancel,
  } };
}
