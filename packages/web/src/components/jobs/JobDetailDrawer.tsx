import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, Pause, Pencil, Play, Target, Trash2, X } from 'lucide-react';
import { scheduleEntries, type Job, type JobRunRecord, type JobSource, type JobTimestamp } from '@/types/jobs';
import { Button } from '@/components/ui/Button';
import { CanonicalJobEnable } from './CanonicalJobEnable';
import { RunList } from '@/views/CanonicalJobsView';
import { CanonicalExecutionDetails } from './CanonicalExecutionDetails';
import type { CanonicalJobDetails } from './CanonicalExecutionDetails';
import { LegacyJobDetails } from './LegacyJobDetails';
import { fetchRunLogReferences, fetchRunLogText } from '@/services/legacyJobs';

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** epoch 秒（number）或本地朴素 ISO（string）→ "YYYY-MM-DD HH:mm"。 */
function formatDateTime(value?: JobTimestamp | null): string {
  if (value === null || value === undefined || value === '') return '—';
  const d = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86400) return `${Math.round(sec / 360) / 10}h`;
  return `${Math.round(sec / 8640) / 10}d`;
}

/** 状态 → 徽标配色（覆盖 job status 与 run status 两类字符串）。 */
function statusColor(status: string): string {
  switch (status) {
    case 'running':
    case 'starting':
      return 'border-accent/50 bg-accent/10 text-accent';
    case 'scheduled':
    case 'restarting':
    case 'cleaning':
    case 'cleanup_pending':
    case 'deleting':
    case 'unknown':
    case 'uncertain':
    case 'partial':
    case 'undeliverable':
      return 'border-warning/50 bg-warning/10 text-warning';
    case 'completed':
    case 'delivered':
    case 'dispatched':
      return 'border-success/50 bg-success/10 text-success';
    case 'failed':
    case 'timed_out':
    case 'error':
      return 'border-danger/50 bg-danger/10 text-danger';
    case 'cancelled':
    case 'expired':
    case 'skipped':
      return 'border-border-default bg-bg-tertiary text-text-tertiary';
    default:
      return 'border-border-default bg-bg-tertiary text-text-secondary';
  }
}

function sourceSummary(source: JobSource): string {
  if (source.type === 'plugin') return `plugin:${source.pluginName ?? '?'}`;
  if (source.sessionId) return `${source.type}:${source.sessionId.slice(0, 8)}…`;
  return source.type;
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span
      className={`shrink-0 rounded border px-1.5 py-px text-xs font-medium ${statusColor(status)}`}
    >
      {status}
    </span>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-text-tertiary">
        {title}
      </h3>
      {children}
    </section>
  );
}

function KV({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 text-xs">
      <span className="shrink-0 text-text-tertiary">{label}</span>
      <span className="min-w-0 text-right text-text-primary">{children}</span>
    </div>
  );
}

