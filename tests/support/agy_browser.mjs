import { createRequire } from 'node:module';
import { unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const require = createRequire(new URL('../../packages/web/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const [base, executablePath] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || /:(8767|8768)$/.test(base)) {
  throw new Error('Owned ephemeral loopback server required');
}
const fixtureRoot = process.env.AGY_BROWSER_FIXTURE_ROOT;
if (!fixtureRoot || !isAbsolute(fixtureRoot)) throw new Error('Owned AGY fixture directory required');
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
  async function createAgy(name) {
    await page.getByTitle('New with settings', { exact: true }).click({ timeout: 15000 });
    const modal = page.getByRole('dialog', { name: 'New Session' });
    await expect(modal.getByRole('option', { name: 'AGY (Google Antigravity CLI)' })).toBeAttached();
    await modal.getByRole('combobox', { name: 'Adapter' }).selectOption('agy');
    await modal.getByRole('textbox', { name: 'Session Name', exact: true }).fill(name);
    const creation = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/sessions'
      && r.request().method() === 'POST');
    await modal.getByRole('button', { name: 'Create', exact: true }).click();
    const created = await (await creation).json();
    expect(created.adapter).toBe('agy');
    await expect(modal).toHaveCount(0);
    return created;
  }
  const created = await createAgy('agy-browser');
  const input = page.getByRole('textbox', { name: '消息输入框' });
  await input.fill('approve');
  const settingsButton = page.getByRole('button', { name: 'Session settings', exact: true });
  await settingsButton.click();
  const settings = page.getByRole('region', { name: 'AGY session settings' });
  await settings.getByRole('button', { name: 'Open AGY settings', exact: true }).click();
  const model = settings.getByLabel('Model', { exact: true });
  const effort = settings.getByLabel('Effort', { exact: true });
  const mode = settings.getByLabel('Mode', { exact: true });
  await expect(model).toHaveValue('fixture-small');
  await expect(effort).toHaveValue('quick');
  await model.selectOption('fixture-large');
  await expect(model).toHaveValue('fixture-large');
  await expect(effort).toHaveValue('deep');
  await expect(effort.getByRole('option', { name: 'Quick', exact: true })).toHaveCount(0);
  await input.click();
  await input.press('Alt+Period');
  await settingsButton.click();
  await expect(effort).toHaveValue('max');
  page.once('dialog', (dialog) => void dialog.accept());
  await mode.selectOption('accept-edits');
  await expect(settings.getByText(/denied access/)).toBeVisible();
  await expect(mode).toHaveValue('default');
  page.once('dialog', (dialog) => void dialog.accept());
  await mode.selectOption('plan');
  await expect(mode).toHaveValue('plan');
  await settingsButton.click();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('AGY requests permission', { exact: true })).toBeVisible({ timeout: 12000 });
  await expect(page.getByText('live', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(page.getByText('once', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('AGY requests permission', { exact: true })).toHaveCount(0);
  await input.fill('disconnect');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText(/prompt outcome is unconfirmed/).first()).toBeVisible();
  await settingsButton.click();
  await settings.getByRole('button', { name: 'Reconnect AGY settings', exact: true }).click();
  await expect(model).toHaveValue('fixture-large');
  await expect(effort).toHaveValue('max');
  await expect(mode).toHaveValue('plan');
  const terminalTest = process.env.AGY_BROWSER_TERMINAL === '1';
  if (terminalTest) {
    page.once('dialog', (dialog) => void dialog.accept());
    await settings.getByRole('button', { name: 'Open separate AGY Terminal', exact: true }).click();
    await expect(page.getByText('Separate AGY conversation', { exact: true })).toBeVisible({ timeout: 15000 });
    const screen = page.getByTestId('terminal-screen');
    await expect(screen.locator('.xterm-rows')).toContainText('AGY_STANDALONE_READY', { timeout: 15000 });
    await page.getByRole('button', { name: '取得输入控制权', exact: true }).click();
    await expect(page.getByText(/控制模式/)).toBeVisible();
    await screen.click();
    await page.keyboard.type('fixture-echo');
    await page.keyboard.press('Enter');
    await expect(screen.locator('.xterm-rows')).toContainText('AGY_STANDALONE_INPUT_CONFIRMED');
    page.once('dialog', (dialog) => void dialog.accept());
    const terminalClosed = page.waitForResponse((response) => (
      /\/api\/terminals\/[^/]+\/close$/.test(new URL(response.url()).pathname) &&
      response.request().method() === 'POST'
    ));
    await page.getByRole('button', { name: '终止终端', exact: true }).click();
    expect((await (await terminalClosed).json()).result.status).toBe('exited');
    await page.getByRole('link', { name: 'Back to Chat', exact: true }).click();
    await expect(input).toBeVisible();
    await settingsButton.click();
    await expect(model).toHaveValue('fixture-large');
  }
  await settingsButton.click();
  await input.fill('with image');
  await page.getByLabel('选择客户端附件（系统文件选择器）').setInputFiles({
    name: 'fixture.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDioAAAAASUVORK5CYII=', 'base64'),
  });
  await expect(page.getByLabel('附件 fixture.png', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('Fixture received the image', { exact: true }).first()).toBeVisible();
  await settingsButton.click();
  const windowSize = await page.evaluate(() => (4096).toLocaleString());
  await expect(settings.getByText(`AGY context: 128 / ${windowSize} tokens`)).toBeVisible();
  await settingsButton.click();
  await input.fill('ask-choice');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('AGY needs your input', { exact: true })).toBeVisible();
  await page.getByLabel('Strategy *').selectOption('careful');
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByText('Fixture choice: accept', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('AGY needs your input', { exact: true })).toHaveCount(0);
  await settingsButton.click();
  page.once('dialog', (dialog) => void dialog.accept('agy-browser-fork'));
  const forked = page.waitForResponse((response) => (
    new URL(response.url()).pathname === `/api/sessions/${created.id}/branch`
    && response.request().method() === 'POST'
  ));
  await settings.getByRole('button', { name: 'Fork AGY Session', exact: true }).click();
  const fork = await (await forked).json();
  expect(fork.cliSessionId).toBe('synthetic-fork-1');
  await expect(page.getByText('agy-browser-fork', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Fixture choice: accept', { exact: true }).first()).toBeVisible();
  await expect(settings).toHaveCount(0);
  await input.fill('after browser branch');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('hello after browser branch', { exact: true }).first()).toBeVisible();
  await createAgy('agy-browser-empty-options');
  const needsLogin = join(fixtureRoot, 'needs-login');
  await writeFile(needsLogin, '');
  await settingsButton.click();
  await settings.getByRole('button', { name: 'Open AGY settings', exact: true }).click();
  await expect(settings.getByText(/sign-in required\. Run agy login/)).toBeVisible();
  await expect(settings.getByText(/must-stay-in-runtime/)).toHaveCount(0);
  await unlink(needsLogin);
  await writeFile(join(fixtureRoot, 'no-options'), '');
  await settings.getByRole('button', { name: 'Reconnect AGY settings', exact: true }).click();
  await expect(settings.getByText('AGY did not publish any settings for this Session.')).toBeVisible();
  await expect(model).toHaveCount(0);
  console.log(JSON.stringify({
    launch: executablePath ? 'explicit-chrome' : 'playwright-headless-shell',
    browser: browser.version(), adapter: created.adapter, createClick: true,
    modelChanged: true, effortShortcut: true, modeDeniedThenConfirmed: true,
    sendClick: true, liveTextBeforeApproval: true, approvalClick: true, finalVisible: true,
    recoveredSettings: true, separateTerminalInputAndClose: terminalTest, imageAttached: true,
    contextUsageVisible: true, choiceFormSubmitted: true, forkHistoryAndContinuation: true,
    loginHintAndEmptyConfig: true,
  }));
} finally {
  await browser.close();
}
