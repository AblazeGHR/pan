/* Real isolated HTTP/auth/Chromium. Read delays and changed synthetic display
 * values are controlled at the browser transport, never a live CLI account. */
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { fileURLToPath } from 'node:url';
import { createServer, transformWithEsbuild } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

async function runAuthenticatedCacheFixture() {
const base = process.env.PAN_TEST_BASE;
const evidence = process.env.PAN_TEST_EVIDENCE;
assert.ok(base && evidence);
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ headless: true });
const results = [];
const errors = [];
const panelUrl = `${base}/react/plugins/cc-switch-bridge/accounts`;
const actions = '**/api/plugins/cc-switch-bridge/panels/accounts/actions/';
const login = async context => {
  const response = await context.request.post(`${base}/api/automation/login`, {
    headers: { Origin: base }, data: { key: process.env.PAN_TEST_PASSWORD },
  });
  assert.equal(response.status(), 200);
};
async function hold(page, action, { fail = false, change = false } = {}) {
  let release;
  let started;
  let completed;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const finished = new Promise(resolve => { completed = resolve; });
  let count = 0;
  const url = actions + action;
  await page.route(url, async route => {
    count++;
    const response = await route.fetch();
    const json = await response.json();
    if (change) {
      if (action === 'list') json.structuredContent.providers[0].name = 'Synthetic refreshed cache';
      else json.structuredContent.ledger = { cursor: 1, pendingCount: 9, batchCount: 0, unresolvedBatches: [] };
    }
    started();
    await held;
    await route.fulfill(fail ? { status: 503, json: { detail: 'synthetic read failure' } } : { response, json });
    completed();
  });
  return { entered, release: async () => { release(); await finished; },
    count: () => count, close: async () => { await finished; await page.unroute(url); } };
}

