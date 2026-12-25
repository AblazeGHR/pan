import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from '@/components/ui/Modal';
import { Button } from '@/components/ui/Button';
import { DirectoryInput } from '@/components/session/DirectoryInput';
import { SessionTemplateSelect } from '@/components/session/SessionTemplateSelect';
import { AgyConnectionStatus } from '@/components/chat/AgySessionActions';
import { useAgySettings } from '@/hooks/useAgySettings';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useSessionStore } from '@/stores/sessionStore';
import { getAvailableCliAdapters, useAdapterStore } from '@/stores/adapterStore';
import { useUIStore } from '@/stores/uiStore';
import { nextSessionDefaultName } from '@/utils/sessionName';
import { formatModelLabel } from '@/utils/modelLabel';
import { getCreationWorkspaceIds } from '@/utils/creationWorkspace';
import {
  createDirectory,
  fetchDirectories,
  fetchNewSessionDefaults,
  fetchMcpServers,
  fetchSessionTemplates,
  fetchSessionTemplateTargets,
  saveNewSessionDefaults,
  saveSessionTemplate,
  type CreateSessionSettings,
} from '@/services/api';
import { isMissingDirectoryError, parseDirectoryInput } from '@/utils/directoryInput';
import type { McpServerInfo, PluginBinding, PluginMode, SessionTemplate, SessionTemplateManifestTarget, SessionTemplateSaveInput } from '@/types';
import { PluginSelection } from './PluginSelection';
import { ArrowLeft } from 'lucide-react';

interface NewSessionModalProps {
  open: boolean;
  onClose: () => void;
}

type AdapterDraft = {
  model?: string;
  permissionMode?: string;
  effort?: string;
  outputMode?: string;
  thinking?: boolean;
  nativeControl?: boolean;
  modelContextWindow?: string;
  modelAutoCompactTokenLimit?: string;
};

type CreationRequest = {
  name: string;
  adapter: string;
  template: string;
  settings: CreateSessionSettings;
  workdir: string | null;
  saveDefaults: boolean;
  defaultPluginBindings?: PluginBinding[];
};

