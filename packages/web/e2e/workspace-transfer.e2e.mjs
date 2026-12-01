/* global process, console, localStorage */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';

const base = process.env.PAN_E2E_BASE_URL;
const runtime = process.env.PAN_E2E_RUNTIME;
assert.ok(base && runtime && process.env.PAN_E2E_PASSWORD);
assert.ok(!/:8767|:8768/.test(base));
const artifacts = path.join(runtime, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({ headless: true });
const results = [];
let page;
let context;
const errors = [];
const commits = [];
const refreshes = [];
try {
  context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  // Exercise the API availability of ordinary HTTP/Tailscale entry points,
  // even though Chromium treats the owned loopback origin as secure.
  await context.addInitScript(() => {
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
  });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
  // Login through the real endpoint before opening the UI, avoiding any
  // shared-auth socket race and never injecting a frontend credential store.
  const login = await context.request.post(`${base}/api/automation/login`, {
    headers: { Origin: base }, data: { key: process.env.PAN_E2E_PASSWORD },
  });
  assert.equal(login.status(), 200);
  const identity = await (await context.request.get(`${base}/__test/transfer-identity`)).json();
  page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => {
    assert.ok(!/:8767|:8768/.test(r.url()));
    if (r.url().endsWith('/workspace-transfer/commit')) commits.push(r.postDataJSON());
    if (/\/api\/(workspaces|sessions\?summary=1)$/.test(r.url())) refreshes.push(r.url());
  });
  await page.goto(`${base}/react/`);
  await page.evaluate(() => { localStorage.setItem('pan:railExpanded', '1'); });
  await page.reload();
  assert.equal(await page.evaluate(() => typeof globalThis.crypto.randomUUID), 'undefined');
  assert.equal(await page.evaluate(() => typeof globalThis.crypto.getRandomValues), 'function');
  const dialog = page.getByRole('dialog', { name: '工作区导入 / 导出' });
  const menu = async (name, id) => {
    const row = page.getByTestId(`workspace-tab-${id}`);
    await row.hover();
    await page.getByRole('button', { name: `工作区 ${name} 菜单`, exact: true }).click();
  };
  const open = async (name, id) => {
    await menu(name, id);
    await page.getByRole('button', { name: '导入 / 导出', exact: true }).click();
    await expect(dialog).toBeVisible();
  };
  await open('Transfer Source', identity.sourceId);
  const downloadEvent = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '下载工作区 JSON' }).click();
  const download = await downloadEvent;
  const exportedPath = path.join(artifacts, 'exported-workspace.json');
  await download.saveAs(exportedPath);
  const pkg = JSON.parse(await fs.readFile(exportedPath, 'utf8'));
  assert.equal(pkg.workspace.id, identity.sourceId);
  assert.equal(pkg.sessions.length, 1);
  assert.equal(pkg.sessions[0].name, 'TransferSource');
  assert.ok(!('history' in pkg.sessions[0]));
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  results.push({ name: 'export-selected-workspace-json', status: 'passed' });

  // Opening another menu exports/imports from that anchor, while the incoming
  // package remains the authority for the actual import target.
  await open('Menu Anchor', identity.anchorId);
  await expect(dialog.getByText('导出工作区：Menu Anchor')).toBeVisible();
  await dialog.getByRole('button', { name: '导入 JSON', exact: true }).click();
  const upload = dialog.locator('input[type=file]');
  await upload.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{') });
  await expect(dialog.getByRole('alert')).toContainText('无法读取 JSON');
  assert.equal(commits.length, 0);
  await upload.setInputFiles({ name: 'blocked.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await expect(dialog.getByText('预检未通过，请处理问题后重新预检。')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '确认导入工作区' })).toBeDisabled();
  assert.equal(commits.length, 0);
  await page.screenshot({ path: path.join(artifacts, 'blocked-preflight.png'), fullPage: true });
  results.push({ name: 'invalid-json-and-server-blocked-preflight', status: 'passed' });

  const prepare = async (workspaceName, sessionName) => {
    await upload.setInputFiles(exportedPath);
    await expect(dialog.getByText('预检通过，请核对计划后确认导入。')).toBeVisible();
    await dialog.getByLabel('冲突处理').selectOption('new_ids');
    await dialog.getByLabel('工作区名称', { exact: true }).fill(workspaceName);
    await dialog.getByLabel(/^会话名称 ·/).fill(sessionName);
    await expect(dialog.getByRole('button', { name: '确认导入工作区' })).toBeDisabled();
    await dialog.getByRole('button', { name: '重新预检' }).click();
    await expect(dialog.getByText('预检通过，请核对计划后确认导入。')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '确认导入工作区' })).toBeEnabled();
    await expect(dialog.getByText(workspaceName, { exact: false }).first()).toBeVisible();
  };
  await prepare('Imported Workspace', 'ImportedSession');
  assert.equal(commits.length, 0, 'preflight must never commit implicitly');
  const beforeRefresh = refreshes.length;
  await dialog.getByRole('button', { name: '确认导入工作区' }).click();
  await expect(dialog.getByLabel('迁移结果')).toContainText('导入已完成：committed');
  assert.equal(commits.length, 1);
  assert.deepEqual(commits[0].package, pkg);
  assert.equal(commits[0].choices.names.workspace, 'Imported Workspace');
  assert.ok(commits[0].expectedDigest && /^wtx_[0-9a-f]{32}$/.test(commits[0].operationId));
  assert.ok(!('workspaceId' in commits[0]));
  await expect.poll(() => refreshes.slice(beforeRefresh).some((url) => url.endsWith('/api/workspaces'))).toBe(true);
  await expect.poll(() => refreshes.slice(beforeRefresh).some((url) => url.endsWith('/api/sessions?summary=1'))).toBe(true);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  const allWorkspaces = await (await context.request.get(`${base}/api/workspaces`)).json();
  const imported = allWorkspaces.workspaces.find((w) => w.name === 'Imported Workspace');
  assert.ok(imported && imported.id !== identity.anchorId && imported.id !== identity.sourceId);
  await page.getByTestId(`workspace-tab-${imported.id}`).click();
  await expect(page.locator('[data-session-card-id]').filter({ hasText: 'ImportedSession' })).toBeVisible();
  await page.screenshot({ path: path.join(artifacts, 'committed-and-refreshed.png'), fullPage: true });
  results.push({ name: 'explicit-commit-exact-package-choices-and-workspace-session-refresh', status: 'passed' });

  await page.getByRole('button', { name: /工作区迁移/ }).click();
  await dialog.getByRole('button', { name: '开始另一项迁移' }).click();
  await dialog.getByRole('button', { name: '导入 JSON', exact: true }).click();
  await prepare('Slow Imported Workspace', 'SlowImportedSession');
  await fs.writeFile(path.join(runtime, 'slow-commit'), '');
  await dialog.getByRole('button', { name: '确认导入工作区' }).click();
  await expect(dialog.getByRole('button', { name: '确认导入工作区' })).toBeDisabled();
  await expect.poll(async () => fs.stat(path.join(runtime, 'commit-entered')).then(() => true, () => false)).toBe(true);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.getByRole('button', { name: '工作区迁移：正在导入…', exact: true })).toBeVisible();
  await page.getByTestId(`workspace-tab-${identity.sourceId}`).click();
  await expect(page.locator('[data-session-card-id]').filter({ hasText: 'TransferSource' })).toBeVisible();
  // Read all is a real unrelated POST. Its cursor mutation does not change
  // transfer metadata or invalidate the exact preflight target fingerprint.
  await menu('Transfer Source', identity.sourceId);
  const ack = page.waitForResponse((r) => r.url().endsWith('/unread-done/ack') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Read all', exact: true }).click();
  assert.equal((await ack).status(), 200);
  assert.equal(commits.length, 2);
  await page.screenshot({ path: path.join(artifacts, 'slow-commit-unrelated-read-all.png'), fullPage: true });
  await fs.writeFile(path.join(runtime, 'commit-release'), '');
  await expect(page.getByRole('button', { name: '工作区迁移：已完成 · 查看结果', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /工作区迁移/ }).click();
  await expect(dialog.getByLabel('迁移结果')).toContainText('导入已完成：committed');
  results.push({ name: 'slow-real-commit-dismiss-navigation-unrelated-POST-and-durable-receipt', status: 'passed' });

  // Same page and transfer receipt survive responsive rail replacement.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog).toBeVisible();
  assert.ok(await dialog.evaluate((el) => el.getBoundingClientRect().right <= innerWidth && el.getBoundingClientRect().left >= 0));
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '打开侧边栏', exact: true }).click();
  await page.getByRole('button', { name: '展开工作区', exact: true }).click();
  await open('Menu Anchor', identity.anchorId);
  await expect(dialog.getByLabel('迁移结果')).toContainText('committed');
  await dialog.getByRole('button', { name: '开始另一项迁移' }).click();
  await dialog.getByRole('button', { name: '导入 JSON', exact: true }).click();
  await prepare('Mobile Imported Workspace', 'MobileImportedSession');
  await page.screenshot({ path: path.join(artifacts, 'mobile-ready.png'), fullPage: true });
  await dialog.getByRole('button', { name: '确认导入工作区' }).click();
  await expect(dialog.getByLabel('迁移结果')).toContainText('导入已完成：committed');
  await page.screenshot({ path: path.join(artifacts, 'mobile-committed.png'), fullPage: true });
  assert.equal(commits.length, 3);
  results.push({ name: '390px-menu-preflight-explicit-commit-and-responsive-receipt', status: 'passed' });
  assert.deepEqual(errors, []);
  await context.tracing.stop({ path: path.join(artifacts, 'browser-trace.zip') });
  await fs.writeFile(path.join(artifacts, 'results.json'), JSON.stringify({ results, pageErrors: errors, commits: commits.map((r) => ({ operationId: r.operationId, expectedDigest: r.expectedDigest })), refreshCount: refreshes.length }, null, 2));
  console.log(JSON.stringify(results, null, 2));
} catch (e) {
  await page?.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true }).catch(() => {});
  await context?.tracing.stop({ path: path.join(artifacts, 'failure-trace.zip') }).catch(() => {});
  await fs.writeFile(path.join(artifacts, 'failure.json'), JSON.stringify({ results, pageErrors: errors, error: String(e.stack || e) }, null, 2));
  throw e;
} finally {
  await browser.close();
}