try {
  const context = await browser.newContext();
  await login(context);
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      const section = document.querySelector('section[aria-label="Auto Rotation"], section[aria-label="CC Switch"]');
      if (!section || window.__firstPanel) return;
      const rotation = section.getAttribute('aria-label') === 'Auto Rotation';
      window.__firstPanel = { rotation, hasData: rotation ? section.textContent.includes('自动轮换：')
        : !!section.querySelector('h2[aria-label^="Synthetic"]'),
        stale: section.textContent.includes('正在显示上次成功数据') };
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  for (const rotation of [false, true]) {
    const url = panelUrl + (rotation ? '?page=auto-rotation' : '');
    const action = rotation ? 'rotation_status' : 'list';
    const refresh = () => page.getByRole('button', { name: rotation ? '刷新轮换状态' : '刷新列表', exact: true });
    const write = () => rotation ? page.getByRole('button', { name: '保存备选筛选', exact: true })
      : page.getByRole('switch').first();
    const data = () => rotation ? page.getByText('自动轮换：', { exact: false })
      : page.getByRole('heading', { name: /^Synthetic/ }).first();
    await page.goto(url);
    await expect(write()).toBeEnabled();
    const reload = await hold(page, action, { change: true });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await reload.entered;
    await expect(data()).toBeVisible();
    await expect(write()).toBeDisabled();
    await expect(page.getByText(/正在显示上次成功数据/)).toBeVisible();
    assert.deepEqual(await page.evaluate(() => window.__firstPanel), { rotation, hasData: true, stale: true });
    assert.equal(reload.count(), 1, 'one list/status read across route and mount');
    await page.screenshot({ path: path.join(evidence, `cache-${action}-reload.png`), fullPage: true });
    reload.release();
    await expect(write()).toBeEnabled();
    if (rotation) await expect(page.getByText('9', { exact: true })).toBeVisible();
    else await expect(page.getByRole('heading', { name: 'Synthetic refreshed cache', exact: true })).toBeVisible();
    await reload.close();
    const manual = await hold(page, action, { fail: true });
    await refresh().click();
    await manual.entered;
    await expect(data()).toBeVisible();
    await expect(write()).toBeDisabled();
    manual.release();
    await expect(page.getByRole('alert').filter({ hasText: 'synthetic read failure' })).toBeVisible();
    await expect(data()).toBeVisible();
    await expect(write()).toBeDisabled();
    await manual.close();
    await refresh().click();
    await expect(write()).toBeEnabled();
    // Navigation away/back uses the same display cache and still revalidates.
    await page.getByRole('button', { name: rotation ? '账号配置' : 'Auto Rotation', exact: true }).click();
    const revisit = await hold(page, action);
    await page.getByRole('button', { name: rotation ? 'Auto Rotation' : '账号配置', exact: true }).click();
    await revisit.entered;
    await expect(data()).toBeVisible();
    await expect(write()).toBeDisabled();
    revisit.release();
    await expect(write()).toBeEnabled();
    await revisit.close();
    results.push(`${action}: first panel render after reload has same-login cache; single revalidation; changed live success; manual failure retains data and blocks writes; SPA revisit`);

    const cold = await browser.newContext();
    await login(cold);
    const coldPage = await cold.newPage();
    const pending = await hold(coldPage, action);
    await coldPage.goto(url, { waitUntil: 'domcontentloaded' });
    await pending.entered;
    await expect(coldPage.getByText(/正在显示上次成功数据/)).toHaveCount(0);
    await expect(coldPage.getByText(rotation ? '正在读取…' : '正在读取账号信息…', { exact: true })).toBeVisible();
    pending.release();
    await expect(rotation ? coldPage.getByRole('button', { name: '保存备选筛选', exact: true }) : coldPage.getByRole('switch').first()).toBeEnabled();
    await cold.close();
    results.push(`${action}: cold authenticated tab has loading, no cached display`);
  }
  // Storage contains no bearer/cookie credential, revision, URLs, contacts or
  // full unresolved batches. Context is a display partition only.
  const storage = await page.evaluate(() => sessionStorage.getItem('pan.plugin-panel-display.v1'));
  assert.ok(storage);
  const envelope = JSON.parse(storage);
  assert.ok(!storage.includes('revision') && !storage.includes('generation') && !storage.includes('qqTargets'));
  for (const cookie of await context.cookies()) assert.ok(!storage.includes(cookie.value.split('.')[0]));
  const oldContext = envelope.context;
  await page.goto(panelUrl);
  await expect(page.getByRole('switch').first()).toBeEnabled();
  const late = await hold(page, 'list', { change: true });
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await late.entered;
  await context.request.post(`${base}/api/automation/logout`, { headers: { Origin: base } });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toBeVisible();
  late.release();
  await late.close();
  await expect(page.getByRole('heading', { name: /^Synthetic/ })).toHaveCount(0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('pan.plugin-panel-display.v1')), null);
  // A new verified login in this same tab must not reuse the previous display.
  const fresh = await hold(page, 'list');
  await page.getByLabel('管理员密码', { exact: true }).fill(process.env.PAN_TEST_PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await fresh.entered;
  await expect(page.getByRole('heading', { name: /^Synthetic/ })).toHaveCount(0);
  fresh.release();
  await expect(page.getByRole('switch').first()).toBeEnabled();
  await fresh.close();
  assert.notEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem('pan.plugin-panel-display.v1')).context), oldContext);
  results.push('logout rejects delayed old response, clears display and new login never shows previous identity cache');
  await page.route(actions + 'list', route => route.fulfill({ status: 401, json: { detail: 'synthetic session expiry' } }));
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('pan.plugin-panel-display.v1')), null);
  results.push('401 clears authenticated display and removes business tree');
  assert.deepEqual(errors, []);
  await writeFile(path.join(evidence, 'cache-browser-result.json'), JSON.stringify({ results, errors }, null, 2));
  console.log(JSON.stringify({ results, errors }));
} finally { await browser.close(); }

}