function NewSessionSetting({ label, value, choices, placeholder, onChange, disabled }: {
  label: string;
  value: string;
  choices: { value: string; label: string }[];
  placeholder?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-medium text-text-secondary">{label}</span>
      <select value={value} disabled={disabled} onChange={(event) => onChange?.(event.target.value)}
        className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent disabled:opacity-60">
        {placeholder && <option value="">{placeholder}</option>}
        {choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
      </select>
    </label>
  );
}

export function NewSessionModal({ open, onClose }: NewSessionModalProps) {
  const [name, setName] = useState('');
  const [workdir, setWorkdir] = useState('');
  const [adapter, setAdapter] = useState('');
  const [adapterExplicit, setAdapterExplicit] = useState(false);
  const [adapterDrafts, setAdapterDrafts] = useState<Record<string, AdapterDraft>>({});
  const draft = adapterDrafts[adapter] ?? {};
  const editAdapter = (patch: AdapterDraft) => {
    setAdapterDrafts((current) => ({ ...current, [adapter]: { ...current[adapter], ...patch } }));
  };
  const [sessionTemplate, setSessionTemplate] = useState('');
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [defaultsReady, setDefaultsReady] = useState(false);
  const [templates, setTemplates] = useState<SessionTemplate[]>([]);
  const [manifestTargets, setManifestTargets] = useState<SessionTemplateManifestTarget[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  const [activeTab, setActiveTab] = useState<'basic' | 'advanced'>('basic');
  const [systemPromptOverride, setSystemPromptOverride] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [mcpServerOverride, setMcpServerOverride] = useState<string[] | null>(null);
  const [pluginModes, setPluginModes] = useState<Record<string, PluginMode>>({});
  const explicitPluginBindings = (): PluginBinding[] => mcpServers.map((server) => ({
    plugin_id: server.name, enabled: mcpServerOverride?.includes(server.name) ?? false,
    mode: pluginModes[server.name] ?? server.defaultMode ?? 'standalone',
  }));
  const usePluginBindings = mcpServers.some((server) => server.supportedModes);
  const [mcpMode, setMcpMode] = useState<'' | 'always' | 'optional' | 'never'>('optional');
  const [panAccess, setPanAccess] = useState<{
    restrictToManaged?: boolean;
    canClaimUnmanaged?: boolean;
    autoClaimCreated?: boolean;
  }>({});
  const [templateDraft, setTemplateDraft] = useState<Omit<SessionTemplateSaveInput, 'manifestId' | 'name'> | null>(null);
  const saveTemplateOpen = templateDraft !== null;
  const [saveTemplateName, setSaveTemplateName] = useState('');
  const [saveTemplateTarget, setSaveTemplateTarget] = useState('');
  const [saveTemplateError, setSaveTemplateError] = useState('');
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [targetsLoadError, setTargetsLoadError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submitInProgress = useRef(false);
  const [createdForSettings, setCreatedForSettings] = useState<string>();
  const currentSessionId = useSessionStore((state) => state.currentSessionId);
  const configuringSession = open && createdForSettings === currentSessionId ? createdForSettings : undefined;
  const liveSettings = useAgySettings(configuringSession);
  const [directoryCreation, setDirectoryCreation] = useState<CreationRequest | null>(null);
  const directoryCreationPath = directoryCreation?.workdir ?? null;
  const nameRef = useRef<HTMLInputElement>(null);

  const cliStatus = useAdapterStore((s) => s.cliStatus);
  const cliStatusLoading = useAdapterStore((s) => s.cliStatusLoading);
  const cliStatusError = useAdapterStore((s) => s.cliStatusError);
  const loadCliStatus = useAdapterStore((s) => s.loadCliStatus);
  const loadConfig = useAdapterStore((s) => s.loadConfig);
  // Config for the *currently selected* adapter (keyed by local state), so the
  // model/permission/effort selects render based on the chosen adapter.
  const staticConfig = useAdapterStore((s) => s.adapterConfigs[adapter] ?? null);
  const config = liveSettings.config;
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const sessions = useSessionStore((s) => s.sessions);
  const showToast = useUIStore((s) => s.showToast);
  const { isMobile } = useMediaQuery();
  const finishCreation = () => {
    if (isMobile) useUIStore.getState().setMobileSidebarOpen(false);
    onClose();
  };
  const closeModal = () => {
    if (submitInProgress.current || directoryCreation || templateDraft) return;
    if (createdForSettings) finishCreation();
    else onClose();
  };

  // A template may pin its own adapter (manifest `adapter` field). When the
  // selected template carries an adapter, the adapter selector is locked to it.
  const selectedTemplate = templates.find((t) => t.name === sessionTemplate);
  const execModes = staticConfig?.executionModes?.filter((mode) => mode !== 'oneshot') ?? ['stream'];
  const showOutputMode = execModes.length > 1;
  const supported = adapter === 'agy' ? [] : staticConfig?.supportedSettings ?? [];
  const showModel = supported.includes('model') && !!staticConfig?.models.length;
  const showPermission = supported.includes('permissionMode') && !!staticConfig?.permissionModes.length;
  const showEffort = supported.includes('effort') && !!staticConfig?.effortValues.length;
  const showThinking = supported.includes('thinking');
  const showContextWindow = supported.includes('modelContextWindow');
  const showAutoCompactLimit = supported.includes('modelAutoCompactTokenLimit');
  const model = showModel && staticConfig?.models.includes(draft.model ?? '') ? draft.model : undefined;
  const permissionMode = showPermission && staticConfig?.permissionModes.some(({ value }) => value === draft.permissionMode)
    ? draft.permissionMode : undefined;
  const allowedEfforts = staticConfig?.modelEfforts?.[model ?? selectedTemplate?.model ?? staticConfig.defaultModel]
    ?? staticConfig?.effortValues ?? [];
  const effort = showEffort && allowedEfforts.includes(draft.effort ?? '') ? draft.effort : undefined;
  const outputMode = showOutputMode
    ? (draft.outputMode && execModes.includes(draft.outputMode) ? draft.outputMode : execModes[0])
    : undefined;
  const configureBlocked = adapter === 'agy' && (
    systemPromptOverride ? !!systemPrompt : !!selectedTemplate?.system_prompt_preview
  );
  const configureBlockedReason = 'This Session has a startup prompt. Use Create and start the Session before opening AGY settings, or clear the startup prompt to configure first.';
  const templateModelBlocked = adapter === 'agy' && !!selectedTemplate?.model;
  const templateModelBlockedReason = 'This template pins a model. Choose a template without a model, then select one after connecting to AGY.';
  const lockedAdapter = selectedTemplate?.adapter || null;
  const availableAdapters = useMemo(
    () => getAvailableCliAdapters(cliStatus),
    [cliStatus],
  );
  const availableAdapterNames = useMemo(
    () => new Set(availableAdapters.map((a) => a.name)),
    [availableAdapters],
  );
  const unavailableAgy = cliStatus?.adapters.find((entry) => entry.name === 'agy' && !entry.available);
  const hasAvailableAdapter = availableAdapters.length > 0;
  const selectedAdapterAvailable = availableAdapterNames.has(adapter) && (!lockedAdapter || lockedAdapter === adapter);
  const lockedAdapterUnavailable =
    !!lockedAdapter && !!cliStatus && !availableAdapterNames.has(lockedAdapter);

  // Load CLI availability and session templates when the modal opens.
  useEffect(() => {
    if (open) {
      loadCliStatus();
      setName('');
      setWorkdir('');
      setAdapter('');
      setAdapterExplicit(false);
      setAdapterDrafts({});
      setSessionTemplate('');
      setActiveTab('basic');
      setSystemPromptOverride(false);
      setSystemPrompt('');
      setMcpServerOverride(null);
      setPluginModes({});
      setMcpMode('optional');
      setPanAccess({});
      setTemplateDraft(null);
      setSaveTemplateName('');
      setSaveTemplateTarget('');
      setSaveTemplateError('');
      setTargetsLoadError('');
      setSaveAsDefault(false);
      setDefaultsReady(false);
      setSubmitting(false);
      setCreatedForSettings(undefined);
      setDirectoryCreation(null);
      let cancelled = false;
      Promise.all([
        fetchSessionTemplates().catch(() => [] as SessionTemplate[]),
        fetchSessionTemplateTargets().catch((error: unknown) => {
          if (!cancelled) setTargetsLoadError(error instanceof Error ? error.message : 'Unknown error');
          if (!cancelled) showToast(`Failed to load template targets: ${error instanceof Error ? error.message : 'Unknown error'}`, 'error');
          return [] as SessionTemplateManifestTarget[];
        }),
        fetchMcpServers().catch(() => [] as McpServerInfo[]),
        fetchNewSessionDefaults().catch((error: unknown) => {
          if (!cancelled) showToast(
            `Failed to load New Session defaults: ${error instanceof Error ? error.message : 'Unknown error'}`,
            'error',
          );
          return null;
        }),
      ]).then(([loadedTemplates, loadedTargets, loadedMcpServers, defaults]) => {
        if (cancelled) return;
        setTemplates(loadedTemplates);
        setManifestTargets(loadedTargets);
        setMcpServers(loadedMcpServers);
        const savedTemplate = defaults?.sessionTemplate ?? '';
        const templateExists = !savedTemplate || loadedTemplates.some((t) => t.name === savedTemplate);
        setSessionTemplate(templateExists ? savedTemplate : '');
        setMcpMode(templateExists && savedTemplate ? '' : 'optional');
        if (savedTemplate && !templateExists) {
          showToast(`Saved Session Template “${savedTemplate}” is unavailable. The prefilled value has been cleared.`, 'error');
        }
        setAdapter(defaults?.adapter ?? '');
        if (defaults?.adapter && defaults.outputMode && defaults.outputMode !== 'oneshot') {
          setAdapterDrafts({ [defaults.adapter]: { outputMode: defaults.outputMode } });
        }
        setWorkdir(defaults?.workdir ?? '');
        if (defaults?.pluginBindings) {
          setMcpServerOverride(defaults.pluginBindings.filter((b) => b.enabled).map((b) => b.plugin_id));
          setPluginModes(Object.fromEntries(defaults.pluginBindings.map((b) => [b.plugin_id, b.mode])));
        }
        setDefaultsReady(true);
      });
      // Focus name input after render
      requestAnimationFrame(() => nameRef.current?.focus());
      return () => { cancelled = true; };
    }
  }, [open, loadCliStatus, showToast]);

  // Full-screen mobile page closes on Escape too (parity with <Modal>).
  useEffect(() => {
    if (!open || !isMobile) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) closeModal();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [open, isMobile, closeModal]);

  // Choose cbc when it is available, otherwise the first available adapter.
  // If a template pins an unavailable adapter, leave the selection empty so
  // submission cannot silently send an invalid adapter to the backend.
  useEffect(() => {
    if (!open || !defaultsReady || cliStatusLoading || !cliStatus) return;
    setAdapter((current) => {
      if (lockedAdapter) {
        return availableAdapterNames.has(lockedAdapter) ? lockedAdapter : '';
      }
      if (availableAdapterNames.has(current)) return current;
      return availableAdapters.find((a) => a.name === 'cbc')?.name
        ?? availableAdapters[0]?.name
        ?? '';
    });
  }, [
    open,
    defaultsReady,
    cliStatusLoading,
    cliStatus,
    lockedAdapter,
    availableAdapters,
    availableAdapterNames,
  ]);

  // Config is only fetched for an adapter that the CLI preflight marked
  // available. This avoids showing settings for a selection that cannot run.
  useEffect(() => {
    if (open && selectedAdapterAvailable) void loadConfig(adapter);
  }, [open, adapter, selectedAdapterAvailable, loadConfig]);

  const handleAdapterChange = (next: string) => {
    setAdapter(next);
    setAdapterExplicit(true);
    // Fetch + cache this adapter's config so the Output Mode options update.
    void loadConfig(next);
  };

  // When the user picks a template that pins an adapter, lock the adapter
  // selector to that adapter and surface a toast. Picking a template without
  // an adapter (or "None") releases the lock and the selector becomes editable.
  const handleTemplateChange = (value: string) => {
    setSessionTemplate(value);
    setMcpMode(value ? '' : 'optional');
    setAdapterExplicit(false);
    setAdapterDrafts({});
    const tpl = templates.find((t) => t.name === value);
    if (tpl?.adapter) {
      if (!cliStatus || cliStatusLoading) {
        setAdapter('');
      } else if (availableAdapterNames.has(tpl.adapter)) {
        setAdapter(tpl.adapter);
        showToast(`The selected template uses adapter ${tpl.adapter}; the adapter is now locked.`, 'info');
      } else {
        setAdapter('');
        showToast(`The template requires adapter ${tpl.adapter}, which is unavailable. This Session cannot be created.`, 'error');
      }
    } else if (value === '') {
      setAdapter(
        availableAdapters.find((a) => a.name === 'cbc')?.name
          ?? availableAdapters[0]?.name
          ?? '',
      );
    }
  };

  const requireAvailableAdapter = (request: CreationRequest) => {
    const current = useAdapterStore.getState();
    if (current.cliStatusLoading || current.cliStatusError ||
        !getAvailableCliAdapters(current.cliStatus).some((item) => item.name === request.adapter)) {
      throw new Error('The selected adapter is no longer available. Review the selection and try again.');
    }
  };

  const createSession = async (request: CreationRequest) => {
    requireAvailableAdapter(request);
    const id = await createNewSession(
      request.name, request.workdir, request.adapter, request.template || undefined, request.settings,
    );
    if (request.saveDefaults) {
      try {
        await saveNewSessionDefaults({
          adapter: request.adapter,
          outputMode: request.settings.outputMode ?? '',
          sessionTemplate: request.template,
          workdir: request.workdir ?? '',
          ...(request.defaultPluginBindings !== undefined ? { pluginBindings: request.defaultPluginBindings } : {}),
        });
        showToast('Session created and defaults saved.', 'info');
      } catch (error: unknown) {
        showToast(
          `Session created, but defaults were not saved: ${error instanceof Error ? error.message : 'Unknown error'}`,
          'error',
        );
      }
    }
    if (request.settings.prepareAgySettings && id) {
      setCreatedForSettings(id);
      setActiveTab('advanced');
    } else finishCreation();
  };

  const handleSubmit = async (e?: FormEvent, configure = false) => {
    e?.preventDefault();
    if (submitInProgress.current) return;
    if (createdForSettings) {
      finishCreation();
      return;
    }
    if (cliStatusLoading) {
      showToast('Checking Agent CLI availability. Please wait.', 'error');
      return;
    }
    if (cliStatusError) {
      showToast(`Unable to check Agent CLI availability: ${cliStatusError}`, 'error');
      return;
    }
    if (!hasAvailableAdapter) {
      showToast('No Agent CLI is available. A Session cannot be created.', 'error');
      return;
    }
    if (lockedAdapterUnavailable) {
      showToast(`The template requires adapter ${lockedAdapter}, which is unavailable. Choose another template.`, 'error');
      return;
    }
    if (!selectedAdapterAvailable) {
      showToast('Select an available adapter.', 'error');
      return;
    }
    if (templateModelBlocked) {
      showToast(templateModelBlockedReason, 'error');
      return;
    }
    if (configure && (adapter !== 'agy' || configureBlocked)) {
      showToast(configureBlockedReason, 'error');
      return;
    }
    // Preserve the Workspace active when the user submits, even if a directory
    // check or the missing-directory confirmation takes time.
    const activeWorkspaceId = useUIStore.getState().activeWorkspaceId;
    const includeAdvancedSettings = activeTab === 'advanced';
    submitInProgress.current = true;
    setSubmitting(true);

    const pluginBindings = mcpServerOverride !== null && usePluginBindings ? explicitPluginBindings() : undefined;
    const request: CreationRequest = {
      name: name.trim() || nextSessionDefaultName(sessions),
      workdir: workdir.trim() ? parseDirectoryInput(workdir).candidate : null,
      adapter,
      template: sessionTemplate,
      saveDefaults: saveAsDefault,
      defaultPluginBindings: pluginBindings,
      settings: {
        ...(adapter === 'codex' ? { nativeControl: draft.nativeControl ?? false } : {}),
        ...(configure ? { prepareAgySettings: true } : {}),
        outputMode,
        ...(includeAdvancedSettings ? {
          model,
          permissionMode,
          effort,
          modelContextWindow: showContextWindow && draft.modelContextWindow ? Number(draft.modelContextWindow) : undefined,
          modelAutoCompactTokenLimit: showAutoCompactLimit && draft.modelAutoCompactTokenLimit ? Number(draft.modelAutoCompactTokenLimit) : undefined,
          alwaysThinkingEnabled: showThinking ? draft.thinking : undefined,
          systemPrompt: systemPromptOverride ? systemPrompt : undefined,
          mcpServers: mcpServerOverride === null || usePluginBindings ? undefined : mcpServerOverride,
          pluginBindings,
          panAccess: Object.keys(panAccess).length ? panAccess : undefined,
        } : {}),
      },
    };

    try {
      request.settings.workspaceIds = await getCreationWorkspaceIds(activeWorkspaceId);
      if (request.workdir) {
        try {
          await fetchDirectories(request.workdir);
        } catch (error: unknown) {
          if (!isMissingDirectoryError(error)) throw error;
          setDirectoryCreation(request);
          return;
        }
      }
      await createSession(request);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to create session', 'error');
    } finally {
      submitInProgress.current = false;
      setSubmitting(false);
    }
  };

  const confirmDirectoryCreation = async () => {
    if (submitInProgress.current || !directoryCreation?.workdir) return;
    const request = directoryCreation;
    const path = directoryCreation.workdir;
    setDirectoryCreation(null);
    if (request.adapter !== adapter || request.template !== sessionTemplate ||
        path !== (workdir.trim() ? parseDirectoryInput(workdir).candidate : '')) {
      showToast('The Session selection changed. Review the form before creating it.', 'error');
      return;
    }
    submitInProgress.current = true;
    setSubmitting(true);
    try {
      requireAvailableAdapter(request);
      await createDirectory(path);
      await createSession(request);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to create directory.', 'error');
    } finally {
      submitInProgress.current = false;
      setSubmitting(false);
    }
  };

  const openSaveTemplate = () => {
    setSaveTemplateError('');
    setSaveTemplateName('');
    setSaveTemplateTarget(manifestTargets.find((target) => target.writable)?.id ?? '');
    const payload: Omit<SessionTemplateSaveInput, 'manifestId' | 'name'> = {
      ...(sessionTemplate ? { baseTemplate: sessionTemplate } : {}),
    };
    if (!sessionTemplate || adapterExplicit || (!selectedTemplate?.adapter && (model || permissionMode))) {
      payload.adapter = adapter || null;
    }
    if (mcpMode) payload.mcp_mode = mcpMode;
    else if (!sessionTemplate) payload.mcp_mode = 'optional';
    if (model) payload.model = model;
    if (permissionMode) payload.permission_mode = permissionMode;
    if (systemPromptOverride) payload.system_prompt = systemPrompt;
    if (mcpServerOverride !== null) {
      if (usePluginBindings) payload.plugin_bindings = explicitPluginBindings();
      else payload.mcp_servers = mcpServerOverride;
    }
    const definedPanAccess: NonNullable<SessionTemplateSaveInput['pan_access']> = {};
    if (panAccess.restrictToManaged !== undefined) definedPanAccess.restrict_to_managed = panAccess.restrictToManaged;
    if (panAccess.canClaimUnmanaged !== undefined) definedPanAccess.can_claim_unmanaged = panAccess.canClaimUnmanaged;
    if (panAccess.autoClaimCreated !== undefined) definedPanAccess.auto_claim_created = panAccess.autoClaimCreated;
    if (Object.keys(definedPanAccess).length) payload.pan_access = definedPanAccess;
    setTemplateDraft(payload);
  };

  const handleSaveTemplate = async (event: FormEvent) => {
    event.preventDefault();
    if (savingTemplate) return;
    const cleanName = saveTemplateName.trim();
    const target = manifestTargets.find((item) => item.id === saveTemplateTarget);
    if (!cleanName) {
      setSaveTemplateError('Enter a template name.');
      return;
    }
    if (!target) {
      setSaveTemplateError('Select a loaded manifest target.');
      return;
    }
    if (!target.writable) {
      setSaveTemplateError(target.reason || 'This manifest is not writable.');
      return;
    }

    if (!templateDraft) return;
    const payload: SessionTemplateSaveInput = { ...templateDraft, manifestId: target.id, name: cleanName };

    setSavingTemplate(true);
    setSaveTemplateError('');
    try {
      await saveSessionTemplate(payload);
      try {
        const refreshed = await fetchSessionTemplates();
        if (!refreshed.some((item) => item.name === cleanName)) {
          throw new Error('The template was saved, but it was not found after refreshing the list.');
        }
        setTemplates(refreshed);
        setTemplateDraft(null);
        showToast(`Session Template “${cleanName}” saved.`, 'info');
      } catch (refreshError) {
        setTemplateDraft(null);
        showToast(`Template saved, but the list could not be refreshed. The new template is not available yet: ${refreshError instanceof Error ? refreshError.message : 'Unknown error'}`, 'error');
      }
    } catch (error) {
      setSaveTemplateError(error instanceof Error ? error.message : 'Failed to save Session Template.');
    } finally {
      setSavingTemplate(false);
    }
  };

  // Closed → render nothing. The Sidebar keeps this component always mounted
  // and toggles `open`; without this guard the mobile branch below would
  // portal the full-screen page even while the creation flow is closed (the
  // desktop path is safe because <Modal> already returns null when closed).
  // Placed after every hook call and before any render branch, so hook order
  // stays unconditional.
  if (!open) return null;

  const createDisabled =
    submitting ||
    !defaultsReady ||
    cliStatusLoading ||
    !!cliStatusError ||
    !hasAvailableAdapter ||
    !selectedAdapterAvailable ||
    lockedAdapterUnavailable ||
    templateModelBlocked;

  const directoryConfirmation = directoryCreationPath && (
    <Modal open title="Create Working Directory" onClose={() => setDirectoryCreation(null)} size="sm">
      <div className="flex flex-col gap-4">
        <p className="break-all text-sm text-text-primary">
          This directory does not exist. Create it?<br />{directoryCreationPath}
        </p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => setDirectoryCreation(null)}>Cancel</Button>
          <Button type="button" variant="primary" onClick={() => void confirmDirectoryCreation()}>Create Directory</Button>
        </div>
      </div>
    </Modal>
  );

  const saveTemplateDialog = (
    <Modal open={saveTemplateOpen} title="Save as Template" onClose={() => setTemplateDraft(null)} size="md">
      <form onSubmit={handleSaveTemplate} className="flex flex-col gap-4">
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-secondary">Template Name <span className="text-danger">*</span></span>
          <input autoFocus required value={saveTemplateName} onChange={(event) => setSaveTemplateName(event.target.value)} className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-secondary">Target manifest <span className="text-danger">*</span></span>
          <select value={saveTemplateTarget} onChange={(event) => setSaveTemplateTarget(event.target.value)} disabled={manifestTargets.length === 0} className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent disabled:opacity-60">
            <option value="">{targetsLoadError ? 'Unable to load targets' : 'Select a manifest'}</option>
            {manifestTargets.map((target) => <option key={target.id} value={target.id}>{target.label} — {target.writable ? 'Writable' : 'Not writable'}</option>)}
          </select>
        </label>
        {saveTemplateTarget && (() => {
          const target = manifestTargets.find((item) => item.id === saveTemplateTarget);
          if (!target) return null;
          return <p className={`text-xs ${target.writable ? 'text-text-tertiary' : 'text-danger'}`}>{target.writable ? 'Writable' : 'Not writable'}{target.reason ? `: ${target.reason}` : ''}</p>;
        })()}
        {targetsLoadError && <p className="text-xs text-danger">Failed to load targets: {targetsLoadError}</p>}
        {saveTemplateError && <p role="alert" className="text-sm text-danger">{saveTemplateError}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => setTemplateDraft(null)} disabled={savingTemplate}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={savingTemplate || !saveTemplateTarget || !manifestTargets.find((item) => item.id === saveTemplateTarget)?.writable}>{savingTemplate ? 'Saving...' : 'Save Template'}</Button>
        </div>
      </form>
    </Modal>
  );

  const formBody = (
      <form id="new-session-form" onSubmit={handleSubmit} className="flex flex-col gap-4">
        <fieldset disabled={!defaultsReady || submitting || !!directoryCreationPath} className="contents">
        <div role="tablist" aria-label="New Session settings" className="flex border-b border-border-muted">
          <button type="button" role="tab" aria-selected={activeTab === 'basic'} onClick={() => setActiveTab('basic')} className={`border-b-2 px-3 py-2 text-sm ${activeTab === 'basic' ? 'border-accent text-accent' : 'border-transparent text-text-secondary'}`}>Basic</button>
          <button type="button" role="tab" aria-selected={activeTab === 'advanced'} onClick={() => setActiveTab('advanced')} className={`border-b-2 px-3 py-2 text-sm ${activeTab === 'advanced' ? 'border-accent text-accent' : 'border-transparent text-text-secondary'}`}>Advanced</button>
        </div>
        {/* Adapter select — availability comes from /api/cli/status. */}
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-secondary">
            Adapter
          </span>
          <select
            value={selectedAdapterAvailable ? adapter : ''}
            onChange={(e) => handleAdapterChange(e.target.value)}
            disabled={!!lockedAdapter || cliStatusLoading || !!cliStatusError || !hasAvailableAdapter}
            className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent disabled:cursor-not-allowed disabled:opacity-60"
          >
            {cliStatusLoading ? (
              <option value="">Checking CLI availability…</option>
            ) : cliStatusError ? (
              <option value="">Unable to load available adapters</option>
            ) : hasAvailableAdapter ? (
              availableAdapters.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.name === 'agy' ? a.label : a.name}
                </option>
              ))
            ) : (
              <option value="">No adapters available</option>
            )}
          </select>
        </label>

        {adapter === 'codex' && (
          <label className="flex items-center gap-2 text-sm text-text-secondary">
            <input type="checkbox" checked={draft.nativeControl ?? false} onChange={(event) => editAdapter({ nativeControl: event.target.checked })} />
            Enable native Terminal TUI control (same persistent agent)
          </label>
        )}
        {cliStatusError && (
          <p className="-mt-2 text-[11px] leading-snug text-danger">
            Unable to check adapter availability: {cliStatusError}. Check the Pan backend connection and try again.
          </p>
        )}
        {!cliStatusLoading && !cliStatusError && !hasAvailableAdapter && (
          <p className="-mt-2 text-[11px] leading-snug text-danger">
            No Agent CLI is available. Install an adapter CLI and try again; an unavailable cbc will not be selected automatically.
          </p>
        )}
        {!cliStatusLoading && unavailableAgy && (
          <p className="-mt-2 text-[11px] leading-snug text-text-secondary">
            AGY unavailable. {unavailableAgy.error ?? unavailableAgy.hint}
          </p>
        )}
        {lockedAdapterUnavailable && (
          <p className="-mt-2 text-[11px] leading-snug text-danger">
            The selected template requires adapter <code>{lockedAdapter}</code>, which is unavailable. Choose another template to continue.
          </p>
        )}
        {templateModelBlocked && <p role="status" className="text-xs text-danger">{templateModelBlockedReason}</p>}

        {/* Output Mode — only adapters with >1 execution mode offer the switch */}
        {showOutputMode && selectedAdapterAvailable && (
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">
              Output Mode
            </span>
            <select
              value={outputMode || execModes[0] || 'stream'}
              onChange={(e) => editAdapter({ outputMode: e.target.value })}
              className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent"
            >
              {execModes.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
        )}

        {/* Session template select */}
        <div className="flex min-w-0 flex-col gap-1">
          <span id="new-session-template-label" className="text-xs font-medium text-text-secondary">
            Session Template{' '}
            <span className="font-normal text-text-tertiary">
              (optional)
            </span>
          </span>
          <SessionTemplateSelect
            templates={templates}
            value={sessionTemplate}
            onChange={handleTemplateChange}
            labelId="new-session-template-label"
            disabled={!defaultsReady || submitting || !!directoryCreationPath || saveTemplateOpen}
          />
        </div>

        {adapter === 'kimi' && (
          <p className="-mt-2 text-[11px] leading-snug text-text-tertiary">
            Kimi loads MCP servers automatically from an isolated data/kimi-homes directory (KIMI_CODE_HOME); no trusted folder is needed.
          </p>
        )}

        {/* Session name */}
        <label className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-secondary">
            Session Name
          </span>
          <input
            ref={nameRef}
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={nextSessionDefaultName(sessions)}
            className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none placeholder:text-text-tertiary focus:border-accent"
          />
        </label>

        {/* Workdir and its search text share one input. */}
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-text-secondary">
            Working Directory{' '}
            <span className="font-normal text-text-tertiary">
              (optional)
            </span>
          </span>
          <DirectoryInput
            value={workdir}
            onChange={setWorkdir}
            onSelect={setWorkdir}
            selectDirectories
            nativeDirectoryPicker
            inputTestId="new-session-workdir-input"
          />
        </div>

        <label className="flex items-center gap-2 text-sm text-text-secondary">
          <input
            type="checkbox"
            checked={saveAsDefault}
            onChange={(e) => setSaveAsDefault(e.target.checked)}
            className="accent-accent"
          />
          Save these settings as the default (Session Name is excluded)
        </label>
        {activeTab === 'advanced' && <div className="flex flex-col gap-4">
          <p className="text-xs text-text-tertiary">Leave a field blank or choose “Inherit” to use the selected template or backend default. Explicit values apply only to this Session.</p>
          {adapter === 'agy' && <>
            {['Model', 'Mode', 'Effort / Thinking Level'].map((label) => (
              <NewSessionSetting key={label} label={label} value="" choices={[]} placeholder="Connect to see options" disabled />
            ))}
            <p className="text-xs text-text-secondary">
              AGY publishes Model, Effort and Mode after connecting. You can create with CLI defaults, or create the Session here and connect before sending anything.
            </p>
            {configureBlocked && <p role="status" className="text-xs text-text-secondary">{configureBlockedReason}</p>}
            <Button type="button" disabled={createDisabled || configureBlocked} onClick={() => void handleSubmit(undefined, true)}>
              Create to configure
            </Button>
          </>}
          {showModel && <NewSessionSetting label="Model" value={model ?? ''} placeholder="Inherit template / default"
            choices={staticConfig!.models.map((value) => ({ value, label: formatModelLabel(value, staticConfig!.modelCreditMultipliers) }))}
            onChange={(value) => editAdapter({ model: value, effort: '' })} />}
          {showPermission && <NewSessionSetting label="Permission Mode" value={permissionMode ?? ''}
            choices={staticConfig!.permissionModes} placeholder="Inherit template / default" onChange={(value) => editAdapter({ permissionMode: value })} />}
          {showEffort && <NewSessionSetting label="Effort / Thinking Level" value={effort ?? ''} placeholder="Inherit template / default"
            choices={allowedEfforts.filter(Boolean).map((value) => ({ value, label: value }))}
            onChange={(value) => editAdapter({ effort: value })} />}
          {showThinking && <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">Always Thinking</span>
            <select value={draft.thinking === undefined ? '' : String(draft.thinking)} onChange={(event) => editAdapter({ thinking: event.target.value === '' ? undefined : event.target.value === 'true' })} className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent">
              <option value="">Inherit template / default</option><option value="true">On</option><option value="false">Off</option>
            </select>
          </label>}
          {showContextWindow && <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">Model Context Window</span>
            <input type="number" min={1} value={draft.modelContextWindow ?? ''} onChange={(event) => editAdapter({ modelContextWindow: event.target.value })} placeholder="Inherit default" className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent" />
          </label>}
          {showAutoCompactLimit && <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">Auto Compact Token Limit</span>
            <input type="number" min={1} value={draft.modelAutoCompactTokenLimit ?? ''} onChange={(event) => editAdapter({ modelAutoCompactTokenLimit: event.target.value })} placeholder="Inherit default" className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent" />
          </label>}
          <label className="flex items-center gap-2 text-sm text-text-secondary">
            <input type="checkbox" checked={systemPromptOverride} onChange={(event) => setSystemPromptOverride(event.target.checked)} className="accent-accent" />
            Override System Prompt (an empty value is submitted as an empty string)
          </label>
          {systemPromptOverride && <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">System Prompt</span>
            <textarea value={systemPrompt} onChange={(event) => setSystemPrompt(event.target.value)} rows={5} className="rounded border border-border-muted bg-bg-primary px-3 py-2 text-sm text-text-primary outline-none focus:border-accent" />
          </label>}
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">MCP Servers</span>
            <select value={mcpServerOverride === null ? 'inherit' : 'custom'} onChange={(event) => setMcpServerOverride(event.target.value === 'inherit' ? null : [])} className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent">
              <option value="inherit">Inherit template / default MCP settings</option><option value="custom">Choose servers explicitly</option>
            </select>
          </label>
          {mcpServerOverride !== null && <div className="flex flex-col gap-2 rounded border border-border-muted p-3">
            {mcpServers.length === 0 ? <p className="text-xs text-text-tertiary">No MCP servers are loaded. Submitting an empty list will explicitly disable MCP.</p> :
              <PluginSelection servers={mcpServers} bindings={explicitPluginBindings()} disabled={submitting}
                onChange={(binding) => {
                  setPluginModes((current) => ({ ...current, [binding.plugin_id]: binding.mode }));
                  setMcpServerOverride((current) => {
                    const next = (current ?? []).filter((name) => name !== binding.plugin_id);
                    return binding.enabled ? [...next, binding.plugin_id] : next;
                  });
                }} />}
          </div>}
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">Saved template MCP policy</span>
            <select value={mcpMode} onChange={(event) => setMcpMode(event.target.value as '' | 'always' | 'optional' | 'never')} className="rounded border border-border-muted bg-bg-primary px-3 py-1.5 text-sm text-text-primary outline-none focus:border-accent">
              {sessionTemplate && <option value="">Inherit from template{selectedTemplate?.mcpMode ? ` (${selectedTemplate.mcpMode})` : ''}</option>}
              <option value="optional">Optional</option><option value="always">Always — lock selected servers</option><option value="never">Never — lock MCP off</option>
            </select>
            <span className="text-xs text-text-tertiary">{sessionTemplate ? 'The template policy is inherited unless you choose another option.' : 'When no template is selected, optional is saved by default.'}</span>
          </label>
          {selectedTemplate && <p className="text-xs text-text-tertiary">If the template locks MCP to always or never, the backend validates the explicit server list and reports any conflicts.</p>}
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium text-text-secondary">Pan access</span>
            {([
              ['restrictToManaged', 'Only operate on managed Sessions'],
              ['canClaimUnmanaged', 'Allow claiming unmanaged Sessions'],
              ['autoClaimCreated', 'Automatically claim new Sessions'],
            ] as const).map(([key, label]) => <label key={key} className="flex items-center justify-between gap-3 text-sm text-text-secondary">
              <span>{label}</span>
              <select value={panAccess[key] === undefined ? '' : String(panAccess[key])} onChange={(event) => setPanAccess((current) => {
                if (event.target.value === '') {
                  const next = { ...current };
                  delete next[key];
                  return next;
                }
                return { ...current, [key]: event.target.value === 'true' };
              })} className="rounded border border-border-muted bg-bg-primary px-2 py-1 text-xs text-text-primary">
                <option value="">Inherit</option><option value="true">On</option><option value="false">Off</option>
              </select>
            </label>)}
          </div>
        </div>}

        {/* Actions — desktop keeps them inside the dialog. On mobile they
            move to the fixed full-screen footer; the submit button there is
            associated with the form via the HTML `form` attribute. */}
        {!isMobile && (
          <div className="flex justify-end gap-2 pt-2">
            {activeTab === 'advanced' && <Button type="button" variant="ghost" onClick={openSaveTemplate} disabled={!defaultsReady || submitting || !!directoryCreationPath}>Save as Template</Button>}
            <Button
              type="button"
              variant="ghost"
              onClick={onClose}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={createDisabled}
            >
              {submitting ? 'Creating...' : 'Create'}
            </Button>
          </div>
        )}
        </fieldset>
      </form>
  );

  const connectedForm = (
    <div className="flex flex-col gap-4" aria-label="New Session runtime settings">
      <p className="text-sm text-text-secondary">{name.trim() || 'Your Session'} has been created. Finish to continue to chat.</p>
      {configuringSession ? <>
        <AgyConnectionStatus state={liveSettings} />
        {([
          ['model', 'Model', config?.defaultModel, config?.models.map((value) => ({ value, label: config.modelLabels?.[value] ?? value }))],
          ['permissionMode', 'Mode', config?.defaultPermissionMode, config?.permissionModes],
          ['effort', 'Effort / Thinking Level', config?.currentEffort, config?.effortValues.map((value) => ({ value, label: config.effortLabels?.[value] ?? value }))],
        ] as const).map(([key, label, value, choices]) => choices?.length ? (
          <NewSessionSetting key={key} label={label} value={value ?? ''} choices={choices}
            disabled={liveSettings.isPending() || liveSettings.snapshot?.turnBusy}
            onChange={(next) => void liveSettings.command({ key, value: next })} />
        ) : null)}
      </> : <p role="status">The selected Session changed. This setup will stay with the Session you created.</p>}
      {!isMobile && <div className="flex justify-end"><Button onClick={closeModal}>Finish</Button></div>}
    </div>
  );
  const content = createdForSettings ? connectedForm : formBody;

  // Mobile: the create-session settings page renders as a full-screen page
  // (not a desktop-style centered dialog). Portal to <body> for the same
  // reason as <Modal>: the mobile sidebar container is transformed, which
  // would clamp position:fixed descendants. Safe-area insets keep the header
  // clear of notches and the footer above the home indicator; the middle
  // section scrolls independently.
  if (isMobile) {
    return createPortal(
      <>
        <div
          data-testid="new-session-fullscreen"
          role="dialog"
          aria-modal="true"
          aria-label="New Session"
          className="fixed inset-0 z-40 flex flex-col bg-bg-primary"
        >
        <header className="flex shrink-0 items-center gap-2 border-b border-border-muted px-3 pb-2 pt-[calc(env(safe-area-inset-top)+0.5rem)]">
          <button
            type="button"
            onClick={closeModal}
            aria-label="Back"
            className="rounded p-1.5 text-text-tertiary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
          >
            <ArrowLeft size={18} />
          </button>
          <h2 className="text-base font-semibold text-text-primary">New Session</h2>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">{content}</div>
        <footer className="flex shrink-0 justify-end gap-2 border-t border-border-muted bg-bg-primary px-4 pb-[calc(env(safe-area-inset-bottom)+0.75rem)] pt-2">
          {createdForSettings ? <Button onClick={closeModal}>Finish</Button> : <>
          {activeTab === 'advanced' && <Button type="button" variant="ghost" onClick={openSaveTemplate} disabled={!defaultsReady || submitting || !!directoryCreationPath}>Save as Template</Button>}
          <Button type="button" variant="ghost" onClick={closeModal} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" form="new-session-form" variant="primary" disabled={createDisabled}>
            {submitting ? 'Creating...' : 'Create'}
          </Button>
          </>}
        </footer>
        </div>
        {directoryConfirmation}
        {saveTemplateDialog}
      </>,
      document.body,
    );
  }

  return (
    <>
      <Modal open={open} onClose={closeModal} title="New Session" size="lg">
        {content}
      </Modal>
      {directoryConfirmation}
      {saveTemplateDialog}
    </>
  );
}
