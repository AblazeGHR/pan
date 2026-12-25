import { createRequire } from 'node:module';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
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
  async function createAgy(name, { configure = false, previousCbcDraft = false, newDirectory = false } = {}) {
    const sidebar = page.getByTitle('Toggle sidebar', { exact: true });
    if (page.viewportSize().width < 768) {
      await sidebar.click();
    }
    await page.getByTitle('New with settings', { exact: true }).click({ timeout: 15000 });
    const modal = page.getByRole('dialog', { name: 'New Session' });
    await expect(modal.getByRole('option', { name: 'AGY (Google Antigravity CLI)' })).toBeAttached();
    const picker = modal.getByRole('combobox', { name: 'Adapter' });
    if (configure) await modal.getByRole('tab', { name: 'Advanced' }).click();
    if (previousCbcDraft) {
      await picker.selectOption('cbc');
      const chooseFirst = async (label) => {
        const select = modal.getByRole('combobox', { name: label, exact: true });
        const value = await select.locator('option:not([value=""])').first().getAttribute('value');
        await select.selectOption(value);
      };
      await chooseFirst('Model');
      await chooseFirst('Permission Mode');
      await chooseFirst('Effort / Thinking Level');
      await modal.getByRole('combobox', { name: 'Always Thinking', exact: true }).selectOption('false');
    }
    await picker.selectOption('agy');
    await modal.getByRole('textbox', { name: 'Session Name', exact: true }).fill(name);
    const directory = newDirectory ? join(fixtureRoot, 'workdirs', 'new-browser-workdir') : undefined;
    if (directory) await modal.getByTestId('new-session-workdir-input').fill(directory);
    const creation = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/sessions'
      && r.request().method() === 'POST');
    const [response] = await Promise.all([creation, (async () => {
      await modal.getByRole('button', { name: configure ? 'Create to configure' : 'Create', exact: true }).click();
      if (directory) {
        const confirm = page.getByRole('dialog', { name: 'Create Working Directory' });
        await expect(confirm).toBeVisible();
        expect(await stat(directory).then(() => false, (error) => error.code === 'ENOENT')).toBe(true);
        const [made] = await Promise.all([
          page.waitForResponse((r) => new URL(r.url()).pathname === '/api/directories' && r.request().method() === 'POST'),
          confirm.getByRole('button', { name: 'Create Directory' }).click(),
        ]);
        expect(made.status()).toBe(200);
      }
    })()]);
    const body = response.request().postDataJSON();
    for (const key of ['model', 'permissionMode', 'effort', 'alwaysThinkingEnabled', 'modelContextWindow',
      'modelAutoCompactTokenLimit', 'outputMode', 'nativeControl']) expect(body).not.toHaveProperty(key);
    if (configure) expect(body.prepareAgySettings).toBe(true);
    if (directory) {
      expect(body.workdir).toBe(directory);
      expect((await stat(directory)).isDirectory()).toBe(true);
    }
    const created = await response.json();
    expect(created.adapter).toBe('agy');
    if (!configure) await expect(modal).toHaveCount(0);
    return { created, modal };
  }
  const { created, modal } = await createAgy('agy-browser', { configure: true, previousCbcDraft: true });
  const path = '/api/sessions/' + created.id;
  const configuration = await page.request.get(base + path + '?view=metadata');
  expect((await configuration.json()).runtimeSettings.status).toBe('unopened');
  const priorWire = await readFile(join(fixtureRoot, 'wire.jsonl'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  expect(priorWire.trim()).toBe('');
  await modal.getByRole('button', { name: 'Connect to AGY', exact: true }).click();
  const initialModel = modal.getByRole('combobox', { name: 'Model', exact: true });
  const initialEffort = modal.getByRole('combobox', { name: 'Effort / Thinking Level', exact: true });
  await expect(initialModel).toHaveValue('fixture-small');
  await expect(initialEffort).toHaveValue('quick');
  await initialModel.selectOption('fixture-large');
  await expect(initialModel).toHaveValue('fixture-large');
  await expect(initialEffort).toHaveValue('deep');
  await expect(initialEffort.getByRole('option', { name: 'Quick', exact: true })).toHaveCount(0);
  await modal.getByRole('button', { name: 'Finish', exact: true }).click();
  const input = page.getByRole('textbox', { name: '消息输入框' });
  await input.fill('approve');
  const card = page.locator('[data-session-card-id="' + created.id + '"]');
  await page.getByTitle('New with settings', { exact: true }).click();
  const mature = page.getByRole('dialog', { name: 'New Session' });
  await mature.getByRole('combobox', { name: 'Adapter' }).selectOption('cbc');
  await mature.getByRole('textbox', { name: 'Session Name', exact: true }).fill('cbc-browser-reference');
  await mature.getByRole('tab', { name: 'Advanced' }).click();
  const matureModel = mature.getByRole('combobox', { name: 'Model', exact: true });
  const selectedMatureModel = await matureModel.locator('option:not([value=""])').first().getAttribute('value');
  expect(selectedMatureModel).toBeTruthy();
  await matureModel.selectOption(selectedMatureModel);
  const matureResponse = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/sessions'
    && r.request().method() === 'POST');
  await mature.getByRole('button', { name: 'Create', exact: true }).click();
  const matureSession = await (await matureResponse).json();
  expect(matureSession.adapter).toBe('cbc');
  expect(matureSession.model).toBe(selectedMatureModel);
  const matureCard = page.locator('[data-session-card-id="' + matureSession.id + '"]');
  await expect(matureCard).toBeVisible();
  await card.click();
  await expect(input).toHaveText('approve');
  const settingsButton = page.getByRole('button', { name: 'Session settings', exact: true });
  const settings = page.locator('div[data-settings-popover][style*="position: fixed"]');
  const toolbarModel = page.locator('[data-model-pill]').getByRole('button');
  const toolbarEffort = page.locator('select[title="Effort"]');
  await expect(toolbarModel).toHaveText(/Fixture Large/);
  await expect(toolbarEffort).toHaveValue('deep');
  const model = settings.getByRole('button', { name: /Fixture Large/ });
  const effort = settings.getByRole('combobox', { name: 'Effort', exact: true });
  const mode = settings.getByRole('combobox', { name: 'Mode', exact: true });
  await input.click();
  await input.press('Alt+Period');
  await settingsButton.click();
  await expect(effort).toHaveValue('max');
  await expect(input).toHaveText('approve');
  page.once('dialog', (dialog) => void dialog.accept());
  await mode.selectOption('accept-edits');
  await expect(settings.getByText(/denied access/)).toBeVisible();
  await expect(mode).toHaveValue('default');
  page.once('dialog', (dialog) => void dialog.dismiss());
  await mode.selectOption('plan');
  await expect(mode).toHaveValue('default');
  const hold = join(fixtureRoot, 'hold-config');
  const release = join(fixtureRoot, 'release-config');
  await writeFile(hold, '');
  page.once('dialog', (dialog) => void dialog.accept());
  const sentMode = page.waitForRequest((r) => new URL(r.url()).pathname === path && r.method() === 'PATCH');
  const modeReceipt = page.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().method() === 'PATCH');
  await mode.selectOption('plan');
  await sentMode;
  await expect.poll(async () => {
    const response = await page.request.get(base + path + '?view=metadata');
    return (await response.json()).runtimeSettings?.pending;
  }).toBe(true);
  await matureCard.click();
  await expect(page.getByTestId('topbar-session-name')).toHaveText('cbc-browser-reference');
  await writeFile(release, '');
  expect((await (await modeReceipt).json()).outcome).toBe('confirmed');
  await unlink(hold);
  await unlink(release);
  const matureAfter = await page.request.get(base + '/api/sessions/' + matureSession.id + '?view=metadata');
  expect((await matureAfter.json()).model).toBe(selectedMatureModel);
  await card.click();
  await expect(input).toHaveText('approve');
  await settingsButton.click();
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
  await settings.getByRole('button', { name: 'Reconnect AGY', exact: true }).click();
  await expect(model).toBeVisible();
  await expect(effort).toHaveValue('max');
  await expect(mode).toHaveValue('plan');
  const terminalTest = process.env.AGY_BROWSER_TERMINAL === '1';
  if (terminalTest) {
    await settingsButton.click();
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'Separate AGY Terminal', exact: true }).click();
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
    const backToChat = page.getByRole('link', { name: 'Back to Chat', exact: true });
    expect(new URL(await backToChat.getAttribute('href'), base).searchParams.get('session')).toBe(created.id);
    await backToChat.click();
    await expect(input).toBeVisible();
    await settingsButton.click();
    await expect(model).toBeVisible();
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
  const actions = card.getByRole('button', { name: 'Session actions' });
  await card.hover();
  await actions.click();
  await page.getByRole('button', { name: 'Details', exact: true }).click();
  const details = page.getByRole('dialog', { name: 'Session Details' });
  await details.getByRole('button', { name: /Usage/ }).click();
  const windowSize = await page.evaluate(() => (4096).toLocaleString());
  await expect(details.getByText(new RegExp('AGY context: 128 / ' + windowSize + ' tokens'))).toBeVisible();
  await page.keyboard.press('Escape');
  await input.fill('ask-choice');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('AGY needs your input', { exact: true })).toBeVisible();
  await page.getByLabel('Strategy *').selectOption('careful');
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByText('Fixture choice: accept', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('AGY needs your input', { exact: true })).toHaveCount(0);
  await card.hover();
  await actions.click();
  page.once('dialog', (dialog) => void dialog.accept('agy-browser-fork'));
  const forked = page.waitForResponse((response) => (
    new URL(response.url()).pathname === `/api/sessions/${created.id}/branch`
    && response.request().method() === 'POST'
  ));
  await page.getByRole('button', { name: 'Branch', exact: true }).click();
  const fork = await (await forked).json();
  expect(fork.cliSessionId).toBe('synthetic-fork-1');
  const forkCard = page.locator('[data-session-card-id="' + fork.id + '"]');
  await expect(forkCard).toBeVisible();
  await forkCard.click();
  await expect(page.getByText('Fixture choice: accept', { exact: true }).first()).toBeVisible();
  await expect(settings).toHaveCount(0);
  await input.fill('after browser branch');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('hello after browser branch', { exact: true }).first()).toBeVisible();
  await page.setViewportSize({ width: 390, height: 780 });
  const narrow = (await createAgy('agy-browser-empty-options', { configure: true, newDirectory: true })).modal;
  const needsLogin = join(fixtureRoot, 'needs-login');
  await writeFile(needsLogin, '');
  await narrow.getByRole('button', { name: 'Connect to AGY', exact: true }).click();
  await expect(narrow.getByText(/sign-in required\. Run agy login/)).toBeVisible();
  await expect(narrow.getByText(/must-stay-in-runtime/)).toHaveCount(0);
  await unlink(needsLogin);
  await writeFile(join(fixtureRoot, 'no-options'), '');
  await narrow.getByRole('button', { name: 'Reconnect AGY', exact: true }).click();
  await expect(narrow.getByText('AGY did not publish any settings for this Session.')).toBeVisible();
  await expect(toolbarModel).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await narrow.getByRole('button', { name: 'Finish', exact: true }).click();
  await expect(narrow).toHaveCount(0);
  await settingsButton.click();
  await expect(settings.getByText('AGY did not publish any settings for this Session.')).toBeVisible();
  console.log(JSON.stringify({
    launch: executablePath ? 'explicit-chrome' : 'playwright-headless-shell',
    browser: browser.version(), adapter: created.adapter, createClick: true,
    modelChanged: true, effortShortcut: true, modeDeniedThenConfirmed: true,
    matureSettingsRoundTrip: true, delayedModeReceiptAfterSwitch: true, draftRestored: true,
    adapterDraftIsolatedInPost: true, narrowDirectoryConfirmed: true,
    sendClick: true, liveTextBeforeApproval: true, approvalClick: true, finalVisible: true,
    recoveredSettings: true, separateTerminalInputAndClose: terminalTest, imageAttached: true,
    contextUsageVisible: true, choiceFormSubmitted: true, forkHistoryAndContinuation: true,
    loginHintAndEmptyConfig: true,
  }));
} finally {
  await browser.close();
}