async function runOriginalCacheFixture() {
const web = fileURLToPath(new URL('..', import.meta.url));
const evidence = process.env.PAN_TEST_EVIDENCE || 'D:/project/Pan/.workflow/cc-switch-advanced-fallback-20261204/mock-cache';
await mkdir(path.join(evidence, 'tmp'), { recursive: true });
process.env.TEMP = process.env.TMP = path.join(evidence, 'tmp');

const source = `import React,{StrictMode} from 'react';import {createRoot} from 'react-dom/client';
import {MemoryRouter,Link,Routes,Route} from 'react-router-dom';
import PluginPanelView from '@/views/PluginPanelView';import {ViewEntryRail} from '@/components/layout/ViewEntryRail';
import {useAutomationAuth} from '@/stores/automationStore';
useAutomationAuth.setState({authenticated:true,cacheContext:'verified-synthetic-fixture'});
import '@/index.css';document.documentElement.dataset.theme='dark';
createRoot(document.getElementById('root')).render(<StrictMode><MemoryRouter initialEntries={['/plugins/cc-switch-bridge/accounts']}>
<div style={{height:'100dvh',display:'grid',gridTemplateColumns:'48px minmax(0,1fr)'}} className="bg-bg-primary text-text-primary">
<nav className="flex flex-col items-center gap-4 border-r border-border py-5"><ViewEntryRail/><Link to="/other" className="text-xs text-text-tertiary">Other</Link></nav>
<Routes><Route path="/plugins/:pluginId/:panelId" element={<PluginPanelView/>}/>
<Route path="/other" element={<div className="p-6"><Link to="/plugins/cc-switch-bridge/accounts">Back to panel</Link></div>}/></Routes></div></MemoryRouter></StrictMode>);`;

const server = await createServer({ configFile: false, root: path.join(web, 'src'),
  cacheDir: path.join(evidence, 'vite-cache'), resolve: { alias: { '@': path.join(web, 'src') } },
  plugins: [react(), tailwind(), { name: 'cc-switch-panel-cache-fixture',
    resolveId(id) { if (id === 'virtual:cache-fixture') return '\0cache-fixture'; },
    async load(id) { if (id === '\0cache-fixture') return await transformWithEsbuild(source, 'cache-fixture.tsx', { loader: 'tsx', jsx: 'automatic' }); },
    configureServer(vite) { vite.middlewares.use('/cache-fixture', async (_req, res) => {
      res.setHeader('Content-Type', 'text/html'); res.end(await vite.transformIndexHtml('/cache-fixture',
        '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/@id/virtual:cache-fixture"></script></body></html>'));
    }); },
  }], server: { host: '127.0.0.1', port: 0, proxy: {} },
});
await server.listen();
const port = server.httpServer.address().port;

const MINUTE = 60_000;
const quotas = {
  codex: {
    'p-a': { status: 'ok', available: true, queriedAt: Date.now() - MINUTE, message: null, balances: [],
      tiers: [{ name: 'five_hour', usedPercent: 70, resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString() }] },
    'p-b': { status: 'ok', available: true, queriedAt: Date.now() - 10 * MINUTE, message: null, balances: [],
      tiers: [{ name: 'five_hour', usedPercent: 30, resetsAt: new Date(Date.now() + 4 * 3600_000).toISOString() }] },
    'p-c': null,
  },
  claude: { 'c-a': null },
  gemini: {},
};
const providers = {
  codex: [{ id: 'p-a', name: 'Main' }, { id: 'p-b', name: 'Secondary' }, { id: 'p-c', name: 'Third' }],
  claude: [{ id: 'c-a', name: 'Claude Main' }],
  gemini: [],
};
const current = { codex: 'p-a', claude: 'c-a', gemini: null };
const snapshot = (app) => ({ app, currentProviderId: current[app], observedAt: Date.now(),
  providers: (providers[app] || []).map((provider) => ({ ...provider,
    origin: 'https://api.example.test', isCurrent: provider.id === current[app], quota: quotas[app]?.[provider.id] ?? null })),
  accounts: app === 'codex'
    ? [{ id: 'acc-a', login: 'main@example.test', isDefault: true }, { id: 'acc-b', login: 'secondary@example.test', isDefault: false }]
    : [], accountError: null });
const panel = { id: 'accounts', pluginId: 'cc-switch-bridge', title: 'CC Switch', renderer: 'account-switcher/v1',
  path: '/plugins/cc-switch-bridge/accounts',
  actions: Object.fromEntries(['list', 'quota', 'switch', 'default_account'].map((action) =>
    [action, { capability: 'cc-switch-bridge.' + action, effect: ['switch', 'default_account'].includes(action) ? 'write_external' : 'read' }])) };

const actions = [];
const errors = [];
let listCount = 0;
let browser;
try {
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('https://**/*', (route) => route.abort());
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/plugins/panels') {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ panels: [panel] }) });
      return;
    }
    // Authenticated navigation also reads the Locker badge; it is not a
    // panel action and carries no POST arguments in this standalone fixture.
    if (url.pathname === '/api/locker-unread-summary') {
      await route.fulfill({ json: { unread: 0, sessions: {} } });
      return;
    }
    const action = url.pathname.split('/').at(-1);
    const request = route.request().postDataJSON();
    const app = request.arguments.app;
    actions.push({ action, app, id: request.arguments.id ?? null,
      expectedCurrentId: request.arguments.expectedCurrentId ?? null, requestId: request.requestId ?? null, at: Date.now() });
    if (action === 'list') {
      listCount += 1;
      // The first paint is served immediately; later list reads are held so a
      // re-entry can prove the cached snapshot is visible while it is pending.
      if (listCount > 1) await new Promise((resolve) => setTimeout(resolve, 450));
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ structuredContent: snapshot(app) }) });
      return;
    }
    if (action === 'quota') {
      const id = request.arguments.id;
      const previous = quotas[app]?.[id];
      const used = previous?.tiers?.[0]?.usedPercent ?? 45;
      quotas[app] = { ...quotas[app], [id]: { status: 'ok', available: true, queriedAt: Date.now(), message: null, balances: [],
        tiers: [{ name: 'five_hour', usedPercent: used, resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString() }] } };
      await route.fulfill({ contentType: 'application/json',
        body: JSON.stringify({ structuredContent: { id, app, quota: quotas[app][id] } }) });
      return;
    }
    if (action === 'switch') {
      assert.equal(request.arguments.expectedCurrentId, current[app]);
      assert.ok(request.requestId);
      current[app] = request.arguments.id;
    }
    if (action === 'default_account') {
      const body = snapshot(app);
      body.accounts = body.accounts.map((account) => ({ ...account, isDefault: account.id === request.arguments.id }));
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ structuredContent: body }) });
      return;
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ structuredContent: snapshot(app) }) });
  });

  await page.goto(`http://127.0.0.1:${port}/cache-fixture`, { timeout: 120_000 });
  await expect(page.getByText('main@example.test')).toBeVisible();
  // StrictMode replays the entry effect; the shared in-flight list still runs once.
  assert.equal(listCount, 1);
  // Only the stale and never-queried configs are read automatically.
  await expect.poll(() => actions.filter((action) => action.action === 'quota').map((action) => action.id).sort())
    .toEqual(['p-b', 'p-c']);
  await expect(page.getByText('70%')).toBeVisible();
  await expect(page.getByText('55%')).toBeVisible();
  await expect(page.getByText('30%')).toBeVisible();
  assert.equal(actions.filter((action) => action.action === 'switch').length, 0);
  // No continuous polling: the display clock may tick, request count may not.
  const beforeWait = actions.length;
  await page.waitForTimeout(1200);
  assert.equal(actions.length, beforeWait);
  await page.screenshot({ path: path.join(evidence, 'first-load.png'), fullPage: true });

  // Re-entry: the unmounted panel is remounted while its list is deliberately
  // slow. The cached snapshot must be on screen before that response lands.
  await page.getByRole('link', { name: 'Other' }).click();
  const quotaBeforeReentry = actions.filter((action) => action.action === 'quota').length;
  await page.getByRole('link', { name: 'Back to panel' }).click();
  await page.waitForTimeout(120);
  await expect(page.getByRole('heading', { name: 'Secondary' })).toBeVisible();
  await expect(page.getByText('正在后台更新列表…')).toBeVisible();
  await page.screenshot({ path: path.join(evidence, 'reentry-cached.png'), fullPage: true });
  await expect(page.getByText('正在后台更新列表…')).toBeHidden({ timeout: 5000 });
  assert.equal(actions.filter((action) => action.action === 'quota').length, quotaBeforeReentry);

  // App switch: isolated cache, only the new app's unknown quota is read.
  await page.getByRole('button', { name: 'Claude' }).click();
  await expect(page.getByRole('heading', { name: 'Claude Main' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Main', exact: true })).toHaveCount(0);
  await expect(page.getByText('55%')).toBeVisible();
  assert.equal(actions.filter((action) => action.action === 'quota' && action.app === 'claude').length, 1);
  await page.screenshot({ path: path.join(evidence, 'app-switch.png'), fullPage: true });

  // Back to codex: cached data renders immediately, fresh quotas are not re-read.
  const beforeBack = actions.filter((action) => action.action === 'quota').length;
  await page.getByRole('button', { name: 'Codex' }).click();
  await page.waitForTimeout(120);
  await expect(page.getByRole('heading', { name: 'Secondary' })).toBeVisible();
  await expect(page.getByText('70%')).toBeVisible();
  assert.equal(actions.filter((action) => action.action === 'quota').length, beforeBack);

  // Manual quota always queries, even a fresh one.
  const beforeManualQuota = actions.filter((action) => action.action === 'quota').length;
  await page.getByRole('button', { name: '刷新 Main 额度' }).click();
  await expect.poll(() => actions.filter((action) => action.action === 'quota').length).toBe(beforeManualQuota + 1);
  // Manual list refresh never triggers an automatic quota pass.
  const beforeManualList = actions.filter((action) => action.action === 'quota').length;
  await page.getByRole('button', { name: '刷新列表' }).click();
  await expect(page.getByRole('button', { name: '刷新列表' })).toBeEnabled({ timeout: 5000 });
  assert.equal(actions.filter((action) => action.action === 'quota').length, beforeManualList);
  const lists = () => actions.filter((action) => action.action === 'list' && action.app === 'codex').length;
  const listsBefore = lists();
  assert.ok(listsBefore >= 3);

  // Manual switch keeps the observed current ID and one request ID.
  await page.getByRole('button', { name: /^启用配置/ }).first().click();
  await expect(page.getByText('当前：Secondary')).toBeVisible();
  const switches = actions.filter((action) => action.action === 'switch');
  assert.equal(switches.length, 1);
  assert.equal(switches[0].id, 'p-b');
  assert.equal(switches[0].expectedCurrentId, 'p-a');
  assert.ok(switches[0].requestId);

  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator('section[aria-label="CC Switch"]').evaluate((element) => { element.scrollTop = 0; });
  assert.ok(await page.locator('section[aria-label="CC Switch"]').evaluate((element) => element.scrollWidth <= element.clientWidth));
  await page.screenshot({ path: path.join(evidence, 'mobile.png'), fullPage: true });

  assert.deepEqual(errors, []);
  const result = { passed: true, actions, errors, realCliExecuted: false, backend: 'stateful intercepted API fixture',
    strictModeDedupe: true, firstEntryOnlyStaleQueried: true, reentryCachedBeforeList: true,
    reentryNoQuotaRequests: true, appIsolation: true, appSwitchOnlyNewAppQueried: true,
    manualQuotaAlwaysQueries: true, manualListNoAutoQuota: true, noAutoSwitch: true,
    noPolling: true, manualSwitchExpectedCurrentId: true, mobile: true, port };
  await writeFile(path.join(evidence, 'browser-result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ passed: true, quotaRequests: actions.filter((action) => action.action === 'quota').length,
    switchRequests: switches.length, realCliExecuted: false, evidence }));
} finally {
  await browser?.close();
  await server.close();
}

}

if (process.env.PAN_TEST_BASE) await runAuthenticatedCacheFixture();
else await runOriginalCacheFixture();
