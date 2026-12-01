import { chromium, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

const [base, out, phase = 'login'] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || /:(8767|8768)$/.test(base)) throw Error('Owned dynamic port required');
if (!process.env.PAN_TEST_AUTH_PASSWORD) throw Error('Owned test password required');
await fs.mkdir(out, { recursive: true });
const profile = path.join(out, 'tmp-browser-profile');
const errors = [];
const launch = () => chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1280, height: 850 } });
let context = await launch();
let blockedSockets = 0;
if (phase === 'http401') {
  await context.routeWebSocket(/.*/, () => { blockedSockets += 1; });
}
let page = context.pages()[0] || await context.newPage();
page.on('pageerror', error => errors.push(error.message));
const checks = {};
// Deliberately bounded metadata only: no URLs, IDs, headers or bodies.
const timeline = [];
let sequence = 0;
const record = (kind, fields = {}) => {
  if (timeline.length < 1024) timeline.push({ sequence: ++sequence, kind, ...fields });
};
const observe = page => {
  const requests = new WeakMap();
  const category = url => {
    const pathname = new URL(url).pathname;
    return ['/api/automation/login', '/api/automation/logout', '/api/automation/session'].includes(pathname)
      ? pathname.split('/').at(-1) : pathname.startsWith('/api/') ? 'protected-api' : null;
  };
  page.on('request', request => {
    const endpoint = category(request.url());
    if (!endpoint) return;
    const order = ++sequence;
    requests.set(request, order);
    record('request', { request: order, endpoint, method: request.method() });
  });
  page.on('response', response => {
    const order = requests.get(response.request());
    if (order !== undefined) record('response', { request: order, status: response.status() });
  });
  page.on('requestfailed', request => {
    const order = requests.get(request);
    if (order !== undefined) record('request-failed', { request: order });
  });
  page.on('websocket', socket => {
    record('socket-created');
    socket.on('close', () => record('socket-closed'));
  });
};
record('phase', { phase });
observe(page);
try {
  await page.goto(base + '/react');
  if (phase === 'login') {
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toBeVisible();
    await page.goto(base + '/react/');
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toBeVisible();
    await page.goto(base + '/react/jobs?owned=1');
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/react/jobs');
    expect(new URL(page.url()).search).toBe('?owned=1');
    const denied = await page.request.get(base + '/api/sessions');
    expect(denied.status()).toBe(401);
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 850 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: path.join(out, `login-${width}.png`) });
    }
    await page.getByLabel('管理员密码', { exact: true }).fill(process.env.PAN_TEST_AUTH_PASSWORD);
    const loggedIn = page.waitForResponse(r => r.url() === base + '/api/automation/login' && r.request().method() === 'POST');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    expect((await loggedIn).status()).toBe(200);
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe('/react/jobs');
    await page.reload();
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toHaveCount(0);
    expect((await page.request.get(base + '/api/sessions')).status()).toBe(200);
    const cookies = await context.cookies();
    const session = cookies.find(c => c.name === 'pan_automation_session');
    expect(session?.httpOnly).toBe(true);
    expect(session?.expires).toBeGreaterThan(Date.now() / 1000 + 29 * 86400);
    const storage = await page.evaluate(() => ({ local: Object.values(localStorage), session: Object.values(sessionStorage), cookie: document.cookie }));
    expect(JSON.stringify(storage)).not.toContain(process.env.PAN_TEST_AUTH_PASSWORD);
    expect(storage.cookie).not.toContain('pan_automation_session');
    checks.login = true;
    await context.close();
    context = await launch();
    page = context.pages()[0] || await context.newPage();
    observe(page);
    record('browser-reopened');
    await page.goto(base + '/react/');
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toHaveCount(0);
    expect((await page.request.get(base + '/api/sessions')).status()).toBe(200);
    checks.browserReopen = true;
    await page.screenshot({ path: path.join(out, 'authenticated.png') });
  } else if (phase === 'http401') {
    await page.goto(base + '/react/jobs');
    await expect(page.getByRole('heading', { name: 'Jobs', exact: true })).toBeVisible();
    await expect.poll(() => blockedSockets).toBeGreaterThan(0);
    // Revoke the actual cookie through the owned server; the browser's WS
    // connections are intercepted before opening and cannot report 4401.
    const revoked = await page.request.post(base + '/api/automation/logout', { headers: { Origin: base } });
    expect(revoked.status()).toBe(200);
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toHaveCount(0);
    const denied = page.waitForResponse(r => r.url().includes('/api/') && r.status() === 401);
    await page.getByRole('button', { name: 'Back to Chat', exact: true }).click();
    expect((await denied).status()).toBe(401);
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toBeVisible();
    await page.getByLabel('管理员密码', { exact: true }).fill(process.env.PAN_TEST_AUTH_PASSWORD);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toHaveCount(0);
    expect((await page.request.get(base + '/api/sessions')).status()).toBe(200);
    checks.http401Recovery = true;
    checks.interceptedWebSockets = blockedSockets;
  } else if (phase === 'restart') {
    expect((await page.request.get(base + '/api/sessions')).status()).toBe(200);
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toHaveCount(0);
    checks.coldRestart = true;
    const logout = await page.evaluate(async () => (await fetch('/api/automation/logout', { method: 'POST' })).status);
    expect(logout).toBe(200);
    // Existing WS revocation brings the boundary back without a navigation.
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toBeVisible({ timeout: 6000 });
    expect((await page.request.get(base + '/api/sessions')).status()).toBe(401);
    await page.getByLabel('管理员密码', { exact: true }).fill(process.env.PAN_TEST_AUTH_PASSWORD);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toHaveCount(0);
    expect((await page.request.get(base + '/api/sessions')).status()).toBe(200);
    checks.logout = true;
  }
  expect(errors).toEqual([]);
} catch (error) {
  console.error(JSON.stringify({ phase, diagnosticTimeline: timeline }));
  throw error;
} finally {
  if (!page.isClosed()) {
    await page.screenshot({ path: path.join(out, `last-${phase}.png`) });
    await fs.writeFile(path.join(out, `layout-${phase}.json`), JSON.stringify(await page.evaluate(() =>
      [...document.querySelectorAll('html,body,#root,main,section,h1')].map(node => ({
        tag: node.tagName, classes: node.className, rect: node.getBoundingClientRect().toJSON(),
        display: getComputedStyle(node).display, visibility: getComputedStyle(node).visibility,
      }))), null, 2));
  }
  await context.close();
  await fs.writeFile(path.join(out, `browser-${phase}.json`), JSON.stringify({ phase, checks, errors, diagnosticTimeline: timeline }, null, 2));
}