function MiniSwitch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={checked ? 'Click to disable' : 'Click to enable'}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex w-8 h-[18px] shrink-0 rounded-full transition-colors ${
        checked ? 'bg-accent' : 'bg-bg-hover'
      }`}
    >
      <span
        className={`absolute top-[2px] left-[2px] h-[14px] w-[14px] rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-[14px]' : 'translate-x-0'
        }`}
      />
    </button>
  );
}

function scheduleKindLabel(kind: string): string {
  switch (kind) {
    case 'once':
      return 'Once';
    case 'interval':
      return 'Interval';
    case 'cron':
      return 'Cron';
    default:
      return kind;
  }
}

function RunRow({ run, onEditNotification }: { run: JobRunRecord; onEditNotification?: () => void }) {
  const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const show = (value: unknown) => value == null || value === '' ? 'Not available' : String(value);
  const delivery = record(run.deliveryRuntime);
  const steps = record(delivery.steps);
  const result = run.result;
  const [output, setOutput] = useState<string | null>(null);
  const [outputError, setOutputError] = useState('');
  const [loadingOutput, setLoadingOutput] = useState(false);
  const loadOutput = async () => {
    if (!run.run_id) return;
    setLoadingOutput(true); setOutputError('');
    try {
      const refs = await fetchRunLogReferences(run.run_id);
      if (!refs.length) throw new Error('No log is available for this Run.');
      const parts = await Promise.all(refs.map(ref => fetchRunLogText(run.run_id!, ref.attemptId)));
      setOutput(parts.join('\n'));
    } catch (error) { setOutputError(error instanceof Error ? error.message : 'Log unavailable'); }
    finally { setLoadingOutput(false); }
  };
  const hasDetails = result != null || !!run.log_path || run.exit_code != null;
  return (
    <div className="flex flex-col gap-1 rounded border border-border-default bg-bg-primary px-2 py-1.5 text-[11px]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-mono text-text-tertiary">{formatDateTime(run.fire_at ?? null)}</span>
          {run.error && <span className="truncate text-danger">{run.error}</span>}
        </div>
        <StatusBadge status={run.status ?? 'unknown'} />
      </div>
      {run.run_id && <button type="button" aria-label={`View output for run ${run.run_id}`} disabled={loadingOutput} onClick={() => void loadOutput()} className="self-start text-accent">{loadingOutput ? 'Loading output…' : 'View output'}</button>}
      {outputError && <p role="alert">{outputError}</p>}
      {output !== null && <pre aria-label={`Run output for ${run.run_id}`} className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-bg-tertiary p-2">{output}</pre>}
      {Object.keys(steps).length > 0 && <section aria-label={`Delivery receipts ${run.run_id}`} className="mt-2 space-y-2 rounded border border-border-default p-2">
        <h4 className="font-semibold">Delivery</h4>
        {Object.entries(steps).map(([id, raw]) => { const step = record(raw); return <div key={id} className="rounded bg-bg-secondary p-2">
          <p>Step: {id} · Status: {show(step.status)}</p><p>Targets: {Array.isArray(step.effectiveTargets) && step.effectiveTargets.length ? step.effectiveTargets.map(show).join(', ') : show(step.targetRef ?? step.targetSessionId)}</p>
          {Array.isArray(step.children) && step.children.map((rawChild, childIndex) => { const child = record(rawChild); const receipt = record(child.receipt); return <p key={childIndex}>Target {show(child.targetId)} · {show(child.status ?? receipt.outcome)}</p>; })}
          {step.holdReason != null && <p>Hold reason: {show(step.holdReason)}</p>}
          {step.unknownPolicy === 'query-original' && <p>Unknown outcomes keep their original identity and must be queried before any further action.</p>}
          <details><summary>Technical details</summary><pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(step, null, 2)}</pre></details>
        </div>; })}
      </section>}
      {Array.isArray(run.notifications) && run.notifications.length > 0 && <section aria-label={`Notification receipts ${run.run_id}`} className="mt-2 space-y-2 rounded border border-border-default p-2">
        <h4 className="font-semibold">Notifications</h4>
        {run.notifications.map((raw, index) => { const notice = record(raw); const receipt = record(notice.receipt); const status = show(notice.status); return <div key={String(notice.outboxId ?? index)} className="space-y-1 rounded bg-bg-secondary p-2">
          <p>Status: {status}</p><p>Target: {show(notice.targetRef)}</p><p>Receipt: <span className="break-all font-mono">{show(notice.outboxId)}</span></p>
          {notice.runtimeOperationId != null && <p>Operation: <span className="break-all font-mono">{show(notice.runtimeOperationId)}</span></p>}
          {status === 'unknown' && <p>The outcome is unknown. Keep the original receipt and query it; do not resend automatically.</p>}
          {status === 'pending' && onEditNotification && <><p>Before reservation, change the pending notification target in the Job configuration.</p><button type="button" className="text-accent underline" onClick={onEditNotification}>Edit notification target</button></>}
          <details><summary>Technical details</summary><p>Payload digest: {show(notice.payloadDigest)}</p>{receipt.operationId != null && <p>Receipt operation: {show(receipt.operationId)}</p>}<pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all">{JSON.stringify(notice, null, 2)}</pre></details>
        </div>; })}
      </section>}
      {hasDetails && (
        <details className="text-text-tertiary">
          <summary className="cursor-pointer">Execution details</summary>
          <div className="mt-1 flex flex-col gap-1">
            {run.process_job_id && <div>Process Job: <code>{run.process_job_id}</code></div>}
            {run.exit_code != null && <div>Exit code: {run.exit_code}</div>}
            {run.log_path && <div className="break-all">Log: <code>{run.log_path}</code></div>}
            {result != null && (
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-bg-tertiary p-2 font-mono text-text-secondary">
                {typeof result === 'string' ? result : JSON.stringify(result, null, 2)}
              </pre>
            )}
          </div>
        </details>
      )}
    </div>
  );
}

export function JobDetailDrawer({
  inline = false,
  canonicalDetail,
  isActionJob = false,
  definitionStatus,
  onCanonicalChanged,
  job,
  kindLabel,
  runs,
  runsLoading,
  runsError,
  onRetryRuns,
  onLoadMoreRuns,
  onClose,
  onRunNow,
  onTogglePaused,
  onDelete,
  onCancel,
  cancelling,
  onChangeTarget,
  onEdit,
  onToggleEntryEnabled,
  onRetry,
  onConfirmRecovery,
}: {
  inline?: boolean;
  canonicalDetail?: CanonicalJobDetails | null;
  isActionJob?: boolean;
  definitionStatus?: 'idle' | 'loading' | 'ready' | 'error';
  onCanonicalChanged?: () => void | Promise<void>;
  job: Job;
  kindLabel: string;
  runs: JobRunRecord[];
  runsLoading: boolean;
  runsError?: boolean;
  onRetryRuns?: () => void;
  onLoadMoreRuns: () => void;
  onClose: () => void;
  onRunNow: () => void;
  onTogglePaused: () => void;
  onDelete: () => void;
  onCancel?: () => void;
  cancelling?: boolean;
  onChangeTarget: () => void;
  onEdit: () => void;
  onToggleEntryEnabled: (entryId: string) => void;
  onRetry?: () => void;
  onConfirmRecovery?: () => void;
}) {
  const [deliveryExpanded, setDeliveryExpanded] = useState(false);
  const [showRunOperations, setShowRunOperations] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  const backlog = job.undeliveredFires ?? [];
  const isUndeliverable = job.lastStatus === 'undeliverable' || backlog.length > 0;
  const isScheduledTask = job.kind === 'scheduled-task';
  const hasTarget = !!job.target.sessionId;
  const canRunNow = job.action?.api === 'shell'
    || Boolean(job.unified && !job.unified.compatibility && job.enabled)
    || job.action?.api === 'resume_legal_running'
    || job.action?.api === 'send_qq'
    || hasTarget;
  const terminalMessage = (
    (job.kind === 'session-message' || job.kind === 'session-broadcast')
    && ['completed', 'failed', 'cancelled'].includes(job.status)
  );
  const legacyReadOnly = Boolean(job.retirementStatus || job.unified?.compatibility);
  const canChangeTarget = !legacyReadOnly && !isActionJob && ((job.kind === 'scheduled-task'
    && job.action?.api !== 'resume_legal_running'
    && job.action?.api !== 'send_qq')
    || (job.kind === 'session-message' && !terminalMessage)
    || job.kind === 'background-process');
  const canEdit = !legacyReadOnly && !terminalMessage;
  const schedule = scheduleEntries(job.schedule);
  const legacyScheduleText = !Array.isArray(job.schedule) && job.schedule != null
    ? typeof job.schedule === 'string' ? job.schedule : JSON.stringify(job.schedule)
    : null;

  const logPath = job.logPath ?? job.lastDelivery?.logPath ?? null;
  const copyLogPath = async () => {
    try {
      await navigator.clipboard.writeText(logPath ?? '');
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable — ignore
    }
  };

  const delivery = job.lastDelivery;

  return (
    <>
      {/* Backdrop */}
      {!inline && <div className="fixed inset-0 z-40 bg-black/50" onClick={onClose} />}

      {/* Drawer panel */}
      <aside
        role={inline ? 'region' : 'dialog'}
        aria-modal={inline ? undefined : true}
        aria-label="Job detail"
        className={inline
          ? 'flex w-full flex-col rounded-lg border border-border-default bg-bg-secondary shadow-sm'
          : 'fixed inset-y-0 right-0 z-50 flex w-full md:max-w-[28rem] flex-col border-l border-border-default bg-bg-secondary shadow-xl'}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-border-default px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="min-w-0 break-words text-lg font-semibold text-text-primary">
              {job.name}
            </h2>
            {job.label && <span title={job.label} className="min-w-0 max-w-[35%] truncate rounded border border-accent/50 bg-accent/10 px-1.5 py-px text-[11px] font-medium text-accent">{job.label}</span>}
            <StatusBadge status={job.status} />
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            title="Close"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded border border-border-default bg-bg-tertiary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
          >
            <X size={14} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4">
          <div className="flex flex-col gap-4">
            {/* Undeliverable banner */}
            {isUndeliverable && (
              <div className="rounded border border-warning/50 bg-warning/10 px-2.5 py-2 text-[11px] text-warning">
                target missing — switch target to deliver {backlog.length} backlogged fire(s)
              </div>
            )}

            {/* Action group */}
            <div className="flex flex-wrap items-center gap-1.5">
              {job.status === 'failed' && onRetry && <button className="rounded border border-warning/50 px-2 py-1 text-xs text-warning" onClick={onRetry}>Confirm failed Run retry</button>}
              {['unknown','uncertain'].includes(job.status) && onConfirmRecovery && <button className="rounded border border-warning/50 px-2 py-1 text-xs text-warning" onClick={onConfirmRecovery}>Confirm uncertain Run recovery</button>}
              {isActionJob && ['draft', 'disabled', 'enabled', 'paused'].includes(canonicalDetail?.job.state ?? '') && canonicalDetail && onCanonicalChanged && <CanonicalJobEnable item={canonicalDetail.job} onChanged={onCanonicalChanged} />}
              {(!legacyReadOnly || job.kind === 'background-process' && job.ccSwitchWatcher?.cancel === true) && onCancel && (job.kind !== 'scheduled-task' || job.unified && !job.unified.compatibility) && ['pending', 'scheduled', 'starting', 'running', 'restarting'].includes(job.status) && <button type="button" onClick={onCancel} disabled={cancelling} className="rounded border border-warning/50 px-2 py-1 text-xs text-warning disabled:opacity-50">{cancelling ? 'Cancelling…' : 'Cancel job'}</button>}
              {(isScheduledTask || isActionJob) && !legacyReadOnly && (
                <Button
                  type="button"
                  variant="primary"
                  onClick={onRunNow}
                  disabled={isActionJob ? canonicalDetail?.job.state !== 'enabled' : !canRunNow}
                  title={isActionJob ? (canonicalDetail?.job.state === 'enabled' ? undefined : 'Enable the Job before running it') : canRunNow ? undefined : 'No target available for dispatch'}
                >
                  <Play size={12} />
                  Run now
                </Button>
              )}
              {isScheduledTask && !isActionJob && !legacyReadOnly && (
                <button
                  type="button"
                  onClick={onTogglePaused}
                  className="inline-flex items-center gap-1 rounded border border-border-default bg-bg-tertiary px-2 py-1 text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                >
                  {job.paused ? <Play size={12} /> : <Pause size={12} />}
                  {job.paused ? 'Resume' : 'Pause'}
                </button>
              )}
              {canChangeTarget && (
                <button
                  type="button"
                  onClick={onChangeTarget}
                  className="inline-flex items-center gap-1 rounded border border-border-default bg-bg-tertiary px-2 py-1 text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                >
                  <Target size={12} />
                  Change target
                </button>
              )}
              {canEdit && (
                <button
                  type="button"
                  onClick={onEdit}
                  disabled={definitionStatus === 'loading' || definitionStatus === 'error'}
                  title={definitionStatus === 'error' ? 'Job definition unavailable; refresh before editing.' : undefined}
                  className="inline-flex items-center gap-1 rounded border border-border-default bg-bg-tertiary px-2 py-1 text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                >
                  <Pencil size={12} />
                  Edit
                </button>
              )}
              {!legacyReadOnly && (
                <Button type="button" variant="ghost" className="!text-danger" onClick={onDelete}>
                  <Trash2 size={14} /> Delete
                </Button>
              )}
            </div>

            {definitionStatus === 'error' && !legacyReadOnly && <p role="alert">Job definition unavailable. Refresh before editing.</p>}
            {legacyReadOnly && <LegacyJobDetails job={job} />}
            {job.unified && !job.unified.compatibility && <Section title="Unified execution">
              <KV label="Action reference">{job.unified.config.actionId}</KV>
              <KV label="Configuration revision">{job.configRevision ?? 'legacy adapter'}</KV>
              <KV label="Snapshot cleanup">{job.snapshotCleanup ?? 'none'}</KV>
              {job.templateId && <KV label="Template origin">{job.templateId} · revision {job.templateRevision}</KV>}
              {job.integrity?.status === 'incomplete' && <p role="alert" className="text-danger text-xs break-words">Incomplete: {job.integrity.issues.map((issue) => `${issue.actionId} at ${issue.position}: ${issue.error}`).join('; ')}</p>}
              {job.integrity?.approvalRequired && <p role="alert" className="text-warning text-xs">Reference repair requires user confirmation; execution is disabled.</p>}
              <KV label="Trigger">{job.unified.config.trigger?.kind ?? 'schedule'}</KV>
              <KV label="Completion">{job.unified.config.completion?.kind ?? 'ordinary'}</KV>
              <KV label="Recovery">{job.unified.config.recovery?.enabled ? 'enabled' : 'off'}</KV>
              <KV label="Overlap">{job.unified.config.overlap?.mode ?? 'forbid'} · limit {job.unified.config.overlap?.parallelLimit ?? 3}</KV>
              {job.attempts?.map((attempt) => <div key={attempt.id} className="rounded border border-border-default p-2 text-xs break-all">Run {attempt.runId}<br />Attempt {attempt.count}: <StatusBadge status={attempt.status} />{attempt.sideEffectUncertainty && <p>Side effect uncertain; automatic replay blocked.</p>}</div>)}
            </Section>}
            {/* 1. Overview */}
            <Section title="Overview">
              {job.description && (
                <div className="text-xs text-text-secondary">{job.description}</div>
              )}
              <div className="flex flex-col gap-1 rounded border border-border-default bg-bg-primary p-2.5">
                <KV label="Kind">{kindLabel}</KV>
                <KV label="Source">{sourceSummary(job.source)}</KV>
                <KV label="Target">
                  <span className="font-mono">
                    {job.action?.api === 'resume_legal_running'
                      ? 'dynamic: Illegal Sessions pending recovery without a live Worker'
                      : job.action?.api === 'send_qq'
                      ? `QQ ${job.action.args.targetType} ${job.action.args.targetId} · ${job.action.args.botUin
                        ? `bot ${job.action.args.botUin}` : 'default bot'}`
                      : job.target.sessionIds?.length
                      ? job.target.sessionIds.join(', ')
                      : job.target.sessionId ?? 'no target'}
                  </span>
                </KV>
                <KV label={legacyReadOnly ? 'Legacy execution count' : 'Run count'}>{job.runCount ?? 0}</KV>
                {job.ccQuotaMonitor && <KV label="Enabled">{job.enabled ? 'Yes' : 'No'}</KV>}
                <KV label="Created">{formatDateTime(job.createdAt)}</KV>
                <KV label="Updated">{formatDateTime(job.updatedAt)}</KV>
                {job.paused && <KV label="Paused">Yes</KV>}
                {job.maxRuns != null && <KV label="Max runs">{job.maxRuns}</KV>}
                {isScheduledTask && job.misfirePolicy && (
                  <KV label="Default missed-fire policy">{job.misfirePolicy}</KV>
                )}
              </div>
            </Section>

            {canonicalDetail && <CanonicalExecutionDetails detail={canonicalDetail} />}
            {!isActionJob && (isScheduledTask || job.kind === 'background-process') && (
              <Section title="Execution">
                <div className="flex flex-col gap-1 rounded border border-border-default bg-bg-primary p-2.5 text-xs">
                  {job.action?.api === 'resume_legal_running' ? (
                    <>
                      <KV label="Mode">Recover Illegal Sessions without a live Worker</KV>
                      <div className="text-[11px] text-text-tertiary">
                        Each fire rescans Illegal Sessions and queues the configured wake message first, releasing only its Illegal lock.
                      </div>
                      <div className="text-[11px] text-text-tertiary">Message</div>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-bg-tertiary p-2 text-text-secondary">
                        Configured in Settings → Behavior → Wake message
                      </pre>
                    </>
                  ) : job.kind !== 'background-process' && (job.action?.api === 'shell' || job.shellCommand) ? (
                    <>
                      <KV label="Mode">Pan server shell</KV>
                      <div className="text-[11px] text-text-tertiary">
                        Runs under the Pan service account. The command is not sent to a Session.
                      </div>
                      <div className="text-[11px] text-text-tertiary">Command</div>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-bg-tertiary p-2 font-mono text-text-secondary">
                        {job.action?.api === 'shell' ? job.action.args.command : job.shellCommand}
                      </pre>
                      <KV label="Working directory">
                        <code className="break-all">
                          {job.action?.api === 'shell' ? job.action.args.cwd : job.cwd ?? '—'}
                        </code>
                      </KV>
                    </>
                  ) : job.kind === 'background-process' ? (
                    <>
                      <KV label="Mode">Immediate argv process (no shell)</KV>
                      <KV label="Label">{job.label || '—'}</KV>
                      <div className="text-[11px] text-text-tertiary">argv</div>
                      <pre className="overflow-auto whitespace-pre-wrap break-words rounded bg-bg-tertiary p-2 font-mono text-text-secondary">
                        {JSON.stringify(job.argv ?? [])}
                      </pre>
                      <KV label="Working directory"><code className="break-all">{job.cwd ?? '—'}</code></KV>
                      <KV label="Window">{job.hideWindow == null ? '—' : job.hideWindow ? 'Hidden' : 'Visible'}</KV>
                    </>
                  ) : (
                    <>
                      <KV label="Mode">
                        {job.action?.api === 'send_session'
                          ? 'Session message'
                          : job.action?.api === 'send_qq'
                          ? 'Scheduled QQ text message'
                          : 'Assign task to Session'}
                      </KV>
                      <div className="text-[11px] text-text-tertiary">Text</div>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-bg-tertiary p-2 text-text-secondary">
                        {job.text ?? ''}
                      </pre>
                    </>
                  )}
                </div>
              </Section>
            )}

            {/* 2. Schedule entries */}
            {(schedule.length > 0 || legacyScheduleText) && (
              <Section title="Schedule">
                {schedule.length === 0 ? (
                    <pre className="overflow-x-auto whitespace-pre-wrap rounded border border-border-default bg-bg-primary p-2.5 text-[11px] text-text-secondary">
                      {legacyScheduleText}
                    </pre>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {schedule.map((e, index) => (
                      <div
                        key={e.id ?? index}
                        className="flex flex-col gap-1 rounded border border-border-default bg-bg-primary p-2.5 text-[11px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="font-mono text-text-secondary">
                              {scheduleKindLabel(e.kind)}
                            </span>
                            <span className="font-mono text-text-tertiary">{e.id}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span
                              className={`text-xs font-medium ${
                                e.enabled ? 'text-success' : 'text-text-tertiary'
                              }`}
                            >
                              {e.enabled ? 'enabled' : 'disabled'}
                            </span>
                            {isScheduledTask && e.id && (
                              <MiniSwitch
                                label={`Schedule entry ${e.id} enabled`}
                                checked={e.enabled}
                                onChange={() => onToggleEntryEnabled(e.id)}
                              />
                            )}
                          </div>
                        </div>
                        <div className="flex flex-col gap-0.5 text-text-secondary">
                          {e.kind === 'cron' && <span className="font-mono">{e.cron ?? '—'}</span>}
                          {e.kind === 'interval' && (
                            <span>every {formatDuration(e.intervalSec ?? e.interval_sec ?? 0)}</span>
                          )}
                          {e.kind === 'once' && <span>{formatDateTime(e.at ?? null)}</span>}
                          {e.timezone && <span className="text-text-tertiary">tz {e.timezone}</span>}
                          <span className="text-text-tertiary">misfire {e.misfirePolicy}</span>
                          {e.graceSec != null && (
                            <span className="text-text-tertiary">grace {e.graceSec}s</span>
                          )}
                          <span className="text-text-tertiary">
                            next {formatDateTime(e.nextFireAt ?? null)}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </Section>
            )}

            {/* 3. Last result */}
            {(delivery || job.lastError || job.lastStatus) && (
              <Section title="Last result">
                {delivery ? (
                  <div className="flex flex-col gap-1.5 rounded border border-border-default bg-bg-primary p-2.5">
                    <div className="flex items-center gap-2">
                      <StatusBadge status={delivery.status} />
                      {delivery.status === 'partial' && (
                        <button
                          type="button"
                          onClick={() => setDeliveryExpanded((v) => !v)}
                          className="text-[11px] text-accent hover:underline"
                        >
                          {deliveryExpanded ? 'Hide details' : 'Show results/errors'}
                        </button>
                      )}
                    </div>
                    {deliveryExpanded && (
                      <div className="flex flex-col gap-1 text-[11px]">
                        {(delivery.results ?? []).map((r, i) => (
                          <pre
                            key={`r${i}`}
                            className="overflow-x-auto whitespace-pre-wrap rounded bg-bg-tertiary px-2 py-1 font-mono text-text-secondary"
                          >
                            {JSON.stringify(r)}
                          </pre>
                        ))}
                        {(delivery.errors ?? []).map((r, i) => (
                          <pre
                            key={`e${i}`}
                            className="overflow-x-auto whitespace-pre-wrap rounded bg-bg-tertiary px-2 py-1 font-mono text-danger"
                          >
                            {JSON.stringify(r)}
                          </pre>
                        ))}
                      </div>
                    )}
                    {delivery.processJobId && (
                      <KV label="Process Job">{delivery.processJobId}</KV>
                    )}
                    {delivery.exitCode != null && <KV label="Exit code">{delivery.exitCode}</KV>}
                    {delivery.error && (
                      <div className="rounded bg-danger/10 px-2 py-1 text-[11px] text-danger">
                        {delivery.error}
                      </div>
                    )}
                    {delivery.output && (
                      <div className="flex flex-col gap-1">
                        <span className="text-[11px] text-text-tertiary">Output (tail)</span>
                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded bg-bg-tertiary p-2 font-mono text-[11px] text-text-secondary">
                          {delivery.output}
                        </pre>
                      </div>
                    )}
                  </div>
                ) : job.lastError ? (
                  <div className="rounded border border-danger/50 bg-danger/10 px-2.5 py-2 text-xs text-danger">
                    {job.lastError}
                  </div>
                ) : job.lastStatus ? (
                  <div className="flex items-center gap-2">
                    <StatusBadge status={job.lastStatus} />
                  </div>
                ) : null}
              </Section>
            )}

            {/* 4. Runs history */}
            <Section title={legacyReadOnly ? 'Legacy execution history' : 'Runs'}>
              {isActionJob && canonicalDetail && <div className="mb-3">
                {!showRunOperations ? <button type="button" className="rounded border border-border-default px-2 py-1 text-xs" onClick={() => setShowRunOperations(true)}>Manage Run operations</button> : <RunList job={canonicalDetail.job} onClose={() => setShowRunOperations(false)} />}
              </div>}
              {runsError ? (
                <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-danger">
                  Could not load run history.
                  <Button size="sm" onClick={onRetryRuns}>Retry</Button>
                </div>
              ) : runs.length === 0 ? (
                <div className="text-xs text-text-tertiary">
                  {runsLoading ? 'Loading runs…' : 'No runs yet.'}
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {runs.map((r, i) => (
                    <RunRow key={r.run_id ?? `${r.fire_at}-${i}`} run={r} onEditNotification={isActionJob && canEdit && Boolean((canonicalDetail?.job.notification as { runtime?: unknown } | undefined)?.runtime) ? onEdit : undefined} />
                  ))}
                  <button
                    type="button"
                    onClick={onLoadMoreRuns}
                    disabled={runsLoading}
                    className="rounded border border-border-default bg-bg-tertiary px-2 py-1 text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
                  >
                    {runsLoading ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              )}
            </Section>

            {/* 5. Backlog */}
            {backlog.length > 0 && (
              <Section title="Backlog">
                <div className="flex flex-col gap-1.5 rounded border border-warning/50 bg-warning/10 p-2.5">
                  <div className="text-xs font-medium text-warning">
                    {backlog.length} fire(s) backlogged — target missing
                  </div>
                  {backlog.map((note, i) => (
                    <div
                      key={`${note.entryId ?? 'e'}-${note.fireAt ?? i}`}
                      className="flex items-center justify-between gap-2 rounded border border-border-default bg-bg-primary px-2 py-1 text-[11px]"
                    >
                      <span className="font-mono text-text-tertiary">
                        {formatDateTime(note.fireAt ?? null)}
                      </span>
                      {note.entryId && (
                        <span className="font-mono text-text-tertiary">{note.entryId}</span>
                      )}
                      {note.error && <span className="truncate text-danger">{note.error}</span>}
                    </div>
                  ))}
                </div>
              </Section>
            )}

            {/* 6. Log */}
            {logPath && (
              <Section title="Log">
                <div className="flex items-center gap-2 rounded border border-border-default bg-bg-primary p-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-secondary">
                    {logPath}
                  </code>
                  <button
                    type="button"
                    onClick={copyLogPath}
                    aria-label="Copy log path"
                    title="Copy log path"
                    className="shrink-0 rounded border border-border-default bg-bg-tertiary p-1 text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                  >
                    {copied ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>
              </Section>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
