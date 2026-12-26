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
  page.setDefaultTimeout(10000);
  await page.goto(base + '/react/');
  await page.getByLabel('管理员密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  password = '';
  const terminalLaunches = [];
  const modeWrites = [];
  const unexpectedDialogs = [];
  let namingFork = false;
  page.on('dialog', async (dialog) => {
    if (namingFork && dialog.type() === 'prompt') {
      namingFork = false;
      await dialog.accept('agy-browser-fork');
    } else {
      unexpectedDialogs.push(dialog.message());
      await dialog.dismiss();
    }
  });
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/agy-standalone')) terminalLaunches.push(request.method());
    if (/^\/api\/sessions\/[^/]+$/.test(path) && request.method() === 'PATCH') {
      const body = request.postDataJSON();
      if ('permissionMode' in body) modeWrites.push({ path, body });
    }
  });
  async function createAgy(name, { configure = false, previousCbcDraft = false, newDirectory = false,
    modeValue } = {}) {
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
    if (configure) {
      const model = modal.getByRole('combobox', { name: 'Model', exact: true });
      const effort = modal.getByRole('combobox', { name: 'Effort / Thinking Level', exact: true });
      const mode = modal.getByRole('combobox', { name: 'Mode', exact: true });
      await expect(model.getByRole('option', { name: 'Fixture Small' })).toBeAttached();
      await expect(model).toHaveValue('');
      await expect(mode.locator('option:checked')).toHaveText('Inherit Plan');
      await model.selectOption('fixture-large');
      await expect(effort.getByRole('option', { name: 'Quick', exact: true })).toHaveCount(0);
      await effort.selectOption('deep');
      if (modeValue) {
        await mode.selectOption(modeValue);
        expect(unexpectedDialogs).toEqual([]);
        await expect(mode).toHaveValue(modeValue);
      }
    }
    const directory = newDirectory ? join(fixtureRoot, 'workdirs', 'new-browser-workdir') : undefined;
    if (directory) await modal.getByTestId('new-session-workdir-input').fill(directory);
    const creation = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/sessions'
      && r.request().method() === 'POST');
    const [response] = await Promise.all([creation, (async () => {
      await modal.getByRole('button', { name: 'Create', exact: true }).click();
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
    for (const key of ['alwaysThinkingEnabled', 'modelContextWindow',
      'modelAutoCompactTokenLimit', 'outputMode', 'nativeControl']) expect(body).not.toHaveProperty(key);
    if (modeValue) expect(body.permissionMode).toBe(modeValue);
    else expect(body).not.toHaveProperty('permissionMode');
    expect(body).not.toHaveProperty('prepareAgySettings');
    if (configure) {
      expect(body.model).toBe('fixture-large');
      expect(body.effort).toBe('deep');
    } else {
      expect(body).not.toHaveProperty('model');
      expect(body).not.toHaveProperty('effort');
    }
    if (directory) {
      expect(body.workdir).toBe(directory);
      expect((await stat(directory)).isDirectory()).toBe(true);
    }
    const created = await response.json();
    expect(created.adapter).toBe('agy');
    await expect(modal).toHaveCount(0);
    return created;
  }
  const created = await createAgy('agy-browser', { configure: true, previousCbcDraft: true });
  const path = '/api/sessions/' + created.id;
  const configuration = await page.request.get(base + path + '?view=metadata');
  const savedConfiguration = await configuration.json();
  expect(savedConfiguration.runtimeSettings.status).toBe('unopened');
  expect(savedConfiguration.model).toBe('fixture-large');
  expect(savedConfiguration.effort).toBe('deep');
  async function wire() {
    const text = await readFile(join(fixtureRoot, 'wire.jsonl'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }
  const priorWire = await wire();
  expect(priorWire.some((entry) => entry.catalog && entry.method === 'session/new')).toBe(true);
  expect(priorWire.filter((entry) => entry.method === 'session/prompt')).toEqual([]);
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
  const toolbarMode = page.locator('[data-perm-pill]').getByRole('button');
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
  await expect(mode).toHaveValue('plan');
  await expect(settings.getByRole('button', { name: 'Connect to AGY' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Separate AGY Terminal/ })).toHaveCount(0);
  expect((await wire()).filter((entry) => entry.method === 'session/prompt')).toEqual([]);
  await settingsButton.click();
  function nextModeReceipt(sessionPath, value) {
    return page.waitForResponse((r) => new URL(r.url()).pathname === sessionPath
      && r.request().method() === 'PATCH' && r.request().postDataJSON().permissionMode === value);
  }
  await expect(toolbarMode).toHaveText('Plan');
  await toolbarMode.click();
  const offlineModeReceipt = nextModeReceipt(path, 'default');
  await page.locator('[data-permission-menu]').getByText('Default', { exact: true }).click();
  expect(unexpectedDialogs).toEqual([]);
  expect((await (await offlineModeReceipt).json()).permissionMode).toBe('default');
  await expect(toolbarMode).toHaveText('Default');
  expect((await (await page.request.get(base + path + '?view=metadata')).json()).permissionMode).toBe('default');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('AGY requests permission', { exact: true })).toBeVisible({ timeout: 12000 });
  await expect(page.getByText('live', { exact: true }).first()).toBeVisible();
  const beforeFirstPrompt = (await wire()).filter((entry) => !entry.catalog && entry.method)
    .map((entry) => [entry.method, entry.params?.configId, entry.params?.value]);
  expect(beforeFirstPrompt).toEqual([
    ['initialize', undefined, undefined], ['session/new', undefined, undefined],
    ['session/set_config_option', 'model', 'fixture-large'],
    ['session/set_config_option', 'mode', 'default'],
    ['session/set_config_option', 'thought_level', 'max'], ['session/prompt', undefined, undefined],
  ]);
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(page.getByText('once', { exact: true }).first()).toBeVisible();
  await settingsButton.click();
  await expect(mode).toHaveValue('default');
  const deniedModeReceipt = nextModeReceipt(path, 'accept-edits');
  await mode.selectOption('accept-edits');
  expect(unexpectedDialogs).toEqual([]);
  expect((await (await deniedModeReceipt).json()).outcome).toBe('rejected');
  await expect(settings.getByText(/denied access/)).toBeVisible();
  await expect(mode).toHaveValue('default');
  const hold = join(fixtureRoot, 'hold-config');
  const release = join(fixtureRoot, 'release-config');
  await writeFile(hold, '');
  const modeReceipt = nextModeReceipt(path, 'plan');
  await mode.selectOption('plan');
  expect(unexpectedDialogs).toEqual([]);
  await expect.poll(async () => {
    const response = await page.request.get(base + path + '?view=metadata');
    return (await response.json()).runtimeSettings?.pending;
  }).toBe(true);
  await matureCard.click();
  await expect(page.getByTestId('topbar-session-name')).toHaveText('cbc-browser-reference');
  await expect(page.getByRole('button', { name: 'Terminal TUI', exact: true })).toBeVisible();
  await writeFile(release, '');
  expect((await (await modeReceipt).json()).outcome).toBe('confirmed');
  await unlink(hold);
  await unlink(release);
  const matureAfter = await page.request.get(base + '/api/sessions/' + matureSession.id + '?view=metadata');
  expect((await matureAfter.json()).model).toBe(selectedMatureModel);
  await card.click();
  await input.fill('disconnect');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText(/prompt outcome is unconfirmed/).first()).toBeVisible();
  await settingsButton.click();
  await settings.getByRole('button', { name: 'Refresh session settings', exact: true }).click();
  await expect(model).toBeVisible();
  await expect(effort).toHaveValue('max');
  await expect(mode).toHaveValue('plan');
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
  await input.fill('deny');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('AGY requests permission', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Deny', exact: true }).click();
  await expect(page.getByText('AGY requests permission', { exact: true })).toHaveCount(0);
  await input.fill('ask-choice');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByText('AGY needs your input', { exact: true })).toBeVisible();
  await page.getByLabel('Strategy *').selectOption('careful');
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByText('Fixture choice: accept', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('AGY needs your input', { exact: true })).toHaveCount(0);
  await card.hover();
  await actions.click();
  namingFork = true;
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
  const narrow = await createAgy('agy-browser-narrow', {
    configure: true, newDirectory: true, modeValue: 'default',
  });
  const narrowPath = '/api/sessions/' + narrow.id;
  await settingsButton.click();
  await expect(mode).toHaveValue('default');
  const narrowReceipt = nextModeReceipt(narrowPath, 'plan');
  await mode.selectOption('plan');
  expect(unexpectedDialogs).toEqual([]);
  expect((await (await narrowReceipt).json()).permissionMode).toBe('plan');
  await expect(mode).toHaveValue('plan');
  async function reloadNarrowSettings() {
    await page.reload();
    await page.getByTitle('Toggle sidebar', { exact: true }).click();
    await page.locator('[data-session-card-id="' + narrow.id + '"]').click();
    await page.getByTestId('mobile-sidebar-close').click();
    await expect(page.getByTestId('topbar-session-name')).toHaveText('agy-browser-narrow');
    await settingsButton.click();
  }
  await reloadNarrowSettings();
  await expect(mode).toHaveValue('plan');
  await expect(page.getByRole('button', { name: /Separate AGY Terminal/ })).toHaveCount(0);
  expect(terminalLaunches).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  // Seed the negotiated preview through its existing API so the selection runs
  // through Settings with the revision and the Plan already saved above.
  await writeFile(join(fixtureRoot, 'preview-options'), '');
  const opened = await page.evaluate(async (path) => {
    const response = await fetch(path + '/agy-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'open', requestId: 'a00123456789abcdef0123456789abcd' }),
    });
    return { status: response.status, outcome: (await response.json()).outcome };
  }, narrowPath);
  expect(opened).toEqual({ status: 200, outcome: 'confirmed' });
  const preview = await (await page.request.get(base + narrowPath + '/agy-settings')).json();
  expect(preview.status).toBe('preview');
  await expect(settings.getByText(/Preview from AGY/)).toBeVisible();
  await expect(mode).toHaveValue('plan');
  const previewReceipt = nextModeReceipt(narrowPath, 'default');
  await mode.selectOption('default');
  expect(unexpectedDialogs).toEqual([]);
  expect((await (await previewReceipt).json()).outcome).toBe('confirmed');
  await expect(mode).toHaveValue('default');
  const afterPreview = await (await page.request.get(base + narrowPath + '?view=metadata')).json();
  expect(afterPreview.permissionMode).toBe('default');
  expect(afterPreview.model).toBe('fixture-large');
  expect(afterPreview.effort).toBe('deep');
  expect(afterPreview.runtimeSettings.status).toBe('ready');
  await reloadNarrowSettings();
  await expect(mode).toHaveValue('default');
  await expect(effort).toHaveValue('deep');
  expect(modeWrites.map(({ path, body }) => [path, body.permissionMode, body.runtimeSettings?.confirmMode])).toEqual([
    [path, 'default', undefined],
    [path, 'accept-edits', true],
    [path, 'plan', true],
    [narrowPath, 'plan', undefined],
    [narrowPath, 'default', true],
  ]);
  expect(modeWrites.at(-1).body.runtimeSettings).toMatchObject({
    workerId: preview.workerId, generation: preview.generation, connectionId: preview.connectionId,
    revision: preview.revision,
  });
  expect(unexpectedDialogs).toEqual([]);
  console.log(JSON.stringify({
    launch: executablePath ? 'explicit-chrome' : 'playwright-headless-shell',
    browser: browser.version(), adapter: created.adapter, createClick: true,
    modelChanged: true, effortShortcut: true, modeDeniedThenConfirmed: true,
    matureSettingsRoundTrip: true, delayedModeReceiptAfterSwitch: true, draftRestored: true,
    adapterDraftIsolatedInPost: true, narrowDirectoryConfirmed: true,
    sendClick: true, liveTextBeforeApproval: true, approvalClick: true, finalVisible: true,
    recoveredSettings: true, separateTerminalAbsent: true, imageAttached: true,
    contextUsageVisible: true, choiceFormSubmitted: true, forkHistoryAndContinuation: true,
    narrowSettings: true, modeDialogs: unexpectedDialogs.length, modePatchCount: modeWrites.length,
    previewModeApplied: true, permissionDenied: true,
  }));
} finally {
  await browser.close();
}
