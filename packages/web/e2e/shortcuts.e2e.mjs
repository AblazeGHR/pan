/* global Buffer, ClipboardEvent, DataTransfer, KeyboardEvent, URL, clearTimeout, console, document, fetch, localStorage, process, setTimeout */

/* Real Chromium keyboard E2E for the configurable Shortcuts settings tab.
 *
 * Runs against the real FastAPI app (packages/web/e2e/server.py), a deterministic
 * local fake CLI, and an isolated runtime/port. It never uses 8767/8768 or the
 * practical data directories.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from '@playwright/test';

const baseURL = process.env.PAN_E2E_BASE_URL || '';
if (!baseURL) throw new Error('PAN_E2E_BASE_URL is required');
const port = Number(new URL(baseURL).port);
if (port === 8767 || port === 8768) throw new Error(`refusing protected port ${port}`);
const runtime = process.env.PAN_E2E_RUNTIME || path.resolve('test-results/pan-e2e-shortcuts');
const artifacts = path.join(runtime, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });

const results = [];
const evidence = {};
const compareExisting = process.env.PAN_TEST_SHORTCUT_COMPARE === '1';
const terminalOnly = process.env.PAN_TEST_SHORTCUT_TERMINAL_ONLY === '1';
evidence.selection = compareExisting ? 'existing cases only for frozen baseline comparison' : 'full suite';
if (terminalOnly) evidence.selection = 'focused real terminal prerequisite and keyboard guards';
let authToken = '';
let browserAuthCookie = null;

// Reuse the real login boundary for the owned fixture; no auth middleware is disabled.
if (process.env.PAN_TEST_AUTH_PASSWORD) {
  const response = await fetch(`${baseURL}/api/automation/login`, {
    method: 'POST',
    headers: { Origin: baseURL, 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: process.env.PAN_TEST_AUTH_PASSWORD }),
  });
  if (!response.ok) throw new Error(`Owned fixture login failed: HTTP ${response.status}`);
  authToken = (await response.json()).token;
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!authToken || !cookie?.startsWith('pan_automation_session=')) throw new Error('Owned fixture login credentials missing');
  browserAuthCookie = { name: 'pan_automation_session', value: cookie.slice(cookie.indexOf('=') + 1), url: baseURL, httpOnly: true, sameSite: 'Lax' };
}

async function api(method, apiPath, body) {
  const response = await fetch(baseURL + apiPath, {
    method,
    // Terminal POSTs require the exact same-origin allowlist check; Node fetch
    // does not add Origin automatically, so send the browser-equivalent origin.
    headers: {
      Origin: baseURL,
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!response.ok) {
    throw new Error(`${method} ${apiPath}: HTTP ${response.status} ${text.slice(0, 500)}`);
  }
  return json;
}

async function createSession(name) {
  const created = await api('POST', '/api/sessions', {
    name,
    adapter: 'cbc',
    model: 'deepseek-v4-flash',
    permissionMode: 'bypassPermissions',
    outputMode: 'stream',
    // The isolated E2E checkout has no real plugin manifests; an explicit
    // empty list avoids inheriting the user's default "pan" MCP plugin.
    mcpServers: [],
  });
  if (!created || typeof created.id !== 'string' || !created.id) {
    throw new Error(`Session creation failed: ${JSON.stringify(created)}`);
  }
  return created;
}

async function setShortcuts(shortcuts) {
  await api('PUT', '/api/settings/ui', { shortcuts });
}

async function resetShortcuts() {
  await setShortcuts({});
}

async function cleanupTerminals() {
  try {
    const response = await api('GET', '/api/terminals');
    for (const terminal of response.result || []) {
      const id = terminal.terminal_id;
      if (!id) continue;
      await api('POST', `/api/terminals/${encodeURIComponent(id)}/close`, {}).catch(() => {});
      await api('POST', `/api/terminals/${encodeURIComponent(id)}/remove`, {}).catch(() => {});
    }
  } catch {
    // No terminal route state to clean in this run.
  }
}

async function waitFor(read, check, timeout = 10000, label = 'condition') {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (check(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

async function openPage(browser) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  if (browserAuthCookie) await context.addCookies([browserAuthCookie]);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.setDefaultNavigationTimeout(20000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.goto(`${baseURL}/react/`);
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.locator('[data-session-card-id]').first().waitFor({ state: 'visible' });
  return { context, page, pageErrors };
}

async function reloadApp(page) {
  const settings = page.waitForResponse(
    (response) => response.url().includes('/api/settings/ui') &&
      response.request().method() === 'GET',
    { timeout: 15000 },
  );
  await page.reload();
  await settings;
  // Works in both the expanded sidebar and the collapsed rail (where Session
  // cards are intentionally not rendered).
  await page.locator('button[title="App settings"]').first().waitFor({ state: 'visible' });
  // The settings store applies the GET asynchronously; let the sanitized
  // shortcut map land before the caller presses a newly bound key.
  await page.waitForTimeout(400);
}

async function gotoChat(page) {
  await page.goto(`${baseURL}/react/`);
  await page.locator('button[title="App settings"]').first().waitFor({ state: 'visible' });
  await page.waitForTimeout(300);
}

async function selectSession(page, name) {
  const filter = page.getByPlaceholder('Filter...').first();
  const hasFilter = await filter.count() > 0;
  if (hasFilter) {
    await filter.fill(name);
    await page.waitForTimeout(100);
  }
  const card = page.locator('[data-session-card-id]').filter({ hasText: name }).first();
  await card.waitFor({ state: 'visible' });
  await card.scrollIntoViewIfNeeded();
  await card.click();
  if (hasFilter) {
    await filter.fill('');
    await filter.blur();
    await page.waitForTimeout(50);
  }
  return card;
}

async function openShortcuts(page) {
  await page.locator('button[title="App settings"]:visible').first().click();
  await page.getByRole('tab', { name: 'Shortcuts' }).click();
  await page.locator('[data-testid="shortcuts-settings"]').waitFor({ state: 'visible' });
}

async function closeSettings(page) {
  await page.keyboard.press('Escape');
  await page.locator('[data-testid="shortcuts-settings"]').waitFor({ state: 'hidden' });
}

function shortcutRow(page, actionId) {
  return page.locator(`[data-shortcut-action="${actionId}"]`);
}

async function recordShortcut(page, actionId, keys) {
  const row = shortcutRow(page, actionId);
  await row.scrollIntoViewIfNeeded();
  await row.locator(`[data-shortcut-record="${actionId}"]`).click();
  await page.keyboard.press(keys);
}

async function bindingText(page, actionId) {
  return page.locator(`[data-shortcut-binding="${actionId}"]`).innerText();
}

async function sidebarCollapsed(page) {
  return page.evaluate(() => localStorage.getItem('pan:sidebarCollapsed'));
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function clearComposer(page) {
  const composer = page.getByTestId('rich-text-composer');
  await composer.click();
  await page.waitForTimeout(300);
  for (const button of await page.locator('button[aria-label^="取消附件 "]').all()) {
    await button.click();
    await page.waitForTimeout(50);
  }
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Backspace');
  await waitFor(() => composer.innerText(), (value) => value.trim() === '',
    4000, 'composer clear');
}

function pasteComposerText(page, text) {
  return page.evaluate((value) => {
    const element = document.querySelector('[data-testid="rich-text-composer"]');
    const dataTransfer = new DataTransfer();
    dataTransfer.setData('text/plain', value);
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: dataTransfer });
    element.dispatchEvent(event);
  }, text);
}

function trackWrites(page) {
  const writes = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET') return;
    if (
      url.pathname.endsWith('/queue') ||
      url.pathname.includes('/queue/') ||
      url.pathname.endsWith('/report-to-manager') ||
      url.pathname.endsWith('/msg-bridge')
    ) {
      writes.push({
        method: request.method(),
        path: url.pathname,
        body: request.postData(),
      });
    }
  });
  return writes;
}

async function writeResults() {
  await fs.writeFile(path.join(runtime, 'browser-results.json'),
    JSON.stringify({ baseURL, port, evidence, results }, null, 2), 'utf8');
}

async function runCase(browser, name, body) {
  if (terminalOnly && name !== 'avoid IME composer editor and terminal') return;
  if (compareExisting && (name.startsWith('concrete effort ') || name.startsWith('effort '))) return;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  let context;
  let page;
  let pageErrors = [];
  const started = new Date().toISOString();
  try {
    await resetShortcuts();
    ({ context, page, pageErrors } = await openPage(browser));
    await body({ context, page, pageErrors });
    assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('\n')}`);
    await page.screenshot({ path: path.join(artifacts, `${slug}.png`), fullPage: true });
    results.push({ name, status: 'passed', started, screenshot: `${slug}.png` });
    console.log(`[shortcuts-e2e] PASS ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    if (page) {
      await page.screenshot({ path: path.join(artifacts, `${slug}-failure.png`), fullPage: true })
        .catch(() => {});
    }
    results.push({
      name,
      status: 'failed',
      started,
      error: message,
      pageErrors,
      screenshot: `${slug}-failure.png`,
    });
    console.log(`[shortcuts-e2e] FAIL ${name}: ${message.split('\n')[0]}`);
  } finally {
    await context?.close();
    await writeResults();
  }
}

const suffix = process.env.PAN_TEST_FIXTURE_SUFFIX || Date.now();
const manager = await createSession(`Shortcut-Manager-${suffix}`);
const target = await createSession(`Shortcut-Target-${suffix}`);
const other = await createSession(`Shortcut-Other-${suffix}`);
await fs.mkdir(target.workdir, { recursive: true });
await fs.writeFile(path.join(target.workdir, 'shortcut-editor.md'),
  '# Shortcut editor\n\nreal Monaco target\n', 'utf8');
await api('POST', '/api/report-subscribe', {
  managerId: manager.id,
  sessionId: target.id,
});
let targetDetail = await api('GET', `/api/sessions/${target.id}?view=metadata`);
if (!targetDetail.msgBridgeEnabled) {
  await api('PUT', `/api/sessions/${target.id}/msg-bridge`, {
    enabled: true,
    expectedEnabled: false,
  });
}
targetDetail = await api('GET', `/api/sessions/${target.id}?view=metadata`);
assert.equal(targetDetail.reportsToManager, true);
assert.equal(targetDetail.msgBridgeEnabled, true);

const browser = await chromium.launch({ headless: true });
try {
  await runCase(browser, 'concrete effort real settings persistence focus boundaries and rebind', async ({ page }) => {
    const config = await api('GET', '/api/adapter/config?adapter=cbc');
    const choices = (config.modelEfforts?.[target.model] ?? config.effortValues)
      .filter((value) => value && value.trim());
    assert.ok(choices.length > 1, 'real fixture must expose multiple supported efforts');
    await api('PATCH', `/api/sessions/${target.id}`, { alwaysThinkingEnabled: true, effort: choices[0] });
    await reloadApp(page);
    await selectSession(page, target.name);
    const select = page.locator('select[title="Effort"]');
    await waitFor(() => select.inputValue(), (value) => value === choices[0], 5000, 'explicit starting effort');
    await clearComposer(page);
    const composer = page.getByTestId('rich-text-composer');
    await page.keyboard.type('effort draft stays here');
    const writes = [];
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/sessions/${target.id}`) {
        const body = request.postDataJSON();
        if (Object.hasOwn(body, 'effort')) writes.push(body);
      }
    });
    await page.keyboard.press('Alt+,');
    await page.waitForTimeout(150);
    assert.equal(writes.length, 0, 'lower boundary must not save');
    for (let index = 1; index < choices.length; index++) {
      await page.keyboard.press('Alt+.');
      await waitFor(() => select.inputValue(), (value) => value === choices[index], 5000, 'higher effort');
    }
    await page.keyboard.press('Alt+.');
    await page.waitForTimeout(200);
    assert.equal(writes.length, choices.length - 1, 'upper boundary must not save');
    assert.equal(await composer.evaluate((node) => document.activeElement === node), true);
    assert.equal((await composer.innerText()).trim(), 'effort draft stays here');
    await page.keyboard.down('Alt');
    await page.keyboard.down(',');
    await waitFor(() => select.inputValue(), (value) => value === choices.at(-2), 5000, 'lower effort');
    // Playwright emits repeat=true for a second down before the matching up.
    await page.keyboard.down(',');
    await page.keyboard.up(',');
    await page.keyboard.up('Alt');
    await page.waitForTimeout(150);
    assert.equal(writes.length, choices.length, 'held chord must save once');
    await waitFor(() => api('GET', `/api/sessions/${target.id}?view=metadata`),
      (value) => value.effort === choices.at(-2), 5000, 'durable Effort readback');
    await openShortcuts(page);
    assert.equal(await bindingText(page, 'session.decreaseEffort'), 'Alt+,');
    assert.equal(await bindingText(page, 'session.increaseEffort'), 'Alt+.');
    await recordShortcut(page, 'session.increaseEffort', 'Control+Shift+F11');
    await closeSettings(page);
    await composer.click();
    const beforeRebind = writes.length;
    await page.keyboard.press('Alt+.');
    await page.waitForTimeout(150);
    assert.equal(writes.length, beforeRebind, 'old binding must be inactive');
    await page.keyboard.press('Control+Shift+F11');
    await waitFor(() => select.inputValue(), (value) => value === choices.at(-1), 5000, 'rebound effort key');
    await reloadApp(page);
    await selectSession(page, target.name);
    await waitFor(() => select.inputValue(), (value) => value === choices.at(-1), 5000, 'effort survives reload');
    await openShortcuts(page);
    assert.equal(await bindingText(page, 'session.increaseEffort'), 'Ctrl+Shift+F11');
    await closeSettings(page);
    evidence.effortRealBackend = { choices, writes, concreteStartOnly: true, defaultStartDecision: 'leave_default_by_direction' };
  });

  await runCase(browser, 'concrete effort mock model ranges session scope and unavailable controls', async ({ page }) => {
    const config = await api('GET', '/api/adapter/config?adapter=cbc');
    assert.ok(config.models.length >= 2, 'fixture requires two models');
    const [firstModel, secondModel] = config.models;
    // Only catalog metadata is mocked. Session PATCH and durable readback stay real.
    await page.route('**/api/adapter/config?adapter=cbc', (route) => route.fulfill({
      json: { ...config, modelEfforts: { [firstModel]: ['high', 'low', 'medium'], [secondModel]: [] } },
    }));
    await api('PATCH', `/api/sessions/${target.id}`, { model: firstModel, effort: 'high', alwaysThinkingEnabled: true });
    await api('PATCH', `/api/sessions/${other.id}`, { model: firstModel, effort: 'low', alwaysThinkingEnabled: true });
    await reloadApp(page);
    await selectSession(page, target.name);
    const composer = page.getByTestId('rich-text-composer');
    const select = page.locator('select[title="Effort"]');
    await waitFor(() => select.inputValue(), (value) => value === 'high', 5000, 'mock catalog anchor');
    assert.deepEqual(await select.locator('option').evaluateAll((nodes) => nodes.map((node) => node.value)),
      ['', 'high', 'low', 'medium']);
    const writes = [];
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && /^\/api\/sessions\/[^/]+$/.test(new URL(request.url()).pathname)) {
        const body = request.postDataJSON();
        if (Object.hasOwn(body, 'effort')) writes.push({ path: new URL(request.url()).pathname, body });
      }
    });
    await composer.click();
    await page.keyboard.press('Alt+.');
    await waitFor(() => select.inputValue(), (value) => value === 'low', 5000, 'advertised order, not hardcoded ranks');
    await selectSession(page, other.name);
    await waitFor(() => select.inputValue(), (value) => value === 'low', 5000, 'successor anchor');
    await page.getByTestId('rich-text-composer').click();
    await page.keyboard.press('Alt+.');
    await waitFor(() => select.inputValue(), (value) => value === 'medium', 5000, 'successor effort');
    assert.deepEqual(writes.map((entry) => entry.path), [`/api/sessions/${target.id}`, `/api/sessions/${other.id}`]);
    assert.equal((await api('GET', `/api/sessions/${target.id}?view=metadata`)).effort, 'low');
    // The latest selected model has an explicitly empty supported list.
    await api('PATCH', `/api/sessions/${other.id}`, { model: secondModel, effort: 'low' });
    await reloadApp(page);
    await selectSession(page, other.name);
    await select.waitFor({ state: 'hidden' });
    await page.getByTestId('rich-text-composer').click();
    const before = writes.length;
    await page.keyboard.press('Alt+.');
    await page.keyboard.press('Alt+,');
    await page.waitForTimeout(200);
    assert.equal(writes.length, before, 'empty model range must not write');
    evidence.effortMockCatalog = { firstModel, secondModel, writes, metadataMocked: true, sessionPersistenceReal: true };
  });

  for (const initial of ['unset', 'invalid']) {
    for (const direction of ['raise', 'lower']) {
      await runCase(browser, `effort default ${initial} independently ${direction}`, async ({ page }) => {
        const session = initial === 'unset'
          ? await createSession(`Effort-Unset-${direction}-${suffix}`)
          : (await api('GET', '/api/sessions?summary=1')).sessions
            .find((entry) => entry.name === `Effort-Invalid-${direction}`);
        assert.ok(session?.id, 'isolated historical invalid-value fixture is required');
        const before = await api('GET', `/api/sessions/${session.id}?view=metadata`);
        assert.equal(before.effort || '', initial === 'unset' ? '' : 'obsolete');
        await api('PATCH', `/api/sessions/${session.id}`, { alwaysThinkingEnabled: true });
        const config = await api('GET', '/api/adapter/config?adapter=cbc');
        await page.route('**/api/adapter/config?adapter=cbc', (route) => route.fulfill({
          json: { ...config, modelEfforts: { [before.model]: ['low', 'medium', 'high'] } },
        }));
        await reloadApp(page);
        await selectSession(page, session.name);
        const select = page.locator('select[title="Effort"]');
        await waitFor(() => select.inputValue(), (value) => value === '', 5000, 'Default display');
        assert.equal(await select.locator('option:checked').innerText(), '默认');
        const writes = [];
        page.on('request', (request) => {
          if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/sessions/${session.id}`) {
            const body = request.postDataJSON();
            if (Object.hasOwn(body, 'effort')) writes.push(body);
          }
        });
        const key = direction === 'raise' ? 'Alt+.' : 'Alt+,';
        const first = direction === 'raise' ? 'low' : 'high';
        await page.getByTestId('rich-text-composer').click();
        await page.keyboard.press(key);
        await waitFor(() => api('GET', `/api/sessions/${session.id}?view=metadata`),
          (value) => value.effort === first, 5000, 'first concrete effort committed');
        assert.deepEqual(writes, [{ effort: first }], 'first key saves exactly one supported concrete value');
        assert.equal(await select.inputValue(), first);
        await reloadApp(page);
        await selectSession(page, session.name);
        await waitFor(() => select.inputValue(), (value) => value === first, 5000, 'concrete effort visible after reload');
        assert.deepEqual(writes, [{ effort: first }], 'reload must not create another setting write');
        await page.getByTestId('rich-text-composer').click();
        await page.keyboard.press(key);
        await waitFor(() => api('GET', `/api/sessions/${session.id}?view=metadata`),
          (value) => value.effort === 'medium', 5000, 'next ordinary step committed');
        assert.deepEqual(writes, [{ effort: first }, { effort: 'medium' }]);
        evidence[`default-${initial}-${direction}`] = { historicalInitial: before.effort || '',
          catalogMetadataMocked: true, sessionStorageReal: true, writes, visibleAfterReload: first, nextStep: 'medium' };
      });
    }
  }

  for (const initial of ['unset', 'invalid']) {
    await runCase(browser, `effort no sentinel ${initial} follows displayed first fallback`, async ({ page }) => {
      const session = initial === 'unset' ? await createSession(`Effort-NoSentinel-${suffix}`)
        : (await api('GET', '/api/sessions?summary=1')).sessions.find((entry) => entry.name === 'Effort-Invalid-NoSentinel');
      assert.ok(session?.id);
      const before = await api('GET', `/api/sessions/${session.id}?view=metadata`);
      assert.equal(before.effort || '', initial === 'unset' ? '' : 'obsolete');
      await api('PATCH', `/api/sessions/${session.id}`, { alwaysThinkingEnabled: true });
      const config = await api('GET', '/api/adapter/config?adapter=cbc');
      await page.route('**/api/adapter/config?adapter=cbc', (route) => route.fulfill({
        json: { ...config, modelEfforts: undefined, effortValues: ['low', 'medium', 'high'] },
      }));
      await reloadApp(page);
      await selectSession(page, session.name);
      const select = page.locator('select[title="Effort"]');
      await waitFor(() => select.inputValue(), (value) => value === 'low', 5000, 'displayed first fallback');
      assert.deepEqual(await select.locator('option').evaluateAll((nodes) => nodes.map((node) => node.value)), ['low', 'medium', 'high']);
      const writes = [];
      page.on('request', (request) => {
        if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/sessions/${session.id}`) writes.push(request.postDataJSON());
      });
      await page.getByTestId('rich-text-composer').click();
      await page.keyboard.press('Alt+,');
      await page.waitForTimeout(150);
      assert.deepEqual(writes, []);
      await page.keyboard.press('Alt+.');
      await waitFor(() => api('GET', `/api/sessions/${session.id}?view=metadata`),
        (value) => value.effort === 'medium', 5000, 'step from visible low to medium');
      assert.deepEqual(writes, [{ effort: 'medium' }]);
    });
  }

  await runCase(browser, 'effort default without concrete choices never writes', async ({ page }) => {
    const session = await createSession(`Effort-Empty-${suffix}`);
    await api('PATCH', `/api/sessions/${session.id}`, { alwaysThinkingEnabled: true });
    const config = await api('GET', '/api/adapter/config?adapter=cbc');
    await page.route('**/api/adapter/config?adapter=cbc', (route) => route.fulfill({
      json: { ...config, modelEfforts: { [session.model]: [] } },
    }));
    await reloadApp(page);
    await selectSession(page, session.name);
    assert.equal(await page.locator('select[title="Effort"]').count(), 0);
    const writes = [];
    page.on('request', (request) => {
      if (request.method() === 'PATCH' && new URL(request.url()).pathname === `/api/sessions/${session.id}`) writes.push(request.postDataJSON());
    });
    await page.getByTestId('rich-text-composer').click();
    await page.keyboard.press('Alt+.');
    await page.keyboard.press('Alt+,');
    await page.waitForTimeout(150);
    assert.deepEqual(writes, []);
  });

  await runCase(browser, 'record persist and execute general shortcut', async ({ page }) => {
    await openShortcuts(page);
    await recordShortcut(page, 'app.toggleSidebar', 'Control+Shift+F10');
    assert.equal(await bindingText(page, 'app.toggleSidebar'), 'Ctrl+Shift+F10');
    await closeSettings(page);
    assert.equal(await sidebarCollapsed(page), null);
    await page.keyboard.press('Control+Shift+F10');
    await waitFor(() => sidebarCollapsed(page), (value) => value === '1', 3000, 'sidebar collapse');
    await reloadApp(page);
    await openShortcuts(page);
    assert.equal(await bindingText(page, 'app.toggleSidebar'), 'Ctrl+Shift+F10');
  });

  await runCase(browser, 'reject reserved and conflicting bindings', async ({ page }) => {
    await openShortcuts(page);
    await recordShortcut(page, 'app.toggleSidebar', 'Control+k');
    await page.locator('[data-testid="shortcut-recorder-error"]').waitFor();
    assert.match(await page.locator('[data-testid="shortcut-recorder-error"]').innerText(), /Open command palette/);
    assert.equal(await bindingText(page, 'app.toggleSidebar'), 'Ctrl+B');
    await recordShortcut(page, 'app.toggleSidebar', 'Control+y');
    await page.locator('[data-testid="shortcut-recorder-error"]').waitFor();
    assert.match(await page.locator('[data-testid="shortcut-recorder-error"]').innerText(), /reserved/);
    assert.equal(await bindingText(page, 'app.toggleSidebar'), 'Ctrl+B');
  });

  await runCase(browser, 'dynamic plugin panels add remove and binding isolation', async ({ page }) => {
    let panels = [
      {
        pluginId: 'alpha', id: 'one', title: 'Alpha One',
        renderer: 'account-switcher/v1', path: '/plugins/alpha/one', actions: {},
      },
      {
        pluginId: 'beta', id: 'two', title: 'Beta Two',
        renderer: 'account-switcher/v1', path: '/plugins/beta/two', actions: {},
      },
    ];
    await page.route('**/api/plugins/panels', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ panels }) }));
    await reloadApp(page);

    await openShortcuts(page);
    await recordShortcut(page, 'panel:plugin:alpha/one', 'Control+Shift+F1');
    await recordShortcut(page, 'panel:plugin:beta/two', 'Control+Shift+F2');
    await closeSettings(page);

    await page.keyboard.press('Control+Shift+F1');
    await page.waitForURL(/\/plugins\/alpha\/one/);
    await gotoChat(page);

    panels = [panels[1]];
    await openShortcuts(page);
    await page.locator('[data-shortcut-action="panel:plugin:alpha/one"]')
      .waitFor({ state: 'detached' });
    assert.equal(await shortcutRow(page, 'panel:plugin:alpha/one').count(), 0);
    assert.equal(await bindingText(page, 'panel:plugin:beta/two'), 'Ctrl+Shift+F2');
    await closeSettings(page);

    const before = page.url();
    await page.keyboard.press('Control+Shift+F1');
    await page.waitForTimeout(400);
    assert.equal(page.url(), before);
    await page.keyboard.press('Control+Shift+F2');
    await page.waitForURL(/\/plugins\/beta\/two/);
    await gotoChat(page);

    panels = [
      panels[0],
      {
        pluginId: 'alpha', id: 'one', title: 'Alpha One',
        renderer: 'account-switcher/v1', path: '/plugins/alpha/one', actions: {},
      },
    ];
    await openShortcuts(page);
    await page.locator('[data-shortcut-action="panel:plugin:alpha/one"]')
      .waitFor({ state: 'visible' });
    assert.equal(await bindingText(page, 'panel:plugin:alpha/one'), 'Ctrl+Shift+F1');
  });

  await runCase(browser, 'avoid IME composer editor and terminal', async ({ context, page }) => {
    await selectSession(page, target.name);
    const composer = page.getByTestId('rich-text-composer');
    await composer.click();
    await page.keyboard.press('Control+b');
    assert.equal(await sidebarCollapsed(page), null);
    await page.keyboard.press('Control+k');
    assert.equal(await page.getByPlaceholder('Search commands, sessions...').count(), 0);

    const cdp = await context.newCDPSession(page);
    let realImeComposition = true;
    try {
      await cdp.send('Input.imeSetComposition', {
        text: 'に', selectionStart: 1, selectionEnd: 1,
      });
    } catch {
      realImeComposition = false;
    }
    await page.keyboard.press('Control+b');
    assert.equal(await sidebarCollapsed(page), null);
    await page.evaluate(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'b', code: 'KeyB', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true,
      }));
    });
    assert.equal(await sidebarCollapsed(page), null);
    if (realImeComposition) {
      await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    }
    evidence.imeAvoidance = { realImeComposition, syntheticComposingGuard: true };

    await page.getByRole('link', { name: 'Editor', exact: true }).click();
    await page.waitForURL(/\/react\/editor/);
    await page.getByText('shortcut-editor.md', { exact: true }).first().waitFor({ state: 'visible' });
    await page.getByText('shortcut-editor.md', { exact: true }).first().click();
    // Markdown opens in Preview by default; switch to the source editor so the
    // shortcut target is the real Monaco textarea.
    await page.getByTitle('Edit', { exact: true }).click();
    await page.locator('.monaco-editor textarea').first().waitFor({ state: 'attached' });
    await page.locator('.monaco-editor textarea').first().focus();
    await page.keyboard.press('Control+k');
    assert.equal(await page.getByPlaceholder('Search commands, sessions...').count(), 0);
    await page.keyboard.press('Control+b');
    assert.equal(await sidebarCollapsed(page), null);

    evidence.editorAvoidance = { realMonaco: true, commandPaletteIgnored: true, sidebarIgnored: true };
    // Independent event-guard probe, explicitly NOT a real terminal/engine test.
    // It remains observable even when the owned sidecar precondition fails below.
    await page.evaluate(() => {
      const host = document.createElement('div');
      host.className = 'xterm';
      const input = document.createElement('textarea');
      input.setAttribute('data-testid', 'terminal-event-guard-probe');
      input.dataset.events = '[]';
      host.append(input);
      document.body.append(host);
      input.focus();
      document.addEventListener('keydown', (event) => {
        if (event.target !== input || !['k', 'b'].includes(event.key)) return;
        input.dataset.events = JSON.stringify([...JSON.parse(input.dataset.events), {
          key: event.key, defaultPrevented: event.defaultPrevented, trusted: event.isTrusted,
        }]);
      });
    });
    await page.keyboard.press('Control+k');
    assert.equal(await page.getByPlaceholder('Search commands, sessions...').count(), 0);
    await page.keyboard.press('Control+b');
    assert.equal(await sidebarCollapsed(page), null);
    evidence.terminalEventGuard = { syntheticXtermTarget: true, realTerminalAccepted: false,
      focused: await page.getByTestId('terminal-event-guard-probe').evaluate((node) => node === document.activeElement),
      commandPaletteIgnored: true, sidebarIgnored: true };
    const guardedEvents = await page.getByTestId('terminal-event-guard-probe').evaluate((node) => JSON.parse(node.dataset.events));
    assert.deepEqual(guardedEvents, [
      { key: 'k', defaultPrevented: false, trusted: true },
      { key: 'b', defaultPrevented: false, trusted: true },
    ]);
    evidence.terminalEventGuard.events = guardedEvents;

    // Terminal lives on the second nav page; navigate directly instead of
    // depending on the visual carousel page. Create an isolated terminal in
    // the E2E runtime (PAN_TERMINALS_DIR) and focus its real xterm textarea.
    let terminalId = null;
    let terminalEngineStarted = false;
    try {
      const createdTerminal = await api('POST', '/api/terminals', {
        rows: 24, cols: 80, cwd: target.workdir,
      });
      terminalId = createdTerminal.result?.terminal_id ?? null;
      terminalEngineStarted = Boolean(terminalId);
      evidence.terminalCreation = { status: createdTerminal.result?.status, pid: createdTerminal.result?.pid,
        terminalId, successfulHttpResponse: true };
    } catch (error) {
      evidence.terminalStartupFailure = String(error);
      // Preserve the failed record only as diagnostic evidence. It cannot
      // satisfy the live-engine precondition or count as xterm acceptance.
      const listed = await api('GET', '/api/terminals');
      terminalId = (listed.result || [])
        .find((record) => record.terminal_id)?.terminal_id ?? null;
    }
    assert.equal(terminalEngineStarted, true, 'A real isolated terminal engine is required for xterm acceptance');
    assert.ok(terminalId, 'no terminal record available for xterm focus');
    await page.goto(`${baseURL}/react/terminals`);
    await page.waitForURL(/\/react\/terminals/);
    await page.getByLabel('选择终端').selectOption(terminalId);
    const terminalInput = page.locator('.xterm-helper-textarea').first();
    await terminalInput.waitFor({ state: 'attached' });
    await terminalInput.focus();
    assert.equal(await terminalInput.evaluate((node) => document.activeElement === node), true);
    await terminalInput.evaluate((node) => {
      node.dataset.guardEvents = '[]';
      node.addEventListener('keydown', (event) => {
        if (!['k', 'b'].includes(event.key)) return;
        node.dataset.guardEvents = JSON.stringify([...JSON.parse(node.dataset.guardEvents), {
          key: event.key, trusted: event.isTrusted, ctrlKey: event.ctrlKey,
        }]);
      }, true);
    });
    await page.keyboard.press('Control+k');
    assert.equal(await page.getByPlaceholder('Search commands, sessions...').count(), 0);
    await page.keyboard.press('Control+b');
    assert.equal(await sidebarCollapsed(page), null);
    const terminalEvents = await terminalInput.evaluate((node) => JSON.parse(node.dataset.guardEvents));
    assert.deepEqual(terminalEvents, [
      { key: 'k', trusted: true, ctrlKey: true }, { key: 'b', trusted: true, ctrlKey: true },
    ]);
    evidence.terminalAvoidance = { terminalAvailable: true, terminalId, terminalEngineStarted,
      focused: true, realXterm: true, events: terminalEvents };
    if (terminalEngineStarted) {
      await api('POST', `/api/terminals/${encodeURIComponent(terminalId)}/close`, {});
      await api('POST', `/api/terminals/${encodeURIComponent(terminalId)}/remove`, {});
    }
  });

  await runCase(browser, 'no session disables session and queue actions', async ({ page }) => {
    await setShortcuts({
      'session.toggleStopReport': 'Mod+Shift+F8',
      'session.toggleNotification': 'Mod+Shift+F9',
      'queue.enqueueLocked': 'Mod+Shift+F7',
      'queue.lockAll': 'Mod+Shift+F4',
      'queue.pauseAll': 'Mod+Shift+F6',
    });
    await reloadApp(page);
    const writes = trackWrites(page);
    for (const keys of ['Control+Shift+F8', 'Control+Shift+F9', 'Control+Shift+F7',
      'Control+Shift+F4', 'Control+Shift+F6']) {
      await page.keyboard.press(keys);
    }
    await page.waitForTimeout(600);
    assert.deepEqual(writes, []);
  });

  await runCase(browser, 'locked enqueue failure preserves draft', async ({ page }) => {
    await setShortcuts({ 'queue.enqueueLocked': 'Mod+Shift+F7' });
    await reloadApp(page);
    await selectSession(page, target.name);
    await clearComposer(page);
    const composer = page.getByTestId('rich-text-composer');
    await composer.click();
    await page.keyboard.type('keep this draft');
    let posts = 0;
    await page.route(`**/api/sessions/${target.id}/queue`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      posts += 1;
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ ok: false, error: { message: 'locked rejected' } }),
      });
    });
    await page.keyboard.press('Control+Shift+F7');
    await waitFor(() => posts, (value) => value === 1, 5000, 'locked enqueue rejection');
    await waitFor(() => composer.innerText(), (value) => value.includes('keep this draft'),
      5000, 'draft restore');
    await page.waitForTimeout(300);
    assert.equal(posts, 1, 'rejected write must not be retried');
  });

  await runCase(browser, 'locked enqueue preserves attachment and URL order', async ({ page }) => {
    await setShortcuts({ 'queue.enqueueLocked': 'Mod+Shift+F7' });
    await reloadApp(page);
    await selectSession(page, target.name);
    await clearComposer(page);
    const composer = page.getByTestId('rich-text-composer');
    await composer.click();
    await page.keyboard.type('prefix ');

    await page.getByLabel('添加附件').click();
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByText('客户端附件', { exact: true }).first().click();
    const chooser = await chooserPromise;
    await chooser.setFiles({
      name: 'locked-e2e.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('locked attachment body'),
    });
    await page.locator('[data-testid="draggable-attachment-chip"]')
      .filter({ hasText: 'locked-e2e.txt' }).waitFor({ state: 'visible' });

    await pasteComposerText(page, 'https://locked.test/a');
    await page.locator('[data-composer-url]').first().waitFor({ state: 'visible' });

    await page.keyboard.press('Control+Shift+F7');
    const queue = await waitFor(
      () => api('GET', `/api/sessions/${target.id}/queue`),
      (value) => (value.items || []).some((item) => (item.text || '').includes('locked.test/a')),
      10000,
      'locked queue item',
    );
    const item = queue.items.find((candidate) => (candidate.text || '').includes('locked.test/a'));
    assert.equal(item.meta.locked, true);
    assert.match(item.text, /prefix/);
    assert.match(item.text, /\[https:\/\/locked\.test\/a\]\(https:\/\/locked\.test\/a\)/);
    assert.match(item.text, /locked-e2e\.txt/);
    const parts = item.parts || [];
    const urlIndex = parts.findIndex((part) => part.type === 'text' && part.text.includes('locked.test/a'));
    const attachmentIndex = parts.findIndex((part) => part.type === 'attachment' &&
      part.displayName === 'locked-e2e.txt');
    assert.ok(urlIndex >= 0, `missing URL part: ${JSON.stringify(parts)}`);
    assert.ok(attachmentIndex > urlIndex,
      `attachment must follow URL node: ${JSON.stringify(parts)}`);
    assert.ok(parts[attachmentIndex].attachmentId, 'attachment registry id is required');
  });

  await runCase(browser, 'long press toggles once', async ({ context, page }) => {
    await selectSession(page, target.name);
    const cdp = await context.newCDPSession(page);
    const key = {
      modifiers: 2,
      windowsVirtualKeyCode: 66,
      nativeVirtualKeyCode: 66,
      code: 'KeyB',
      key: 'b',
    };
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key, autoRepeat: true });
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key, autoRepeat: true });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    await page.waitForTimeout(300);
    assert.equal(await sidebarCollapsed(page), '1');
  });

  await runCase(browser, 'switch session race keeps target', async ({ page }) => {
    await setShortcuts({ 'queue.enqueueLocked': 'Mod+Shift+F7' });
    await reloadApp(page);
    await selectSession(page, target.name);
    await clearComposer(page);
    const composer = page.getByTestId('rich-text-composer');
    await composer.click();
    await page.keyboard.type('race draft');

    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let started;
    const requestStarted = new Promise((resolve) => { started = resolve; });
    let postedSession = null;
    await page.route(`**/api/sessions/${target.id}/queue`, async (route) => {
      if (route.request().method() === 'POST') {
        postedSession = target.id;
        started();
        await gate;
      }
      await route.continue();
    });

    await page.keyboard.press('Control+Shift+F7');
    await withTimeout(requestStarted, 10000, 'queue request start');
    await selectSession(page, other.name);
    release();
    await page.waitForTimeout(800);
    assert.equal(postedSession, target.id);
    assert.equal((await page.getByTestId('rich-text-composer').innerText()).trim(), '');

    const queue = await waitFor(
      () => api('GET', `/api/sessions/${target.id}/queue`),
      (value) => (value.items || []).some((item) => item.text === 'race draft'),
      10000,
      'target queue item after switch',
    );
    const item = queue.items.find((candidate) => candidate.text === 'race draft');
    assert.equal(item.meta.locked, true);
  });

  await runCase(browser, 'queue expand lock all and pause semantics', async ({ page }) => {
    await setShortcuts({
      'queue.togglePanel': 'Mod+Shift+F3',
      'queue.lockAll': 'Mod+Shift+F4',
      'queue.pauseAll': 'Mod+Shift+F6',
    });
    await reloadApp(page);
    await selectSession(page, target.name);
    await page.keyboard.press('Control+Shift+F3');
    await page.getByLabel('Lock all queued messages').first().waitFor({ state: 'visible' });
    await waitFor(() => page.getByLabel('Pause everything').first().isEnabled(),
      (value) => value === true, 5000, 'queue pause control loaded');

    const writes = trackWrites(page);
    const timeline = [];
    let pauseResponseObserved = false;
    evidence.queuePauseTimeline = timeline;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/queue/paused') && request.method() !== 'GET') {
        timeline.push({ event: 'browser-request', paused: request.postDataJSON()?.paused });
      }
    });
    page.on('response', (response) => {
      const request = response.request();
      if (new URL(response.url()).pathname.endsWith('/queue/paused') && request.method() !== 'GET') {
        pauseResponseObserved = true;
        timeline.push({ event: 'browser-response', status: response.status(), paused: request.postDataJSON()?.paused });
      }
    });
    await page.keyboard.press('Control+Shift+F4');
    await waitFor(
      () => writes.filter((entry) => entry.path.endsWith(`/sessions/${target.id}/queue/locks`)),
      (value) => value.length === 1,
      5000,
      'lock-all request',
    );
    assert.deepEqual(JSON.parse(writes.find((entry) => entry.path.endsWith('/queue/locks')).body),
      { locked: true });
    assert.equal(writes.filter((entry) => entry.path.endsWith('/queue/paused')).length, 0,
      'Lock all must not pause the queue');
    let detail = await api('GET', `/api/sessions/${target.id}?view=metadata`);
    assert.equal(detail.queuePaused, false);
    assert.equal(detail.workerStatus, null, 'Lock all must not stop the Worker');
    await waitFor(() => page.getByLabel('Pause everything').first().isEnabled(),
      (value) => value === true, 5000, 'pause control enabled after lock all');

    // A request event is emitted before the server commits. Wait for the
    // actual response within the existing 5s budget before authoritative GET.
    const [pauseResponse] = await Promise.all([
      page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/sessions/${target.id}/queue/paused` &&
        response.request().method() === 'PATCH', { timeout: 5000 }),
      (async () => {
        await page.keyboard.press('Control+Shift+F6');
        await waitFor(
          () => writes.filter((entry) => entry.path.endsWith('/queue/paused')),
          (value) => value.length === 1,
          5000,
          'pause request',
        );
      })(),
    ]);
    assert.equal(pauseResponse.status(), 200);
    assert.deepEqual(JSON.parse(writes.find((entry) => entry.path.endsWith('/queue/paused')).body),
      { paused: true });
    detail = await api('GET', `/api/sessions/${target.id}?view=metadata`);
    timeline.push({ event: 'authoritative-read-after-response', queuePaused: detail.queuePaused, pauseResponseObserved });
    assert.equal(detail.queuePaused, true);
    await waitFor(() => page.getByLabel('Resume everything').first().isEnabled(),
      (value) => value === true, 5000, 'resume control enabled');
    await page.keyboard.press('Control+Shift+F6');
    await waitFor(
      () => api('GET', `/api/sessions/${target.id}?view=metadata`),
      (value) => value.queuePaused === false,
      5000,
      'resume everything',
    );
  });

  await runCase(browser, 'stop report and bell persist across reload', async ({ page }) => {
    await setShortcuts({
      'session.toggleStopReport': 'Mod+Shift+F8',
      'session.toggleNotification': 'Mod+Shift+F9',
    });
    await reloadApp(page);
    await selectSession(page, target.name);
    const card = page.locator(`[data-session-card-id="${target.id}"]`);
    const stop = card.locator('[data-quick-action="stopReport"]');
    const bell = card.locator('[data-quick-action="notification"]');
    // Card semantics: stopReport aria-pressed=true means reports are STOPPED.
    assert.equal(await stop.getAttribute('aria-pressed'), 'false');
    assert.equal(await bell.getAttribute('aria-pressed'), 'true');

    await page.keyboard.press('Control+Shift+F8');
    await waitFor(() => stop.getAttribute('aria-pressed'), (value) => value === 'true',
      5000, 'stop report on');
    await page.keyboard.press('Control+Shift+F9');
    await waitFor(() => bell.getAttribute('aria-pressed'), (value) => value === 'false',
      5000, 'bell off');

    await reloadApp(page);
    await selectSession(page, target.name);
    const reloadedCard = page.locator(`[data-session-card-id="${target.id}"]`);
    assert.equal(await reloadedCard.locator('[data-quick-action="stopReport"]').getAttribute('aria-pressed'),
      'true');
    assert.equal(await reloadedCard.locator('[data-quick-action="notification"]').getAttribute('aria-pressed'),
      'false');

    let detail = await api('GET', `/api/sessions/${target.id}?view=metadata`);
    assert.equal(detail.reportsToManager, false);
    assert.equal(detail.msgBridgeEnabled, false);

    await page.keyboard.press('Control+Shift+F8');
    await waitFor(
      () => reloadedCard.locator('[data-quick-action="stopReport"]').getAttribute('aria-pressed'),
      (value) => value === 'false', 5000, 'stop report restored');
    await page.keyboard.press('Control+Shift+F9');
    await waitFor(
      () => reloadedCard.locator('[data-quick-action="notification"]').getAttribute('aria-pressed'),
      (value) => value === 'true', 5000, 'bell restored');
    detail = await api('GET', `/api/sessions/${target.id}?view=metadata`);
    assert.equal(detail.reportsToManager, true);
    assert.equal(detail.msgBridgeEnabled, true);
  });
} finally {
  await cleanupTerminals();
  await browser.close();
  await writeResults();
}

const failed = results.filter((result) => result.status === 'failed');
console.log(JSON.stringify({
  port,
  evidence,
  passed: results.length - failed.length,
  failed: failed.length,
  results,
}, null, 2));
if (failed.length > 0) process.exitCode = 1;
