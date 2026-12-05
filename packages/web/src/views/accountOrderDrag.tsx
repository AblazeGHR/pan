import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';

/** Fixed rows, independent preview. Only a valid release proposes a completed order.
 * Row geometry is cached in list coordinates, invalidated by ResizeObserver;
 * pointer frames read only the list and scrollport bounds, never every row. */
export function useAccountOrderDrag({ ids, names, disabled, scope, listRef, rows, onDrop, onStart }: {
  ids: string[]; names: Map<string, string>; disabled: boolean; scope: string;
  listRef: RefObject<HTMLUListElement | null>;
  rows: RefObject<Map<string, HTMLLIElement>>;
  onDrop: (ids: string[]) => void; onStart: () => void;
}) {
  const latest = useRef({ ids, names, disabled, onDrop, onStart });
  latest.current = { ids, names, disabled, onDrop, onStart };
  const [preview, setPreview] = useState<{ id: string; target: number | null } | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const positionOverlay = useRef<(() => void) | null>(null);
  // Native touch input can send just one move. Its animation frame may run
  // before React commits the portal; position the newly mounted refs before
  // paint too, without waiting for another pointer event.
  useLayoutEffect(() => { positionOverlay.current?.(); }, [preview?.id, preview?.target]);
  const cancel = () => cleanup.current?.();
  const identity = ids.join('\0');
  useEffect(() => { cancel(); }, [disabled, scope, identity]);
  useEffect(() => () => { cleanup.current?.(); }, []);

  const begin = (event: ReactPointerEvent<HTMLButtonElement>, id: string) => {
    if (latest.current.disabled || !event.isPrimary && event.isPrimary !== undefined
      || event.button !== 0 || cleanup.current) return;
    const list = listRef.current;
    if (!list) return;
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX, startY = event.clientY;
    let x = startX, y = startY, active = false, target: number | null = null;
    let dirty = true, frame = 0, previousTime = 0;
    let geometry: { id: string; top: number; bottom: number; center: number }[] = [];
    const original = [...latest.current.ids];
    const others = original.filter(other => other !== id);
    const scrollport = list.closest('section');
    const invalidate = () => { dirty = true; schedule(); };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(invalidate);
    observer?.observe(list);
    for (const row of rows.current.values()) observer?.observe(row);

    const finish = (commit = false) => {
      if (cleanup.current !== cancelDrag) return;
      cleanup.current = null;
      positionOverlay.current = null;
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancelled);
      window.removeEventListener('blur', cancelDrag);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', invalidate);
      document.removeEventListener('visibilitychange', hidden);
      handle.removeEventListener('lostpointercapture', cancelled);
      try { if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId); } catch { /* detached */ }
      setPreview(null);
      if (commit && active && target !== null && !latest.current.disabled) {
        const next = [...others];
        next.splice(target, 0, id);
        latest.current.onDrop(next);
      }
    };
    const cancelDrag = () => finish();
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelDrag(); } };
    const hidden = () => { if (document.hidden) cancelDrag(); };
    const cancelled = (e: PointerEvent) => { if (e.pointerId === pointerId) cancelDrag(); };
    const update = () => {
      if (!active) return;
      const bounds = list.getBoundingClientRect();
      const port = scrollport?.getBoundingClientRect();
      if (dirty) {
        geometry = original.flatMap(rowId => {
          const rect = rows.current.get(rowId)?.getBoundingClientRect();
          return rect ? [{ id: rowId, top: rect.top - bounds.top, bottom: rect.bottom - bounds.top,
            center: rect.top + rect.height / 2 - bounds.top }] : [];
        });
        dirty = false;
      }
      const top = Math.max(0, port?.top ?? 0, bounds.top);
      const bottom = Math.min(innerHeight, port?.bottom ?? innerHeight, bounds.bottom);
      const valid = x >= Math.max(0, bounds.left) && x <= Math.min(innerWidth, bounds.right)
        && y >= top && y <= bottom && isFinite(y);
      target = valid ? geometry.filter(row => row.id !== id && y > bounds.top + row.center).length : null;
      setPreview(current => current?.id === id && current.target === target ? current : { id, target });
      if (ghost.current) {
        ghost.current.style.transform = `translate3d(${Math.max(8, Math.min(x + 14, innerWidth - Math.min(280, innerWidth - 16) - 8))}px,${Math.max(8, Math.min(y + 18, innerHeight - 90))}px,0)`;
      }
      if (line.current) {
        const otherRows = geometry.filter(row => row.id !== id);
        const anchor = target === null ? null : otherRows[target];
        const offset = anchor ? Math.max(0, anchor.top - 4) : otherRows.at(-1)?.bottom ?? 0;
        // The insertion gap can lie just beyond the scrollport while the
        // pointer is still on a valid visible row. Keep its marker visible at
        // that edge; the preview still reports the actual destination index.
        const lineY = Math.max(top, Math.min(bounds.top + offset, bottom - 4));
        line.current.style.display = target === null ? 'none' : 'block';
        line.current.style.transform = `translate3d(${bounds.left}px,${lineY}px,0)`;
        line.current.style.width = `${bounds.width}px`;
      }
    };
    const tick = (time: number) => {
      frame = 0;
      if (!active || cleanup.current !== cancelDrag) return;
      update();
      const port = scrollport?.getBoundingClientRect();
      if (port && scrollport && x >= port.left && x <= port.right && y >= Math.max(0, port.top) && y <= Math.min(innerHeight, port.bottom)) {
        const top = Math.max(0, port.top), bottom = Math.min(innerHeight, port.bottom);
        const speed = y < top + 48 ? -Math.min(1, (top + 48 - y) / 48)
          : y > bottom - 48 ? Math.min(1, (y - bottom + 48) / 48) : 0;
        if (speed) {
          const before = scrollport.scrollTop;
          scrollport.scrollTop += speed * Math.min(32, previousTime ? time - previousTime : 16) * .65;
          if (scrollport.scrollTop !== before) { update(); schedule(); }
        }
      }
      previousTime = time;
    };
    function schedule() { if (!frame) frame = requestAnimationFrame(tick); }
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      // A missed release outside the window must never turn into a drop later.
      if (e.buttons === 0) { cancelDrag(); return; }
      x = e.clientX; y = e.clientY;
      if (!active && Math.hypot(x - startX, y - startY) >= 5) {
        active = true;
        latest.current.onStart();
        setPreview({ id, target: null });
      }
      if (active) { e.preventDefault(); update(); schedule(); }
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX; y = e.clientY;
      update();
      finish(true);
    };
    cleanup.current = cancelDrag;
    positionOverlay.current = update;
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancelled);
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('keydown', key, true);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', invalidate);
    document.addEventListener('visibilitychange', hidden);
    handle.addEventListener('lostpointercapture', cancelled);
    try { handle.setPointerCapture?.(pointerId); } catch { cancelDrag(); }
  };

  const overlay = preview && createPortal(<div className="pointer-events-none fixed inset-0 z-50" aria-hidden="true">
    <div ref={line} style={{ display: 'none' }} data-testid="account-order-insertion" className="absolute left-0 top-0 h-1 rounded-full bg-accent ring-1 ring-bg-primary" />
    <div ref={ghost} data-testid="account-order-preview" className="absolute left-0 top-0 w-[280px] max-w-[calc(100vw-16px)] rounded-lg border-2 border-accent bg-bg-primary px-3 py-2 text-sm text-text-primary shadow-xl">
      <div className="truncate font-semibold">{names.get(preview.id) ?? preview.id}</div>
      <div className="text-xs text-text-secondary">{preview.target === null ? '移回列表可放置 · Esc 取消'
        : `放至第 ${preview.target + 1} 位，共 ${ids.length} 位 · 松手即保存`}</div>
    </div>
  </div>, document.body);
  return { begin, cancel, overlay, draggingId: preview?.id ?? null };
}
