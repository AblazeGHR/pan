import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { getAvailableCliAdapters, useAdapterStore } from '@/stores/adapterStore';
import { useSessionStore } from '@/stores/sessionStore';
import { useUIStore } from '@/stores/uiStore';
import { getCreationWorkspaceIds } from '@/utils/creationWorkspace';
import { formatModelLabel } from '@/utils/modelLabel';
import type {
  CbcProject,
  CbcSessionItem,
  KimiWorkspace,
  KimiSessionItem,
  OpencodeSessionItem,
  CodexSessionItem,
} from '@/types';
import {
  fetchCbcProjects,
  fetchCbcSessions,
  importCbcSession,
  fetchKimiWorkspaces,
  fetchKimiSessions,
  importKimiSession,
  fetchOpencodeSessions,
  importOpencodeSession,
  fetchCodexSessions,
  importCodexSession,
  fetchDshSessions,
  importDshSession,
  fetchAgySessions,
  importAgySession,
  type AgyNativeSession,
} from '@/services/api';

interface ImportModalProps {
  open: boolean;
  onClose: () => void;
  initialAdapter?: Adapter;
}

type Adapter = 'cbc' | 'kimi' | 'opencode' | 'codex' | 'dsh' | 'agy';

const IMPORT_ADAPTERS: Array<{ name: Adapter; label: string }> = [
  { name: 'cbc', label: 'cbc' },
  { name: 'kimi', label: 'kimi' },
  { name: 'opencode', label: 'opencode' },
  { name: 'codex', label: 'codex' },
  { name: 'dsh', label: 'dsh' },
  { name: 'agy', label: 'agy' },
];

// Match native CLI IDs without altering the original item used for import.
function matchesSession(query: string, ...values: Array<string | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  return values.some((value) => (value ?? '').toLowerCase().includes(needle));
}

function SessionSearch({ value, onChange, scope }: {
  value: string;
  onChange: (value: string) => void;
  scope: string;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs text-text-secondary">Search loaded sessions</span>
      <input
        type="search"
        aria-label="Search loaded sessions"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Filter by name, path or CLI session ID…"
        className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none placeholder:text-text-tertiary focus:border-accent"
      />
      <span className="text-xs text-text-tertiary">
        {scope} Matches full or partial native CLI session IDs (not Pan session IDs).
      </span>
    </label>
  );
}

function formatTime(ts: string): string {
  try {
    const d = new Date(ts);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return ts;
  }
}

