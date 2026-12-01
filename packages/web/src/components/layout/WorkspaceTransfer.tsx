import { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { Modal } from '@/components/ui/Modal';
import type { Workspace } from '@/types';
import type { WorkspaceTransferChoices, WorkspaceTransferIssue } from '@/services/api';
import {
  useWorkspaceTransfer, openWorkspaceTransfer, resetWorkspaceTransfer,
  updateTransferChoices, readWorkspacePackage, checkWorkspacePackage,
  exportSelectedWorkspace, commitWorkspaceTransfer, transferLocked,
} from './workspaceTransferState';

const button = 'rounded-md border border-border-default bg-bg-tertiary px-3 py-2 text-xs text-text-primary hover:bg-bg-hover disabled:opacity-50 disabled:cursor-not-allowed';
const input = 'w-full min-w-0 rounded-md border border-border-default bg-bg-primary px-2 py-2 text-xs text-text-primary';

// A page-owned host survives mobile drawer unmounts. The rail only opens it;
// the running transfer and its receipt must not depend on a navigation surface.
let host: HTMLElement | undefined;
export function showWorkspaceTransfer(workspace: Workspace) {
  if (!host) {
    host = document.createElement('div');
    host.dataset.workspaceTransferHost = '';
    document.body.appendChild(host);
    createRoot(host).render(<WorkspaceTransfer />);
  }
  openWorkspaceTransfer(workspace);
}

function Issues({ issues }: { issues?: WorkspaceTransferIssue[] }) {
  if (!issues?.length) return null;
  return <ul className="space-y-2 text-xs">
    {issues.map((issue, i) => <li key={i} className="break-words rounded-md border border-border-default p-2">
      <span className={issue.resolved ? 'text-success' : 'text-warning'}>{issue.resolved ? '已处理' : '需处理'} · {issue.code}</span>
      <p className="mt-1 text-text-primary">{issue.message}</p>
      <p className="mt-1 break-all text-text-tertiary">{issue.path}</p>
      <details className="mt-1"><summary className="cursor-pointer text-text-secondary">问题详情</summary><pre className="whitespace-pre-wrap break-all">{JSON.stringify(issue, null, 2)}</pre></details>
    </li>)}
  </ul>;
}

// This reads IDs only for controls tied to the backend's documented issue
// paths. Validation and every import decision remain on the server.
function packageRows(pkg: unknown): { workspace?: { name?: string }; sessions?: { id: string; name: string; plugin_bindings?: { plugin_id: string }[] }[] } {
  return pkg && typeof pkg === 'object' ? pkg as ReturnType<typeof packageRows> : {};
}

function dependencyKey(issue: WorkspaceTransferIssue, pkg: unknown): string | null {
  const match = /^\$\.sessions\[(\d+)\]\.(model|session_template|plugin_bindings)(?:\[(\d+)\])?$/.exec(issue.path);
  if (!match || !['model_unavailable', 'template_unavailable', 'plugin_unavailable'].includes(issue.code)) return null;
  const row = packageRows(pkg).sessions?.[Number(match[1])];
  if (!row || typeof row.id !== 'string') return null;
  if (match[2] === 'plugin_bindings') {
    const plugin = row.plugin_bindings?.[Number(match[3])]?.plugin_id;
    return typeof plugin === 'string' ? `${row.id}:plugin:${plugin}` : null;
  }
  return `${row.id}:${match[2] === 'model' ? 'model' : 'template'}`;
}

export function WorkspaceTransfer() {
  const s = useWorkspaceTransfer();
  const content = useRef<HTMLDivElement>(null);
  const locked = transferLocked(s.phase);
  const close = () => useWorkspaceTransfer.setState({ open: false });
  useEffect(() => {
    if (!s.open) return;
    const previous = document.activeElement as HTMLElement | null;
    content.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [s.open]);
  if (!s.anchor) return null;
  const issues = s.preview?.issues ?? s.result?.issues;
  const rows = packageRows(s.pkg);
  const canChoose = !!s.preview?.plan || s.choices.conflict !== undefined;
  const change = (choices: WorkspaceTransferChoices) => updateTransferChoices(choices);
  return <>
    {!s.open && <button type="button" onClick={() => useWorkspaceTransfer.setState({ open: true })}
      className={`fixed bottom-4 left-4 z-50 max-w-[calc(100vw-2rem)] shadow-panel ${button}`}>
      工作区迁移：{s.phase === 'committing' ? '正在导入…' : s.phase === 'unknown' ? '结果待确认' : s.phase === 'done' ? '已完成 · 查看结果' : '查看进度'}
    </button>}
    <Modal open={s.open} onClose={close} title="工作区导入 / 导出" size="lg">
      <div ref={content} tabIndex={-1} className="space-y-4 outline-none" onKeyDown={(e) => {
        if (e.key !== 'Tab') return;
        const dialog = content.current?.closest('[role="dialog"]');
        const controls = dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [tabindex="0"]');
        if (!controls?.length) return;
        const first = controls[0], last = controls[controls.length - 1];
        if (!first || !last) return;
        if (e.shiftKey && (document.activeElement === first || document.activeElement === content.current)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }}>
        <p className="text-xs leading-relaxed text-text-secondary">迁移单位为整个工作区的元数据（含会话配置及关系），不包含聊天记录、凭据或工作目录文件。需要管理员登录；服务器会核验权限。</p>
        <div className="flex flex-wrap gap-2">
          <button className={button} disabled={locked || s.phase === 'done'} aria-pressed={s.mode === 'export'} onClick={() => useWorkspaceTransfer.setState({ mode: 'export', preview: null, result: null, error: '' })}>导出 JSON</button>
          <button className={button} disabled={locked || s.phase === 'done'} aria-pressed={s.mode === 'import'} onClick={() => useWorkspaceTransfer.setState({ mode: 'import', result: null, error: '' })}>导入 JSON</button>
        </div>
        {s.mode === 'export' ? <div className="space-y-3">
          <p className="break-all text-sm text-text-primary">导出工作区：{s.anchor.name}</p>
          <label className="flex items-start gap-2 text-xs text-text-secondary"><input type="checkbox" disabled={locked || s.phase === 'done'} checked={s.omitExport} onChange={(e) => useWorkspaceTransfer.setState({ omitExport: e.target.checked })} />明确省略包外引用（仅在服务器允许时）</label>
          <button className={button} disabled={locked || s.phase === 'done'} onClick={() => void exportSelectedWorkspace()}>下载工作区 JSON</button>
        </div> : <div className="space-y-4">
          <p className="text-xs text-text-secondary">目标由 JSON 包和下方选择决定，不会自动导入到菜单所在工作区「{s.anchor.name}」。</p>
          <label className="block space-y-2 text-xs text-text-primary">选择工作区 JSON 包
            <input className={input} type="file" accept=".json,application/json" disabled={locked || s.phase === 'done'} onChange={(e) => { const file = e.target.files?.[0]; if (file) void readWorkspacePackage(file); e.target.value = ''; }} />
          </label>
          {s.filename && <p className="break-all text-xs text-text-secondary">{s.filename}</p>}
          {s.pkg !== undefined && <>
            <fieldset disabled={locked || s.phase === 'done'} className="space-y-3">
              {canChoose && <label className="block space-y-1 text-xs text-text-secondary">冲突处理
                <select className={input} value={s.choices.conflict ?? 'preserve'} onChange={(e) => { const { names: _names, ...rest } = s.choices; change({ ...rest, conflict: e.target.value as WorkspaceTransferChoices['conflict'] }); }}>
                  <option value="preserve">保留现有对象（默认）</option><option value="overwrite">覆盖整个工作区（服务器核验相同成员）</option><option value="new_ids">使用新 ID 导入</option><option value="cancel">取消导入</option>
                </select>
              </label>}
              {s.choices.conflict === 'new_ids' && <div className="space-y-2">
                <p className="text-xs text-text-secondary">名称默认沿用包内值；重名时请明确修改。</p>
                <label className="block text-xs text-text-secondary">工作区名称<input className={input} value={s.choices.names?.workspace ?? rows.workspace?.name ?? ''} onChange={(e) => change({ ...s.choices, names: { ...s.choices.names, workspace: e.target.value } })} /></label>
                {Array.isArray(rows.sessions) && rows.sessions.map((row) => <label key={row.id} className="block break-all text-xs text-text-secondary">会话名称 · {row.id}<input className={input} value={s.choices.names?.sessions?.[row.id] ?? row.name} onChange={(e) => change({ ...s.choices, names: { ...s.choices.names, sessions: { ...s.choices.names?.sessions, [row.id]: e.target.value } } })} /></label>)}
              </div>}
              {issues?.some((i) => i.code === 'external_reference') && <label className="flex items-start gap-2 text-xs text-text-secondary"><input type="checkbox" checked={s.choices.omitExternalReferences ?? false} onChange={(e) => change({ ...s.choices, omitExternalReferences: e.target.checked })} />明确省略包外订阅引用（其他外部关系仍由服务器核验）</label>}
              {issues?.map((issue, i) => { const key = dependencyKey(issue, s.pkg); return key && <label key={i} className="block break-all text-xs text-text-secondary">依赖处理 · {key}<select className={input} value={s.choices.dependencies?.[key] ?? ''} onChange={(e) => { const dependencies = { ...s.choices.dependencies }; if (e.target.value) dependencies[key] = e.target.value as 'disable' | 'remove'; else delete dependencies[key]; change({ ...s.choices, dependencies }); }}><option value="">不处理（默认，保持阻塞）</option><option value="disable">禁用</option><option value="remove">移除</option></select></label>; })}
            </fieldset>
            <button className={button} disabled={locked || s.phase === 'done'} onClick={() => void checkWorkspacePackage()}>重新预检</button>
          </>}
          {s.preview && <section className="space-y-3" aria-label="预检结果">
            <p role="status" className="text-sm text-text-primary">{!s.reviewed ? '选择已更改，请重新预检；下方为上次预检结果。' : s.preview.preflightReady ? '预检通过，请核对计划后确认导入。' : '预检未通过，请处理问题后重新预检。'}</p>
            <Issues issues={s.preview.issues} />
            {s.preview.plan && <details open><summary className="cursor-pointer text-xs text-text-secondary">导入计划（服务端）</summary><pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-bg-primary p-3 text-xs text-text-primary">{JSON.stringify(s.preview.plan, null, 2)}</pre></details>}
            {!!s.preview.coordinationIssues?.length && <details><summary className="cursor-pointer text-xs text-text-secondary">只读预检的协调限制（提交时重新核验）</summary><Issues issues={s.preview.coordinationIssues} /></details>}
          </section>}
          {s.preview?.preflightReady && <p className="text-xs text-text-secondary">确认后将按以上计划导入整个工作区。提交前服务器会重新核验；状态变化可能要求重新预检。</p>}
          <button className={`${button} border-accent text-accent`} disabled={locked || s.phase === 'done' || !s.reviewed || !s.preview?.ok || !s.preview.preflightReady || !s.preview.plan?.packageDigest} onClick={() => void commitWorkspaceTransfer()}>确认导入工作区</button>
        </div>}
        {s.error && <p role="alert" className="break-words text-xs text-danger">{s.error}</p>}
        {s.result && <section className="space-y-2" aria-label="迁移结果"><p role="status" className="break-all text-sm text-text-primary">{s.result.ok ? s.mode === 'export' ? '工作区 JSON 已导出。' : `导入已完成：${s.result.status ?? ''} ${s.result.workspaceId ?? ''}` : '操作未完成。'}</p><Issues issues={s.result.issues ?? s.result.preflight?.issues} /></section>}
        {s.phase === 'committing' && <p role="status" className="text-xs text-text-secondary">正在导入。可以关闭此窗口，继续其他操作；通过页面状态入口查看结果。</p>}
        {['reading', 'exporting', 'checking'].includes(s.phase) && <p role="status" className="text-xs text-text-secondary">正在{ s.phase === 'checking' ? '预检' : s.phase === 'reading' ? '读取 JSON' : '导出' }…</p>}
        {s.request && <p className="break-all text-xs text-text-tertiary">操作编号：{s.request.operationId}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {s.phase === 'unknown' && <button className={button} onClick={() => void commitWorkspaceTransfer()}>重试原操作并核对结果</button>}
          {s.phase === 'done' && <button className={button} onClick={resetWorkspaceTransfer}>开始另一项迁移</button>}
          <button className={button} onClick={close}>关闭</button>
        </div>
      </div>
    </Modal>
  </>;
}
