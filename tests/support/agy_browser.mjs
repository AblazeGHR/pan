import { createRequire } from 'node:module';

const require = createRequire(new URL('../../packages/web/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const [base, executablePath] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || /:(8767|8768)$/.test(base)) {
  throw new Error('Owned ephemeral loopback server required');
}
let password = '';
for await (const chunk of process.stdin) password += chunk;
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
  await context.route('**/*', (route) => {
    if (new URL(route.request().url()).origin === base) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(base + '/react/');
  await page.getByLabel('管理员密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  password = '';
  await page.getByTitle('New with settings', { exact: true }).click({ timeout: 15000 });
  const modal = page.getByRole('dialog', { name: 'New Session' });
  await expect(modal.getByRole('option', { name: 'AGY (Google Antigravity CLI)' })).toBeAttached();
  await modal.getByRole('combobox', { name: 'Adapter' }).selectOption('agy');
  await modal.getByRole('textbox', { name: 'Session Name', exact: true }).fill('agy-browser');
  const creation = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/sessions'
    && r.request().method() === 'POST');
  await modal.getByRole('button', { name: 'Create', exact: true }).click();
  const created = await (await creation).json();
  expect(created.adapter).toBe('agy');
  const input = page.getByRole('textbox', { name: '消息输入框' });
  await input.fill('approve');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('AGY requests permission', { exact: true })).toBeVisible({ timeout: 12000 });
  await expect(page.getByText('live', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(page.getByText('once', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('AGY requests permission', { exact: true })).toHaveCount(0);
  console.log(JSON.stringify({
    launch: executablePath ? 'explicit-chrome' : 'playwright-headless-shell',
    browser: browser.version(), adapter: created.adapter, createClick: true,
    sendClick: true, liveTextBeforeApproval: true, approvalClick: true, finalVisible: true,
  }));
} finally {
  await browser.close();
}