export function ImportModal({ open, onClose, initialAdapter = 'cbc' }: ImportModalProps) {
  const loadSessions = useSessionStore((s) => s.loadSessions);
  const selectSession = useSessionStore((s) => s.selectSession);
  const showToast = useUIStore((s) => s.showToast);
  const cliStatus = useAdapterStore((s) => s.cliStatus);
  const cliStatusLoading = useAdapterStore((s) => s.cliStatusLoading);
  const cliStatusError = useAdapterStore((s) => s.cliStatusError);
  const loadCliStatus = useAdapterStore((s) => s.loadCliStatus);

  const [adapter, setAdapter] = useState<Adapter | null>(null);

  // ── CBC state ──
  const [projects, setProjects] = useState<CbcProject[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [selectedDrive, setSelectedDrive] = useState<string | null>(null);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [cbcSessions, setCbcSessions] = useState<CbcSessionItem[]>([]);
  const [cbcLoading, setCbcLoading] = useState(false);

  // ── Kimi state ──
  const [workspaces, setWorkspaces] = useState<KimiWorkspace[]>([]);
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | null>(null);
  const [kimiSessions, setKimiSessions] = useState<KimiSessionItem[]>([]);
  const [kimiLoading, setKimiLoading] = useState(false);

  // ── OpenCode state ──
  const [opencodeCwd, setOpencodeCwd] = useState('');
  const [opencodeSessions, setOpencodeSessions] = useState<OpencodeSessionItem[]>([]);
  const [opencodeLoading, setOpencodeLoading] = useState(false);

  // ── Codex state ──
  const [codexCwd, setCodexCwd] = useState('');
  const [codexSessions, setCodexSessions] = useState<CodexSessionItem[]>([]);
  const [codexLoading, setCodexLoading] = useState(false);
  const codexRequest = useRef(0);

  // ── dsh state (native DSH session list; same shape as codex) ──
  const [dshCwd, setDshCwd] = useState('');
  const [dshSessions, setDshSessions] = useState<CodexSessionItem[]>([]);
  const [dshLoading, setDshLoading] = useState(false);
  const dshRequest = useRef(0);

  // ── Import state ──
  const [importingId, setImportingId] = useState<string | null>(null);

  // ── Reset on open/close ──
  useEffect(() => {
    if (!open) return;
    loadCliStatus();
    setAdapter(null);
    setProjects([]);
    setProjectsLoading(false);
    setSelectedDrive(null);
    setSelectedProject(null);
    setCbcSessions([]);
    setCbcLoading(false);
    setWorkspaces([]);
    setWorkspacesLoading(false);
    setSelectedWorkspace(null);
    setKimiSessions([]);
    setKimiLoading(false);
    setOpencodeCwd('');
    setOpencodeSessions([]);
    setOpencodeLoading(false);
    setCodexCwd('');
    setCodexSessions([]);
    setCodexLoading(false);
    setDshCwd('');
    setDshSessions([]);
    setDshLoading(false);
    setImportingId(null);
  }, [open, loadCliStatus]);

  const availableCliAdapters = useMemo(
    () => getAvailableCliAdapters(cliStatus),
    [cliStatus],
  );
  const availableAdapterNames = useMemo(
    () => new Set(availableCliAdapters.map((item) => item.name)),
    [availableCliAdapters],
  );
  const availableImportAdapters = useMemo(
    () => IMPORT_ADAPTERS.filter((item) => availableAdapterNames.has(item.name)),
    [availableAdapterNames],
  );
  const initialAdapterUnavailable =
    !cliStatusLoading &&
    !!cliStatus &&
    !availableAdapterNames.has(initialAdapter);

  // Keep an explicitly requested tab when it is available; otherwise choose
  // the first supported available adapter. A null selection is intentional
  // for loading, error, and empty states so no import request can be issued.
  useEffect(() => {
    if (!open || cliStatusLoading || !cliStatus) return;
    setAdapter((current) => {
      if (current && availableAdapterNames.has(current)) return current;
      if (availableAdapterNames.has(initialAdapter)) return initialAdapter;
      return availableImportAdapters[0]?.name ?? null;
    });
  }, [
    open,
    cliStatusLoading,
    cliStatus,
    initialAdapter,
    availableAdapterNames,
    availableImportAdapters,
  ]);

  const handleAdapterChange = (next: Adapter) => {
    setAdapter(next);
    if (next === 'cbc') {
      setSelectedDrive(null);
      setSelectedProject(null);
      setCbcSessions([]);
    } else if (next === 'kimi') {
      setSelectedWorkspace(null);
      setKimiSessions([]);
    } else if (next === 'opencode') {
      setOpencodeSessions([]);
      setOpencodeLoading(false);
    } else if (next === 'codex') {
      setCodexSessions([]);
      setCodexLoading(false);
    } else if (next === 'dsh') {
      setDshSessions([]);
      setDshLoading(false);
    }
  };

  // ── Load CBC projects ──
  useEffect(() => {
    if (!open || adapter !== 'cbc') return;
    setProjectsLoading(true);
    fetchCbcProjects()
      .then((list) => setProjects(list))
      .catch((e) => {
        showToast(
          e instanceof Error ? e.message : 'Failed to load projects',
          'error',
        );
      })
      .finally(() => setProjectsLoading(false));
  }, [open, adapter, showToast]);

  // ── Load CBC sessions when project changes ──
  useEffect(() => {
    if (!open || adapter !== 'cbc' || !selectedProject) return;
    setCbcLoading(true);
    setCbcSessions([]);
    fetchCbcSessions(selectedProject)
      .then((list) => setCbcSessions(list))
      .catch((e) => {
        showToast(
          e instanceof Error ? e.message : 'Failed to load sessions',
          'error',
        );
      })
      .finally(() => setCbcLoading(false));
  }, [open, adapter, selectedProject, showToast]);

  // ── Load Kimi workspaces ──
  useEffect(() => {
    if (!open || adapter !== 'kimi') return;
    setWorkspacesLoading(true);
    fetchKimiWorkspaces()
      .then((list) => setWorkspaces(list))
      .catch((e) => {
        showToast(
          e instanceof Error ? e.message : 'Failed to load workspaces',
          'error',
        );
      })
      .finally(() => setWorkspacesLoading(false));
  }, [open, adapter, showToast]);

  // ── Load Kimi sessions when workspace changes ──
  useEffect(() => {
    if (!open || adapter !== 'kimi' || !selectedWorkspace) return;
    setKimiLoading(true);
    setKimiSessions([]);
    fetchKimiSessions(selectedWorkspace)
      .then((list) => setKimiSessions(list))
      .catch((e) => {
        showToast(
          e instanceof Error ? e.message : 'Failed to load sessions',
          'error',
        );
      })
      .finally(() => setKimiLoading(false));
  }, [open, adapter, selectedWorkspace, showToast]);

  // ── Load OpenCode sessions (filtered by optional cwd) ──
  const loadOpencode = useCallback(
    (cwd: string) => {
      setOpencodeLoading(true);
      fetchOpencodeSessions(cwd)
        .then((list) => setOpencodeSessions(list))
        .catch((e) => {
          showToast(
            e instanceof Error ? e.message : 'Failed to load opencode sessions',
            'error',
          );
        })
        .finally(() => setOpencodeLoading(false));
    },
    [showToast],
  );

  // Auto-load once when the opencode section opens (cwd=''). The "Load"
  // button re-triggers with the typed cwd; we intentionally don't depend on
  // opencodeCwd here so typing doesn't refetch on every keystroke.
  useEffect(() => {
    if (open && adapter === 'opencode') loadOpencode(opencodeCwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, adapter]);

  // ── Load Codex sessions (filtered by optional cwd) ──
  const loadCodex = useCallback(
    (cwd: string) => {
      const requestId = ++codexRequest.current;
      setCodexLoading(true);
      setCodexSessions([]);
      fetchCodexSessions(cwd)
        .then((list) => {
          if (requestId === codexRequest.current) setCodexSessions(list);
        })
        .catch((e) => {
          if (requestId !== codexRequest.current) return;
          showToast(
            e instanceof Error ? e.message : 'Failed to load Codex sessions',
            'error',
          );
        })
        .finally(() => {
          if (requestId === codexRequest.current) setCodexLoading(false);
        });
    },
    [showToast],
  );

  useEffect(() => {
    if (!open || adapter !== 'codex') return;
    setCodexSessions([]);
    setCodexLoading(true);
    const timer = setTimeout(() => loadCodex(codexCwd), 200);
    return () => {
      clearTimeout(timer);
      ++codexRequest.current;
    };
  }, [open, adapter, codexCwd, loadCodex]);

  // ── Load dsh sessions (filtered by optional cwd) ──
  const loadDsh = useCallback(
    (cwd: string) => {
      const requestId = ++dshRequest.current;
      setDshLoading(true);
      setDshSessions([]);
      fetchDshSessions(cwd)
        .then((list) => {
          if (requestId === dshRequest.current) setDshSessions(list);
        })
        .catch((e) => {
          if (requestId !== dshRequest.current) return;
          showToast(
            e instanceof Error ? e.message : 'Failed to load DSH sessions',
            'error',
          );
        })
        .finally(() => {
          if (requestId === dshRequest.current) setDshLoading(false);
        });
    },
    [showToast],
  );

  useEffect(() => {
    if (!open || adapter !== 'dsh') return;
    setDshSessions([]);
    setDshLoading(true);
    const timer = setTimeout(() => loadDsh(dshCwd), 200);
    return () => {
      clearTimeout(timer);
      ++dshRequest.current;
    };
  }, [open, adapter, dshCwd, loadDsh]);

  // ── Import CBC session ──
  const handleImportCbc = async (item: CbcSessionItem) => {
    if (importingId) return;
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    setImportingId(item.session_id);
    try {
      const workspaceIds = await getCreationWorkspaceIds(activeWorkspaceId);
      const result = await importCbcSession(item.session_id, item.project_dir, workspaceIds);
      onClose();
      await loadSessions();
      selectSession(result.id);
      showToast('Session imported');
    } catch (e) {
      showToast(
        e instanceof Error ? e.message : 'Import failed',
        'error',
      );
    } finally {
      setImportingId(null);
    }
  };

  // ── Import Kimi session ──
  const handleImportKimi = async (item: KimiSessionItem) => {
    if (importingId) return;
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    setImportingId(item.session_id);
    try {
      const workspaceIds = await getCreationWorkspaceIds(activeWorkspaceId);
      const result = await importKimiSession(item.session_id, item.workDir, workspaceIds);
      onClose();
      await loadSessions();
      selectSession(result.id);
      showToast('Session imported');
    } catch (e) {
      showToast(
        e instanceof Error ? e.message : 'Import failed',
        'error',
      );
    } finally {
      setImportingId(null);
    }
  };

  // ── Import OpenCode session ──
  const handleImportOpencode = async (item: OpencodeSessionItem) => {
    if (importingId) return;
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    setImportingId(item.session_id);
    try {
      const workspaceIds = await getCreationWorkspaceIds(activeWorkspaceId);
      const result = await importOpencodeSession(item.session_id, item.workDir, workspaceIds);
      onClose();
      await loadSessions();
      selectSession(result.id);
      showToast('Session imported');
    } catch (e) {
      showToast(
        e instanceof Error ? e.message : 'Import failed',
        'error',
      );
    } finally {
      setImportingId(null);
    }
  };

  // ── Import Codex session ──
  const handleImportCodex = async (item: CodexSessionItem) => {
    if (importingId) return;
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    setImportingId(item.session_id);
    try {
      const workspaceIds = await getCreationWorkspaceIds(activeWorkspaceId);
      const result = await importCodexSession(item.session_id, item.workDir, workspaceIds);
      onClose();
      await loadSessions();
      selectSession(result.id);
      showToast('Session imported');
    } catch (e) {
      showToast(
        e instanceof Error ? e.message : 'Import failed',
        'error',
      );
    } finally {
      setImportingId(null);
    }
  };

  // ── Import dsh session ──
  const handleImportDsh = async (item: CodexSessionItem) => {
    if (importingId) return;
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    setImportingId(item.session_id);
    try {
      const workspaceIds = await getCreationWorkspaceIds(activeWorkspaceId);
      const result = await importDshSession(item.session_id, item.workDir, workspaceIds);
      onClose();
      await loadSessions();
      selectSession(result.id);
      showToast('Session imported');
    } catch (e) {
      showToast(
        e instanceof Error ? e.message : 'Import failed',
        'error',
      );
    } finally {
      setImportingId(null);
    }
  };

  const handleImportAgy = async (item: AgyNativeSession) => {
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    setImportingId(item.session_id);
    try {
      const workspaceIds = await getCreationWorkspaceIds(activeWorkspaceId);
      const result = await importAgySession(item, workspaceIds);
      onClose();
      await loadSessions();
      selectSession(result.id);
      showToast(result.omittedHistoryBlocks
        ? 'Session imported. Original media and resources remain available in Antigravity.'
        : 'Session imported');
    } finally {
      setImportingId(null);
    }
  };

  // ── CBC helpers ──
  const drives = [...new Set(projects.map((p) => p.drive))].sort();
  const filteredProjects = projects
    .filter((p) => !selectedDrive || p.drive === selectedDrive)
    .sort((a, b) => a.short_label.localeCompare(b.short_label));

  const driveSessionCount = (drive: string): number =>
    projects
      .filter((p) => p.drive === drive)
      .reduce((sum, p) => sum + p.session_count, 0);

  // ── Render ──
  const noImportAdapterMessage = cliStatus?.hasAvailable
    ? '当前没有可导入的可用 adapter。请安装对应 CLI 后重试。'
    : '当前没有可用的 Agent CLI。请安装对应 CLI 后重试。';

  return (
    <Modal open={open} onClose={() => { if (!importingId) onClose(); }} title="Import Session" size="lg">
      <div className="flex flex-col gap-4">
        {/* Adapter tabs — only adapters marked available by /api/cli/status. */}
        {cliStatusLoading && (
          <div className="rounded border border-border-muted bg-bg-tertiary px-3 py-2 text-sm text-text-secondary">
            正在检测 Agent CLI 可用性…
          </div>
        )}
        {cliStatusError && (
          <div role="alert" className="rounded border border-danger/50 bg-danger/10 px-3 py-2 text-sm text-danger">
            无法检测 Agent CLI 可用性：{cliStatusError}。请检查 Pan 后端连接后重试。
          </div>
        )}
        {!cliStatusLoading && !cliStatusError && availableImportAdapters.length === 0 && (
          <div role="alert" className="rounded border border-warning/50 bg-warning/10 px-3 py-2 text-sm text-text-secondary">
            {noImportAdapterMessage}
          </div>
        )}
        {!cliStatusLoading && !cliStatusError && availableImportAdapters.length > 0 && (
          <div className="flex flex-wrap gap-1 rounded border border-border-muted bg-bg-tertiary p-0.5">
            {availableImportAdapters.map((item) => (
              <button
                key={item.name}
                type="button"
                disabled={!!importingId}
                onClick={() => handleAdapterChange(item.name)}
                className={`flex-1 rounded px-3 py-1 text-xs font-medium transition-colors ${
                  adapter === item.name
                    ? 'bg-accent text-white'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}

        {initialAdapterUnavailable && availableImportAdapters.length > 0 && (
          <p className="-mt-2 text-xs text-text-secondary">
            请求的 adapter <code>{initialAdapter}</code> 当前不可用，已切换到可用的 <code>{adapter}</code>。
          </p>
        )}

        {adapter && availableImportAdapters.some((item) => item.name === adapter) && (
          <hr className="border-border-muted" />
        )}

        {/* cbc import */}
        {adapter === 'cbc' && (
          <CbcSection
            projectsLoading={projectsLoading}
            drives={drives}
            selectedDrive={selectedDrive}
            onDriveChange={(d) => {
              setSelectedDrive(d);
              setSelectedProject(null);
              setCbcSessions([]);
            }}
            driveSessionCount={driveSessionCount}
            filteredProjects={filteredProjects}
            selectedProject={selectedProject}
            onProjectChange={(p) => setSelectedProject(p)}
            cbcSessions={cbcSessions}
            cbcLoading={cbcLoading}
            importingId={importingId}
            onImport={handleImportCbc}
          />
        )}

        {/* kimi import */}
        {adapter === 'kimi' && (
          <KimiSection
            workspacesLoading={workspacesLoading}
            workspaces={workspaces}
            selectedWorkspace={selectedWorkspace}
            onWorkspaceChange={(w) => {
              setSelectedWorkspace(w);
              setKimiSessions([]);
            }}
            kimiSessions={kimiSessions}
            kimiLoading={kimiLoading}
            importingId={importingId}
            onImport={handleImportKimi}
          />
        )}

        {/* opencode import */}
        {adapter === 'opencode' && (
          <OpencodeSection
            cwd={opencodeCwd}
            onCwdChange={setOpencodeCwd}
            sessions={opencodeSessions}
            loading={opencodeLoading}
            importingId={importingId}
            onLoad={() => loadOpencode(opencodeCwd)}
            onImport={handleImportOpencode}
          />
        )}

        {/* codex import */}
        {adapter === 'codex' && (
          <CodexSection
            cwd={codexCwd}
            onCwdChange={setCodexCwd}
            sessions={codexSessions}
            loading={codexLoading}
            importingId={importingId}
            onLoad={() => loadCodex(codexCwd)}
            onImport={handleImportCodex}
          />
        )}

        {/* dsh import — same list shape as codex, so the section is reused. */}
        {adapter === 'dsh' && (
          <CodexSection
            cwd={dshCwd}
            onCwdChange={setDshCwd}
            sessions={dshSessions}
            loading={dshLoading}
            importingId={importingId}
            onLoad={() => loadDsh(dshCwd)}
            onImport={handleImportDsh}
            nativeLabel="DSH"
          />
        )}

        {open && adapter === 'agy' && (
          <AgySection importing={!!importingId} onImport={handleImportAgy} />
        )}

        {/* Footer */}
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="ghost" onClick={onClose} disabled={!!importingId}>
            Cancel
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function AgySection({ importing, onImport }: {
  importing: boolean;
  onImport: (item: AgyNativeSession) => Promise<void>;
}) {
  const [directory, setDirectory] = useState('');
  const [listing, setListing] = useState({ cwd: '' });
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof fetchAgySessions>> | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<AgyNativeSession | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchAgySessions(listing.cwd, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setCatalog(data); })
      .catch((reason: Error) => { if (!controller.signal.aborted) setError(reason.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [listing]);

  function refresh() {
    setSelected(null);
    setCatalog(null);
    setError('');
    setLoading(true);
    setListing({ cwd: directory.trim() });
  }

  const visible = catalog?.sessions.filter((row) => matchesSession(query, row.title, row.session_id, row.workDir)) ?? [];
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-text-secondary">
        Browse conversations available to the Antigravity CLI. Antigravity App and IDE conversations are unavailable here.
      </p>
      <label className="flex flex-col gap-1 text-xs text-text-secondary">
        Working Directory (filter, optional)
        <div className="flex gap-2">
          <input value={directory} disabled={importing} onChange={(event) => {
            setDirectory(event.target.value);
            setSelected(null);
          }} className="min-w-0 flex-1 rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary" />
          <Button variant="secondary" size="sm" onClick={refresh} disabled={loading || importing}>Load</Button>
        </div>
      </label>
      {loading && <p role="status" className="text-sm text-text-secondary">Loading AGY conversations…</p>}
      {error && <p role="alert" className="break-words text-sm text-danger">{error}</p>}
      {catalog && !catalog.loadSupported && <p role="status" className="text-sm text-text-secondary">
        This AGY CLI can list conversations but does not support replaying history for import.
      </p>}
      {catalog?.sessions.length === 0 && <p role="status" className="text-sm text-text-secondary">No AGY CLI conversations available in accessible working directories.</p>}
      {!!catalog?.sessions.length && <>
        <SessionSearch value={query} onChange={(value) => { setQuery(value); setSelected(null); }} scope="Searches listed AGY conversations." />
        {visible.length === 0 && <p className="text-sm text-text-secondary">No matching AGY conversations.</p>}
        <div className="max-h-64 space-y-1 overflow-y-auto rounded border border-border-muted p-1">
          {visible.map((item) => <button key={item.session_id} type="button" aria-pressed={item === selected}
            disabled={importing || directory.trim() !== listing.cwd || !catalog.loadSupported || !!item.importBlockedReason}
            onClick={() => { setSelected(item); setError(''); }}
            className={`block w-full rounded px-2.5 py-2 text-left disabled:opacity-60 ${item === selected ? 'bg-accent/15' : 'hover:bg-bg-tertiary'}`}>
            <span className="block break-words text-sm text-text-primary">{item.title || 'Untitled conversation'}</span>
            <span className="block break-all text-xs text-text-secondary">{item.session_id} · {item.workDir}{item.updatedAt ? ` · ${formatTime(item.updatedAt)}` : ''}</span>
            {item.importBlockedReason && <span className="block text-xs text-text-secondary">{item.importBlockedReason}</span>}
          </button>)}
        </div>
        <p className="text-xs text-text-secondary">Import uses the original working directory. Antigravity may migrate older ACP conversations when their history is loaded.</p>
        <Button onClick={() => {
          if (selected && !importing) {
            setError('');
            onImport(selected).catch((reason: Error) => setError(reason.message));
          }
        }} disabled={!selected || importing}>{importing ? 'Importing…' : 'Import selected conversation'}</Button>
      </>}
    </div>
  );
}

// ──────────────────────────────────────────
// CBC Section
// ──────────────────────────────────────────

interface CbcSectionProps {
  projectsLoading: boolean;
  drives: string[];
  selectedDrive: string | null;
  onDriveChange: (drive: string | null) => void;
  driveSessionCount: (drive: string) => number;
  filteredProjects: CbcProject[];
  selectedProject: string | null;
  onProjectChange: (dir: string) => void;
  cbcSessions: CbcSessionItem[];
  cbcLoading: boolean;
  importingId: string | null;
  onImport: (item: CbcSessionItem) => void;
}

function CbcSection({
  projectsLoading,
  drives,
  selectedDrive,
  onDriveChange,
  driveSessionCount,
  filteredProjects,
  selectedProject,
  onProjectChange,
  cbcSessions,
  cbcLoading,
  importingId,
  onImport,
}: CbcSectionProps) {
  // Search within the selected project; preserve native identity and source path.
  const [pathFilter, setPathFilter] = useState('');
  const pathFilterTrim = pathFilter.trim();
  const visibleSessions = pathFilterTrim
    ? cbcSessions.filter((s) =>
        matchesSession(pathFilterTrim, s.session_id, s.title, s.project_dir),
      )
    : cbcSessions;

  return (
    <>
      {/* Loading */}
      {projectsLoading && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          Loading projects...
        </div>
      )}

      {/* Empty projects */}
      {!projectsLoading && drives.length === 0 && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          No projects found
        </div>
      )}

      {/* Drive select */}
      {!projectsLoading && drives.length > 0 && (
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-secondary">Drive</span>
          <select
            value={selectedDrive ?? ''}
            onChange={(e) =>
              onDriveChange(e.target.value || null)
            }
            className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent"
          >
            <option value="">All drives</option>
            {drives.map((d) => (
              <option key={d} value={d}>
                {d} ({driveSessionCount(d)})
              </option>
            ))}
          </select>
        </label>
      )}

      {/* Project select */}
      {!projectsLoading && drives.length > 0 && (
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-secondary">
            Project
          </span>
          <select
            value={selectedProject ?? ''}
            onChange={(e) => onProjectChange(e.target.value)}
            className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent"
          >
            <option value="">Select a project</option>
            {filteredProjects.map((p) => (
              <option key={p.project_dir} value={p.project_dir}>
                {p.short_label}{' '}
                {p.session_count > 0 && `(${p.session_count})`}
                {p.resumable_count !== undefined &&
                  p.resumable_count > 0 &&
                  ` — ${p.resumable_count} resumable`}
              </option>
            ))}
          </select>
        </label>
      )}

      {/* No project selected hint */}
      {!projectsLoading &&
        drives.length > 0 &&
        !selectedProject && (
          <div className="py-2 text-center text-sm text-text-tertiary">
            Select a project
          </div>
        )}

      {/* Loading sessions */}
      {selectedProject && cbcLoading && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          Loading...
        </div>
      )}

      {/* Empty sessions */}
      {selectedProject &&
        !cbcLoading &&
        cbcSessions.length === 0 && (
          <div className="py-2 text-center text-sm text-text-tertiary">
            No sessions in this project
          </div>
        )}

      {/* Search the loaded list */}
      {selectedProject && !cbcLoading && cbcSessions.length > 0 && (
        <SessionSearch value={pathFilter} onChange={setPathFilter} scope="Searches only loaded sessions in the selected project; configured import filters and list limits still apply." />
      )}

      {/* No sessions match the search */}
      {selectedProject &&
        !cbcLoading &&
        cbcSessions.length > 0 &&
        visibleSessions.length === 0 && (
          <div className="py-2 text-center text-sm text-text-tertiary">
            No sessions match “{pathFilterTrim}”
          </div>
        )}

      {/* Session list */}
      {selectedProject &&
        !cbcLoading &&
        visibleSessions.length > 0 && (
          <div className="max-h-64 overflow-y-auto space-y-1 rounded border border-border-muted bg-bg-primary p-1">
            {visibleSessions.map((item) => (
              <CbcSessionItemRow
                key={item.session_id}
                item={item}
                isImporting={importingId === item.session_id}
                onClick={() => onImport(item)}
              />
            ))}
          </div>
        )}
    </>
  );
}

// ──────────────────────────────────────────
// CBC Session Item
// ──────────────────────────────────────────

function CbcSessionItemRow({
  item,
  isImporting,
  onClick,
}: {
  item: CbcSessionItem;
  isImporting: boolean;
  onClick: () => void;
}) {
  const ts = item.last_timestamp || item.first_timestamp || '';
  const isFork = !!item.forked_from;
  // 仅显示用：cbc 模型名附加额度倍率后缀，导入 payload 仍用原始 ID。
  const multipliers = useAdapterStore((s) => s.adapterConfigs.cbc?.modelCreditMultipliers);

  return (
    <div
      onClick={onClick}
      className={`rounded px-2.5 py-2 cursor-pointer transition-colors hover:bg-bg-tertiary ${
        isImporting ? 'opacity-50 pointer-events-none' : ''
      }`}
      title={
        isFork
          ? `Forked from: ${item.forked_from}`
          : undefined
      }
    >
      <div className="flex items-center gap-1.5">
        <span className="text-sm text-text-primary truncate">
          {item.title}
        </span>
        {isFork && (
          <span className="shrink-0 rounded bg-warning/20 px-1 text-[10px] font-medium text-warning">
            fork
          </span>
        )}
      </div>
      <div className="text-xs text-text-tertiary mt-0.5">
        {item.message_count} msgs &middot; {formatModelLabel(item.model, multipliers)} &middot;{' '}
        {ts ? formatTime(ts) : '—'}
      </div>
    </div>
  );
}

// ──────────────────────────────────────────
// Kimi Section
// ──────────────────────────────────────────

interface KimiSectionProps {
  workspacesLoading: boolean;
  workspaces: KimiWorkspace[];
  selectedWorkspace: string | null;
  onWorkspaceChange: (id: string) => void;
  kimiSessions: KimiSessionItem[];
  kimiLoading: boolean;
  importingId: string | null;
  onImport: (item: KimiSessionItem) => void;
}

function KimiSection({
  workspacesLoading,
  workspaces,
  selectedWorkspace,
  onWorkspaceChange,
  kimiSessions,
  kimiLoading,
  importingId,
  onImport,
}: KimiSectionProps) {
  // Search within the selected workspace; workDir filtering remains available.
  const [pathFilter, setPathFilter] = useState('');
  const pathFilterTrim = pathFilter.trim();
  const visibleSessions = pathFilterTrim
    ? kimiSessions.filter((s) =>
        matchesSession(pathFilterTrim, s.session_id, s.title, s.workDir),
      )
    : kimiSessions;

  return (
    <>
      {/* Loading */}
      {workspacesLoading && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          Loading workspaces...
        </div>
      )}

      {/* Empty workspaces */}
      {!workspacesLoading && workspaces.length === 0 && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          No workspaces found
        </div>
      )}

      {/* Workspace select */}
      {!workspacesLoading && workspaces.length > 0 && (
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-secondary">
            Workspace
          </span>
          <select
            value={selectedWorkspace ?? ''}
            onChange={(e) => onWorkspaceChange(e.target.value)}
            className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent"
          >
            <option value="">Select a workspace</option>
            {workspaces.map((w) => (
              <option key={w.workspace_id} value={w.root}>
                {w.name} ({w.session_count})
              </option>
            ))}
          </select>
        </label>
      )}

      {/* No workspace selected hint */}
      {!workspacesLoading &&
        workspaces.length > 0 &&
        !selectedWorkspace && (
          <div className="py-2 text-center text-sm text-text-tertiary">
            Select a workspace
          </div>
        )}

      {/* Loading sessions */}
      {selectedWorkspace && kimiLoading && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          Loading...
        </div>
      )}

      {/* Empty sessions */}
      {selectedWorkspace &&
        !kimiLoading &&
        kimiSessions.length === 0 && (
          <div className="py-2 text-center text-sm text-text-tertiary">
            No sessions in this workspace
          </div>
        )}

      {/* Search the loaded list */}
      {selectedWorkspace && !kimiLoading && kimiSessions.length > 0 && (
        <SessionSearch value={pathFilter} onChange={setPathFilter} scope="Searches only the selected workspace." />
      )}

      {/* No sessions match the search */}
      {selectedWorkspace &&
        !kimiLoading &&
        kimiSessions.length > 0 &&
        visibleSessions.length === 0 && (
          <div className="py-2 text-center text-sm text-text-tertiary">
            No sessions match “{pathFilterTrim}”
          </div>
        )}

      {/* Session list */}
      {selectedWorkspace &&
        !kimiLoading &&
        visibleSessions.length > 0 && (
          <div className="max-h-64 overflow-y-auto space-y-1 rounded border border-border-muted bg-bg-primary p-1">
            {visibleSessions.map((item) => (
              <KimiSessionItemRow
                key={item.session_id}
                item={item}
                isImporting={importingId === item.session_id}
                onClick={() => onImport(item)}
              />
            ))}
          </div>
        )}
    </>
  );
}

// ──────────────────────────────────────────
// Kimi Session Item
// ──────────────────────────────────────────

function KimiSessionItemRow({
  item,
  isImporting,
  onClick,
}: {
  item: KimiSessionItem;
  isImporting: boolean;
  onClick: () => void;
}) {
  // 仅显示用：模型名附加额度倍率后缀，导入 payload 仍用原始 ID。
  const multipliers = useAdapterStore((s) => s.adapterConfigs.kimi?.modelCreditMultipliers);
  return (
    <div
      onClick={onClick}
      className={`rounded px-2.5 py-2 cursor-pointer transition-colors hover:bg-bg-tertiary ${
        isImporting ? 'opacity-50 pointer-events-none' : ''
      }`}
    >
      <div className="text-sm text-text-primary truncate">{item.title}</div>
      <div className="text-xs text-text-tertiary mt-0.5">
        {item.message_count} msgs &middot; {formatModelLabel(item.model, multipliers)} &middot;{' '}
        {item.updatedAt ? formatTime(item.updatedAt) : '—'}
      </div>
    </div>
  );
}

// ──────────────────────────────────────────
// OpenCode Section
// ──────────────────────────────────────────

interface OpencodeSectionProps {
  cwd: string;
  onCwdChange: (cwd: string) => void;
  sessions: OpencodeSessionItem[];
  loading: boolean;
  importingId: string | null;
  onLoad: () => void;
  onImport: (item: OpencodeSessionItem) => void;
}

function OpencodeSection({
  cwd,
  onCwdChange,
  sessions,
  loading,
  importingId,
  onLoad,
  onImport,
}: OpencodeSectionProps) {
  const [query, setQuery] = useState('');
  const visibleSessions = sessions.filter((item) =>
    matchesSession(query, item.session_id, item.title, item.workDir),
  );
  return (
    <>
      {/* Working-directory filter (opencode has no workspace list) */}
      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-text-secondary">
          Working Directory{' '}
          <span className="font-normal text-text-tertiary">
            (filter, optional)
          </span>
        </span>
        <div className="flex gap-2">
          <input
            type="text"
            value={cwd}
            onChange={(e) => onCwdChange(e.target.value)}
            placeholder="/path/to/opencode/project"
            className="flex-1 rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none placeholder:text-text-tertiary focus:border-accent"
          />
          <Button variant="secondary" size="sm" onClick={onLoad}>
            Load
          </Button>
        </div>
      </label>

      {/* Loading */}
      {loading && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          Loading opencode sessions...
        </div>
      )}

      {/* Empty */}
      {!loading && sessions.length === 0 && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          No opencode sessions found
        </div>
      )}

      <SessionSearch value={query} onChange={setQuery}
        scope="Searches only loaded sessions within the working directory filter; clear the directory and load to broaden discovery." />
      {!loading && sessions.length > 0 && visibleSessions.length === 0 && (
        <div className="py-2 text-center text-sm text-text-tertiary">No sessions match “{query.trim()}”</div>
      )}
      {!loading && visibleSessions.length > 0 && (
        <div className="max-h-64 overflow-y-auto space-y-1 rounded border border-border-muted bg-bg-primary p-1">
          {visibleSessions.map((item) => (
            <OpencodeSessionItemRow
              key={item.session_id}
              item={item}
              isImporting={importingId === item.session_id}
              onClick={() => onImport(item)}
            />
          ))}
        </div>
      )}
    </>
  );
}

// ──────────────────────────────────────────
// OpenCode Session Item
// ──────────────────────────────────────────

function OpencodeSessionItemRow({
  item,
  isImporting,
  onClick,
}: {
  item: OpencodeSessionItem;
  isImporting: boolean;
  onClick: () => void;
}) {
  // 仅显示用：模型名附加额度倍率后缀，导入 payload 仍用原始 ID。
  const multipliers = useAdapterStore((s) => s.adapterConfigs.opencode?.modelCreditMultipliers);
  return (
    <div
      onClick={onClick}
      className={`rounded px-2.5 py-2 cursor-pointer transition-colors hover:bg-bg-tertiary ${
        isImporting ? 'opacity-50 pointer-events-none' : ''
      }`}
    >
      <div className="text-sm text-text-primary truncate">
        {item.title || 'Untitled'}
      </div>
      <div className="text-xs text-text-tertiary mt-0.5">
        {item.message_count} msgs &middot; {item.model ? formatModelLabel(item.model, multipliers) : '?'} &middot;{' '}
        {item.updatedAt ? formatTime(item.updatedAt) : '—'}
      </div>
    </div>
  );
}

// ──────────────────────────────────────────
// Codex Section
// ──────────────────────────────────────────

interface CodexSectionProps {
  cwd: string;
  onCwdChange: (cwd: string) => void;
  sessions: CodexSessionItem[];
  loading: boolean;
  importingId: string | null;
  onLoad: () => void;
  onImport: (item: CodexSessionItem) => void;
  /** Native CLI name shown in the loading/empty copy (dsh reuses this section). */
  nativeLabel?: string;
}

function CodexSection({
  cwd,
  onCwdChange,
  sessions,
  loading,
  importingId,
  onLoad,
  onImport,
  nativeLabel = 'Codex',
}: CodexSectionProps) {
  const [query, setQuery] = useState('');
  const visibleSessions = sessions.filter((item) =>
    matchesSession(query, item.session_id, item.title, item.workDir),
  );
  return (
    <>
      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-text-secondary">
          Working Directory{' '}
          <span className="font-normal text-text-tertiary">
            (filter, optional)
          </span>
        </span>
        <div className="flex gap-2">
          <input
            type="text"
            value={cwd}
            onChange={(e) => onCwdChange(e.target.value)}
            placeholder="/path/to/project"
            className="flex-1 rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none placeholder:text-text-tertiary focus:border-accent"
          />
          <Button variant="secondary" size="sm" onClick={onLoad}>
            Load
          </Button>
        </div>
      </label>

      {loading && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          Loading {nativeLabel} sessions...
        </div>
      )}

      {!loading && sessions.length === 0 && (
        <div className="py-4 text-center text-sm text-text-tertiary">
          No {nativeLabel} sessions found
        </div>
      )}

      <SessionSearch value={query} onChange={setQuery}
        scope="Searches only loaded sessions within the working directory filter; clear the directory and load to broaden discovery." />
      {!loading && sessions.length > 0 && visibleSessions.length === 0 && (
        <div className="py-2 text-center text-sm text-text-tertiary">No sessions match “{query.trim()}”</div>
      )}
      {!loading && visibleSessions.length > 0 && (
        <div className="max-h-64 overflow-y-auto space-y-1 rounded border border-border-muted bg-bg-primary p-1">
          {visibleSessions.map((item) => (
            <CodexSessionItemRow
              key={item.session_id}
              item={item}
              isImporting={importingId === item.session_id}
              onClick={() => onImport(item)}
            />
          ))}
        </div>
      )}
    </>
  );
}

function CodexSessionItemRow({
  item,
  isImporting,
  onClick,
}: {
  item: CodexSessionItem;
  isImporting: boolean;
  onClick: () => void;
}) {
  // 仅显示用：模型名附加额度倍率后缀，导入 payload 仍用原始 ID。
  const multipliers = useAdapterStore((s) => s.adapterConfigs.codex?.modelCreditMultipliers);
  return (
    <div
      onClick={onClick}
      className={`rounded px-2.5 py-2 cursor-pointer transition-colors hover:bg-bg-tertiary ${
        isImporting ? 'opacity-50 pointer-events-none' : ''
      }`}
    >
      <div className="text-sm text-text-primary truncate">
        {item.title || 'Untitled'}
      </div>
      <div className="text-xs text-text-tertiary mt-0.5">
        {item.message_count} msgs &middot; {item.model ? formatModelLabel(item.model, multipliers) : '?'} &middot;{' '}
        {item.workDir || '—'} &middot;{' '}
        {item.updatedAt ? formatTime(item.updatedAt) : '—'}
      </div>
    </div>
  );
}
