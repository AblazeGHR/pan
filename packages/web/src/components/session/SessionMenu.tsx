import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSessionStore } from '@/stores/sessionStore';
import { useUIStore } from '@/stores/uiStore';
import {
  Pencil,
  RotateCcw,
  GitBranch,
  Settings,
  Mail,
  ListChecks,
  Info,
  Trash2,
  Eye,
  Circle,
  CheckCheck,
} from 'lucide-react';
import type { Session, SessionRuntimeSettings } from '@/types';
import { fetchSession, ReimportError, sessionUnreadAction } from '@/services/api';
import { useReimportConfirmationStore } from '@/stores/reimportConfirmationStore';

interface SessionMenuProps {
  session: Session;
  position: { x: number; y: number };
  onClose: () => void;
  /** Open the "manage sessions" modal for this session (as manager). */
  onManage?: (id: string) => void;
  /** Open the "QQ postbox" subscription modal for this session. */
  onPostbox?: (id: string) => void;
  /** Open the session details modal for this session. */
  onDetails?: (id: string) => void;
  onHandoff?: (id: string) => void;
  onRename?: (id: string) => void;
  onDelete?: (id: string) => void;
}

export function SessionMenu({ session, position, onClose, onManage, onPostbox, onDetails, onRename, onHandoff, onDelete }: SessionMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  // 挂载前先用点击锚点，量取菜单尺寸后按视口空间翻转/收敛到最终落点。
  const [placement, setPlacement] = useState<{ x: number; y: number }>(() => position);
  const { reimport, branch, toggleMultiSelect } =
    useSessionStore();
  const { showToast } = useUIStore();
  const [runtime, setRuntime] = useState<{ id: string; settings?: SessionRuntimeSettings }>();
  useEffect(() => {
    if (session.adapter !== 'agy' || !session.cliSessionId) return;
    let active = true;
    void fetchSession(session.id).then(
      (detail) => { if (active) setRuntime({ id: session.id, settings: detail.runtimeSettings }); },
      () => { if (active) setRuntime({ id: session.id }); },
    );
    return () => { active = false; };
  }, [session.adapter, session.id, session.cliSessionId]);
  const settings = runtime?.id === session.id ? runtime.settings : undefined;
  const canFork = !!settings?.canFork && !settings.pending && !settings.turnBusy;

  // 保证菜单始终落在视口内：下方放得下就向下展开（锚点即按钮顶边），放不下就
  // 向上翻转（bottom 对齐按钮顶边）；水平方向越界则右对齐/左对齐收敛，两侧都
  // 留 MENU_MARGIN 边距。视口高度取 min(innerHeight, visualViewport.height)，
  // 与 App.tsx 的 viewportH 口径一致（避免分数缩放/键盘遮挡时误判可用空间）。
  // 用 useLayoutEffect 在绘制前同步量取并落位，用户看不到初始未收敛的一帧。
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const vw = window.innerWidth;
    const vh = Math.min(window.innerHeight, window.visualViewport?.height ?? window.innerHeight);
    const MENU_MARGIN = 8;
    const menuW = el.offsetWidth;
    const menuH = el.offsetHeight;

    // 水平：优先锚定按钮右侧，越界则右对齐（左边界同样收敛）。
    let x = position.x;
    x = Math.max(MENU_MARGIN, Math.min(x, vw - menuW - MENU_MARGIN));

    // 垂直：下方空间不足 → 向上翻转；最终再统一夹到视口内。
    let y = position.y;
    if (vh - MENU_MARGIN - position.y < menuH) {
      y = position.y - menuH;
    }
    y = Math.max(MENU_MARGIN, Math.min(y, vh - menuH - MENU_MARGIN));

    setPlacement({ x, y });
  }, [position]);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    // Delay to avoid immediate close from the click that opened it
    const timer = setTimeout(() => document.addEventListener('click', handler, true), 0);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('click', handler, true);
    };
  }, [onClose]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  const handleRename = () => {
    onClose();
    onRename?.(session.id);
  };

  const handleReimport = async () => {
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    onClose();
    try {
      await reimport(session.id, activeWorkspaceId);
      showToast('Session reimported');
    } catch (e) {
      if (e instanceof ReimportError && e.conflict) {
        useReimportConfirmationStore.getState().open({ sessionId: session.id,
          sessionName: session.name || session.id, workspaceId: activeWorkspaceId, conflict: e.conflict });
      } else {
        showToast(e instanceof Error ? e.message : 'Reimport failed', 'error');
      }
    }
  };

  const handleBranch = () => {
    if (session.adapter === 'agy' && !canFork) return;
    onClose();
    const defaultName = session.name ? `${session.name}-branch` : '';
    const newName = (prompt('Branch session name:', defaultName) || '').trim();
    if (!newName) return;
    const result = session.adapter === 'agy'
      ? branch(session.id, newName, settings)
      : branch(session.id, newName);
    result.catch((e) =>
      showToast(e.message || 'Branch failed', 'error'),
    );
  };

  const handleDelete = () => {
    onClose();
    if (onDelete) {
      onDelete(session.id);
      return;
    }
    if (!confirm(`Delete session ${session.id.slice(0, 12)}...?`)) return;
  };

  const handleMultiSelect = () => {
    onClose();
    toggleMultiSelect(session.id);
  };

  const handleManage = () => {
    onClose();
    onManage?.(session.id);
  };

  const handlePostbox = () => {
    onClose();
    onPostbox?.(session.id);
  };

  const handleDetails = () => {
    onClose();
    onDetails?.(session.id);
  };

  // Dynamic unread action, driven by the backend policy projection:
  // excluded → Enable unread tracking; recording + count 0 → Mark as unread;
  // recording + count > 0 → Clear unread. The request carries the state the
  // caller saw; a stale expectation fails with state_changed and we re-read.
  const unreadTracking = session.unreadTracking !== false;
  const unreadCount = Number.isFinite(session.unreadDoneCount)
    ? Math.max(0, Math.floor(session.unreadDoneCount ?? 0))
    : 0;
  const unreadAction = !unreadTracking
    ? { key: 'enable-tracking' as const, label: 'Enable unread tracking', Icon: Eye }
    : unreadCount > 0
      ? { key: 'clear-unread' as const, label: 'Clear unread', Icon: CheckCheck }
      : { key: 'mark-unread' as const, label: 'Mark as unread', Icon: Circle };
  const UnreadActionIcon = unreadAction.Icon;

  const handleUnreadAction = async () => {
    onClose();
    try {
      if (unreadAction.key === 'enable-tracking') {
        await sessionUnreadAction(session.id, unreadAction.key, { expectedExcluded: true });
      } else {
        await sessionUnreadAction(session.id, unreadAction.key, {
          expectedGeneration: session.unreadDoneGeneration ?? 0,
        });
      }
      try {
        await useSessionStore.getState().loadSessions({ throwOnError: true });
      } catch {
        showToast('Saved, but the Session list could not refresh', 'error');
      }
      showToast(
        unreadAction.key === 'enable-tracking'
          ? 'Unread tracking enabled'
          : unreadAction.key === 'mark-unread'
            ? 'Marked as unread'
            : 'Unread cleared',
      );
    } catch (e) {
      // A stale expectation means another client changed this Session while
      // the menu was open; re-read the authoritative state instead of guessing.
      try {
        await useSessionStore.getState().loadSessions({ throwOnError: true });
      } catch {
        // The toast below still reports the real failure.
      }
      showToast(e instanceof Error ? e.message : 'Unread action failed', 'error');
    }
  };

  // 通过 portal 挂到 <body>：Sidebar 的移动端容器带 transform（translateX），
  // 会成为 `position: fixed` 后代的包含块（与 Modal.tsx 相同的原因）。固定定位
  // 的坐标来自 getBoundingClientRect()（视口坐标），保证菜单相对视口落位准确。
  return createPortal(
    <div
      ref={menuRef}
      className="fixed z-50 bg-bg-tertiary border border-border-default rounded-md shadow-xl py-1 min-w-[140px] max-h-[60vh] overflow-y-auto"
      style={{ left: placement.x, top: placement.y }}
    >
      <button
        onClick={handleRename}
        className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 transition-colors flex items-center gap-2"
      >
        <Pencil size={12} className="text-text-tertiary shrink-0" />
        Rename
      </button>
      {onHandoff && <button
        onClick={() => { onClose(); onHandoff(session.id); }}
        className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 flex items-center gap-2"
      ><GitBranch size={12} />Session Handoff</button>}
      {session.cliSessionId && <>
          {session.adapter !== 'agy' && (
          <button
            onClick={handleReimport}
            className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 transition-colors flex items-center gap-2"
          >
            <RotateCcw size={12} className="text-text-tertiary shrink-0" />
            Reimport
          </button>
          )}
          <button
            onClick={handleBranch}
            disabled={session.adapter === 'agy' && !canFork}
            title={session.adapter === 'agy' && !canFork ? 'Branch requires an idle AGY connection that supports it.' : undefined}
            className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 transition-colors flex items-center gap-2 disabled:opacity-50"
          >
            <GitBranch size={12} className="text-text-tertiary shrink-0" />
            Branch
          </button>
      </>}
      <button
        onClick={handleManage}
        className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 transition-colors flex items-center gap-2"
      >
        <Settings size={12} className="text-text-tertiary shrink-0" />
        Manage
      </button>
      <button
        onClick={handlePostbox}
        className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 transition-colors flex items-center gap-2"
      >
        <Mail size={12} className="text-text-tertiary shrink-0" />
        msgBridge
      </button>
      <button
        onClick={handleDetails}
        className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 transition-colors flex items-center gap-2"
      >
        <Info size={12} className="text-text-tertiary shrink-0" />
        Details
      </button>
      <button
        onClick={() => { void handleUnreadAction(); }}
        data-testid="session-unread-action"
        className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 transition-colors flex items-center gap-2"
      >
        <UnreadActionIcon size={12} className="text-text-tertiary shrink-0" />
        {unreadAction.label}
      </button>
      <button
        onClick={handleMultiSelect}
        className="w-full text-left px-3 py-1.5 text-xs text-text-primary hover:bg-accent/20 transition-colors flex items-center gap-2"
      >
        <ListChecks size={12} className="text-text-tertiary shrink-0" />
        Select
      </button>
      <div className="border-t border-border-muted my-1" />
      <button
        onClick={handleDelete}
        className="w-full text-left px-3 py-1.5 text-xs text-danger hover:bg-danger/10 transition-colors flex items-center gap-2"
      >
        <Trash2 size={12} className="shrink-0" />
        Delete
      </button>
    </div>,
    document.body,
  );
}
