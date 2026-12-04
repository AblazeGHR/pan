import { lazy, Suspense, useCallback, useEffect, useRef } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { invokePluginPanel } from '@/services/api';
import { usePluginPanelStore } from '@/stores/pluginPanelStore';
import type { AccountSnapshot } from '@/types/pluginPanels';
import { capturePanelScope, readCachedSnapshot, startListRequest, type ListTicket } from './pluginPanelRuntime';
import { useAutomationAuth } from '@/stores/automationStore';

const PluginPanelView = lazy(() => import('./PluginPanelView'));

export default function PluginPanelRoute() {
  const { pluginId, panelId } = useParams();
  const context = useAutomationAuth(state => state.cacheContext);
  return <PanelEntry key={context + '/' + pluginId + '/' + panelId} />;
}

function PanelEntry() {
  const { pluginId, panelId } = useParams();
  const [search] = useSearchParams();
  const rotation = search.get('page') === 'auto-rotation';
  const panel = usePluginPanelStore((state) => state.panels.find(
    (item) => item.pluginId === pluginId && item.id === panelId,
  ));
  const started = useRef(false);
  const initial = useRef<ListTicket | null>(null);

  useEffect(() => {
    if (rotation) {
      initial.current = null;
      return;
    }
    if (started.current || panel?.pluginId !== 'cc-switch-bridge'
      || panel.id !== 'accounts' || panel.renderer !== 'account-switcher/v1' || !panel.actions.list) return;
    const scope = capturePanelScope(panel.pluginId, panel.id);
    if (readCachedSnapshot(scope, 'codex')) return;
    // This route is mounted inside LoginBoundary. Start the same list read
    // while the panel chunk downloads. The view applies it with its normal
    // generation checks, even if the response finishes before the chunk.
    started.current = true;
    initial.current = startListRequest(scope, 'codex', () =>
      invokePluginPanel<AccountSnapshot>(scope.pluginId, scope.panelId, 'list', { app: 'codex' }));
    // The view will surface a rejected result once it mounts.
    void initial.current.promise.catch(() => {});
  }, [panel, rotation]);

  const takeInitialList = useCallback(() => {
    started.current = true;
    const ticket = initial.current;
    initial.current = null;
    return ticket;
  }, []);

  return <Suspense fallback={<div className="p-4 text-sm text-text-tertiary">Loading...</div>}>
    <PluginPanelView takeInitialList={takeInitialList} />
  </Suspense>;
}
