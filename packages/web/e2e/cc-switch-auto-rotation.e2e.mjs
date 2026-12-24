/* Real production build in isolated Chromium against an owned Pan HTTP host.
 * All account data/QQ/OS transport are simulated by the Python host fixture. */
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const base = process.env.PAN_TEST_BASE;
const evidence = process.env.PAN_TEST_EVIDENCE;
assert.ok(base && evidence);
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ headless: true });
const errors = [];
const outcomes = [];
const interactions = [];

// Production React in real Chromium; only the synthetic long-list transport is
// substituted. The two-account checks below still persist through the real host.
async function verifyAccountDragging(context) {
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const actionBase = `${base}/api/plugins/cc-switch-bridge/panels/accounts/actions/`;
  const result = await context.request.post(actionBase + 'list', { headers: { Origin: base }, data: { arguments: { app: 'codex' } } });
  const seed = (await result.json()).structuredContent;
  let state = { ...seed, providers: Array.from({ length: 28 }, (_, i) => ({ ...seed.providers[1], id: `drag-${i}`,
    name: `Drag account ${String(i).padStart(2, '0')}`, isCurrent: false })) };
  let writes = [], failure = null, releaseRead = null;
  await page.route(actionBase + 'list', async route => {
    if (releaseRead) await releaseRead;
    await route.fulfill({ json: { structuredContent: state } });
  });
  await page.route(actionBase + 'order', async route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    assert.equal(body.arguments.expectedRevision, state.revision);
    assert.ok(body.requestId);
    if (failure) {
      await route.fulfill({ json: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: failure, message: failure } }) }] } });
      return;
    }
    state = { ...state, revision: state.revision + 1,
      providers: body.arguments.ids.map(id => state.providers.find(p => p.id === id)) };
    await route.fulfill({ json: { structuredContent: state } });
  });
  const rows = page.getByRole('listitem');
  const preview = page.getByTestId('account-order-preview');
  const insertion = page.getByTestId('account-order-insertion');
  const handle = i => rows.nth(i).getByRole('button', { name: /^调整/ });
  const scrollport = page.locator('section').filter({ has: page.getByRole('heading', { name: 'CC Switch', exact: true }) }).first();
  const navigateForDragging = async navigate => {
    const diagnostic = page.waitForResponse(response => response.url() === `${base}/api/cli/status`);
    await navigate();
    const status = await (await diagnostic).json();
    // The asynchronously loaded CLI banner sits above the list. Let it take
    // its space before sampling pointer coordinates for a real drag.
    if (status.adapters.some(adapter => !adapter.available)) {
      await expect(page.getByRole('alert').filter({ hasText: /部分 Agent CLI 不可用|未检测到可用 Agent CLI/ })).toBeVisible();
    }
  };
  const begin = async i => {
    await handle(i).scrollIntoViewIfNeeded();
    const b = await handle(i).boundingBox(); assert.ok(b);
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    return b.x + b.width / 2;
  };
  const moveTo = async (x, i, after = false) => {
    const b = await rows.nth(i).boundingBox(); assert.ok(b);
    await page.mouse.move(x, after ? b.y + b.height - 2 : b.y + 2, { steps: 5 });
    await expect(preview).toBeVisible();
    await expect(insertion).toBeVisible();
  };
  const clean = async () => {
    await expect(preview).toHaveCount(0); await expect(insertion).toHaveCount(0);
    assert.equal(await rows.evaluateAll(nodes => nodes.some(n => /opacity-70|ring-2/.test(n.className))), false);
  };
  const rowInList = i => rows.nth(i).evaluate(row => {
    const rect = row.getBoundingClientRect();
    const list = row.closest('ul').getBoundingClientRect();
    return { x: rect.x - list.x, y: rect.y - list.y, width: rect.width, height: rect.height };
  });
  try {
    await page.setViewportSize({ width: 1100, height: 850 });
    await navigateForDragging(() => page.goto(`${base}/react/plugins/cc-switch-bridge/accounts`));
    await expect(rows).toHaveCount(28);
    await expect(handle(0)).toBeEnabled();
    let x = await begin(0);
    const before = await rowInList(1);
    await moveTo(x, 1, true);
    await expect(preview).toContainText('第 2 位');
    assert.deepEqual(await rowInList(1), before, 'preview must not rearrange rows within the list');
    await page.screenshot({ path: path.join(evidence, 'drag-desktop-insertion.png') });
    await page.mouse.up(); await expect.poll(() => writes.length).toBe(1); await clean();
    await expect(rows.first().getByRole('heading')).toHaveText('Drag account 01');
    x = await begin(1); await moveTo(x, 0);
    await page.mouse.up(); await expect.poll(() => writes.length).toBe(2); await clean();
    await expect(rows.first().getByRole('heading')).toHaveText('Drag account 00');
    await navigateForDragging(() => page.reload()); await expect(handle(0)).toBeEnabled();
    await expect(rows.first().getByRole('heading')).toHaveText('Drag account 00');

    // A side-panel release cancels, but leaving and returning while held works.
    x = await begin(0); await moveTo(x, 1, true);
    await page.mouse.move(5, 200); await expect(preview).toContainText('移回列表');
    await page.mouse.up(); await clean(); assert.equal(writes.length, 2);
    x = await begin(0); await moveTo(x, 1, true);
    await page.mouse.move(5, 200); await moveTo(x, 1, true);
    await page.mouse.up(); await expect.poll(() => writes.length).toBe(3); await clean();

    for (const cancel of ['escape', 'blur', 'lostcapture', 'pointercancel']) {
      x = await begin(0); await moveTo(x, 1, true);
      if (cancel === 'escape') await page.keyboard.press('Escape');
      if (cancel === 'blur') {
        const other = await context.newPage(); await other.bringToFront();
        // Headless Chromium does not reliably change OS focus between tabs.
        // Dispatch the browser's blur boundary as a deterministic supplement.
        await page.evaluate(() => window.dispatchEvent(new Event('blur')));
        await other.close(); await page.bringToFront();
      }
      if (cancel === 'lostcapture') await handle(0).evaluate(node => {
        // Release real capture for the mouse's real pointerId (Chromium: 1).
        if (node.hasPointerCapture(1)) node.releasePointerCapture(1);
      });
      if (cancel === 'pointercancel') await handle(0).dispatchEvent('pointercancel', { pointerId: 1 });
      await page.mouse.up(); await clean(); assert.equal(writes.length, 3, cancel);
    }
    // Scroll while held with stationary pointer; quota-sized row reflows must
    // invalidate cached geometry, without chasing moving row layouts.
    x = await begin(0); await moveTo(x, 1, true);
    await rows.nth(1).evaluate(node => { node.style.paddingBottom = '80px'; });
    await page.mouse.move(x, (await rows.nth(1).boundingBox()).y + 3);
    await expect(preview).toContainText('第 1 位');
    await scrollport.evaluate(node => { node.scrollTop += 130; });
    await expect(preview).not.toContainText('第 1 位');
    await page.keyboard.press('Escape'); await page.mouse.up(); await clean();
    await rows.nth(1).evaluate(node => { node.style.paddingBottom = ''; });
    x = await begin(0);
    const port = await scrollport.boundingBox();
    await page.mouse.move(x, port.y + port.height - 12, { steps: 8 });
    const initialScroll = await scrollport.evaluate(node => node.scrollTop);
    await expect.poll(() => scrollport.evaluate(node => node.scrollTop)).toBeGreaterThan(initialScroll + 200);
    await expect(preview).toBeVisible();
    await page.screenshot({ path: path.join(evidence, 'drag-long-list-autoscroll.png') });
    await page.mouse.up(); await expect.poll(() => writes.length).toBe(4); await clean();

    for (const code of ['settings_write_failed', 'settings_conflict', 'outcome_unknown']) {
      failure = code;
      const confirmed = state.providers.map(p => p.id);
      x = await begin(0); await moveTo(x, 1, true); await page.mouse.up();
      await expect(page.getByRole('alert').filter({ hasText: code })).toBeVisible(); await clean();
      assert.deepEqual(await rows.getByRole('heading').allTextContents(), state.providers.map(p => p.name));
      assert.deepEqual(state.providers.map(p => p.id), confirmed);
      if (code === 'outcome_unknown') {
        await expect(handle(0)).toBeDisabled();
        await expect(page.getByText(/排序结果尚未确认/)).toBeVisible();
      }
      await page.getByRole('button', { name: '刷新列表', exact: true }).click();
      await expect(handle(0)).toBeEnabled();
    }
    assert.equal(writes.length, 7, 'one request per attempted write, no failure replay');
    failure = null;
    let resumeRead;
    releaseRead = new Promise(resolve => { resumeRead = resolve; });
    await navigateForDragging(() => page.reload());
    await expect(handle(0)).toBeDisabled();
    assert.equal(writes.length, 7);
    resumeRead(); releaseRead = null; await expect(handle(0)).toBeEnabled();

    // Real CDP touch input on a narrow viewport; body swipe remains scrolling.
    await page.setViewportSize({ width: 390, height: 850 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // With the CLI banner and wrapped controls, a visible first handle alone
    // does not mean the lower half of the second row is in the scrollport.
    await rows.nth(1).scrollIntoViewIfNeeded();
    const touch = await context.newCDPSession(page);
    const b = await handle(0).boundingBox(), t = await rows.nth(1).boundingBox();
    const touchPort = await scrollport.boundingBox();
    const tx = b.x + b.width / 2, ty = b.y + b.height / 2;
    const visibleBottom = Math.min(touchPort.y + touchPort.height, page.viewportSize().height);
    const restingY = Math.min(t.y + t.height - 2, visibleBottom - 2);
    assert.ok(ty >= Math.max(0, touchPort.y) && ty < visibleBottom, 'touch starts at the visible first handle');
    assert.ok(restingY > t.y + t.height / 2, 'touch drops in the visible lower half of row two');
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx, y: ty }] });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tx, y: restingY }] });
    await expect(preview).toContainText('第 2 位');
    await expect(insertion).toBeVisible();
    await page.screenshot({ path: path.join(evidence, 'drag-touch-390.png') });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect.poll(() => writes.length).toBe(8); await clean();
    const scrollBefore = await scrollport.evaluate(node => node.scrollTop);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 250, y: 700 }] });
    for (let y = 680; y >= 400; y -= 40) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 250, y }] });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect.poll(() => scrollport.evaluate(node => node.scrollTop)).toBeGreaterThan(scrollBefore);
    assert.equal(writes.length, 8); await clean();
    await touch.detach();
    outcomes.push('28 accounts: bidirectional immediate save; fixed rows + insertion + position; reload; cross-panel cancel/re-entry; Escape/blur/real capture loss/pointercancel; reflow + scroll geometry; edge autoscroll; rejection/conflict/unknown + live-read fence; 390px real CDP touch drag + ordinary scrolling + reduced motion');
    await writeFile(path.join(evidence, 'drag-interaction.json'), JSON.stringify({ requests: writes, nativeWindowRelease: 'not automated; browser blur, real capture release, cross-panel release, missed-release unit coverage' }, null, 2));
  } finally { await page.close(); }
}
try {
  const context = await browser.newContext();
  const response = await context.request.post(`${base}/api/automation/login`, {
    headers: { Origin: base }, data: { key: process.env.PAN_TEST_PASSWORD },
  });
  assert.equal(response.status(), 200);
  const weakPage = await context.newPage();
  weakPage.on('pageerror', error => errors.push(error.message));
  const accountPath = `${base}/react/plugins/cc-switch-bridge/accounts`;
  const delays = { chunk: 700, list: 850 };
  const timeline = {};
  let coldListCalls = 0;
  const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  await weakPage.route('**/assets/PluginPanelView-*.js', async route => {
    timeline.chunkStart ??= performance.now();
    await delay(delays.chunk);
    timeline.chunkRelease ??= performance.now();
    await route.continue();
  });
  await weakPage.route('**/api/plugins/cc-switch-bridge/panels/accounts/actions/list', async route => {
    coldListCalls += 1;
    timeline.listStart ??= performance.now();
    await delay(delays.list);
    await route.continue();
  });
  const start = performance.now();
  await weakPage.goto(accountPath, { waitUntil: 'domcontentloaded' });
  await expect(weakPage.getByRole('heading', { name: /^Synthetic A/ })).toBeVisible();
  const firstAccountMs = performance.now() - start;
  assert.ok(timeline.listStart && timeline.chunkRelease, 'both cold-path delays were applied');
  assert.ok(timeline.listStart < timeline.chunkRelease, 'list starts while the panel chunk is still held');
  assert.equal(coldListCalls, 1, 'the mounted panel consumes the already-started list');
  await weakPage.getByRole('button', { name: 'Auto Rotation', exact: true }).click();
  await expect(weakPage.getByRole('heading', { name: 'Auto Rotation', exact: true })).toBeVisible();
  let releaseRefresh;
  const refreshHeld = new Promise(resolve => { releaseRefresh = resolve; });
  let refreshStarted = false;
  await weakPage.route('**/api/plugins/cc-switch-bridge/panels/accounts/actions/list', async route => {
    refreshStarted = true;
    await refreshHeld;
    await route.continue();
  });
  const revisit = performance.now();
  try {
    await weakPage.getByRole('button', { name: '账号配置', exact: true }).click();
    await expect(weakPage.getByRole('heading', { name: /^Synthetic A/ })).toBeVisible();
    await expect.poll(() => refreshStarted).toBe(true);
    await writeFile(path.join(evidence, 'weak-network.json'), JSON.stringify({
      delays, firstAccountMs, listStartBeforeChunkReleaseMs: timeline.chunkRelease - timeline.listStart,
      cachedRevisitMs: performance.now() - revisit,
    }, null, 2));
  } finally {
    releaseRefresh();
    await weakPage.close();
  }
  outcomes.push('weak network cold account list and cached revisit before background refresh');
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/react/plugins/cc-switch-bridge/accounts?page=auto-rotation`);
  await expect(page.getByRole('heading', { name: 'Auto Rotation', exact: true })).toBeVisible();
  assert.ok(await page.getByText('Codex 额度耗尽时，为进行中的任务选择可用账号。', { exact: true })
    .evaluate(node => node.getBoundingClientRect().height < 80), 'intro stays readable instead of a vertical column');
  await expect(page.getByText('首次暂无账本', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '启用自动轮换', exact: true })).toBeDisabled();
  const filterForm = page.getByRole('group', { name: '备选账号高级筛选' });
  const filterChecks = filterForm.getByRole('checkbox');
  await expect(filterChecks).toHaveCount(3);
  for (const checkbox of await filterChecks.all()) await expect(checkbox).not.toBeChecked();
  await expect(page.getByRole('spinbutton', { name: '剩余周额度百分比', exact: true })).toBeDisabled();
  await page.getByRole('radio', { name: /从新事件开始/ }).check();
  await page.getByRole('button', { name: '启用自动轮换', exact: true }).click();
  await expect(page.getByRole('button', { name: '停用自动轮换', exact: true })).toBeEnabled();
  const stateUrl = `${base}/api/plugins/cc-switch-bridge/panels/accounts/actions/rotation_status`;
  const getState = async () => (await (await context.request.post(stateUrl, {
    headers: { Origin: base }, data: { arguments: {} },
  })).json()).structuredContent;
  const beforeFilters = await getState();
  for (const name of ['剩余周额度下限', '距周额度重置上限', '按剩余整天数筛选']) {
    await filterForm.getByRole('checkbox', { name, exact: true }).check();
    // Each toggle leaves the other independent switches untouched.
    await expect(filterForm.getByRole('checkbox', { name, exact: true })).toBeChecked();
  }
  await page.getByRole('spinbutton', { name: '剩余周额度百分比', exact: true }).fill('40');
  await page.getByRole('spinbutton', { name: '重置上限天数', exact: true }).fill('2');
  await page.getByRole('spinbutton', { name: '重置上限小时', exact: true }).fill('18');
  await page.getByRole('spinbutton', { name: '每整天所需周额度百分比', exact: true }).fill('20');
  await page.getByRole('button', { name: '保存备选筛选', exact: true }).click();
  await expect(page.getByText('备选筛选已保存。', { exact: true })).toBeVisible();
  const savedFilters = await getState();
  assert.equal(savedFilters.enabled, true);
  assert.equal(savedFilters.generation, beforeFilters.generation);
  assert.equal(savedFilters.revision, beforeFilters.revision + 1);
  assert.deepEqual(savedFilters.ledger, beforeFilters.ledger);
  await page.reload();
  await expect(filterChecks).toHaveCount(3);
  for (const checkbox of await filterChecks.all()) await expect(checkbox).toBeChecked();
  await expect(page.getByRole('spinbutton', { name: '剩余周额度百分比', exact: true })).toHaveValue('40');
  await expect(page.getByRole('spinbutton', { name: '重置上限天数', exact: true })).toHaveValue('2');
  await expect(page.getByRole('spinbutton', { name: '重置上限小时', exact: true })).toHaveValue('18');
  await expect(page.getByRole('spinbutton', { name: '每整天所需周额度百分比', exact: true })).toHaveValue('20');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 950 });
    await expect(filterForm).toBeVisible();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(evidence, `fallback-${width}.png`), fullPage: true });
  }
  for (const checkbox of await filterChecks.all()) await checkbox.uncheck();
  await page.getByRole('button', { name: '保存备选筛选', exact: true }).click();
  await expect(page.getByText('备选筛选已保存。', { exact: true })).toBeVisible();
  await page.reload();
  await expect(filterChecks).toHaveCount(3);
  for (const checkbox of await filterChecks.all()) await expect(checkbox).not.toBeChecked();
  assert.equal((await getState()).generation, beforeFilters.generation);
  outcomes.push('independent fallback filters saved and reloaded enabled/disabled without rotation or generation reset; desktop/390/320 layout');
  await page.getByRole('button', { name: '停用自动轮换', exact: true }).click();
  await expect(page.getByRole('button', { name: '启用自动轮换', exact: true })).toBeDisabled();
  await page.getByRole('radio', { name: /接续上次关闭后的账本游标/ }).check();
  await page.getByRole('button', { name: '启用自动轮换', exact: true }).click();
  await expect(page.getByRole('button', { name: '停用自动轮换', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '停用自动轮换', exact: true }).click();
  outcomes.push('explicit new/resume and disable use production HTTP Panel');
  await page.getByRole('button', { name: '账号配置', exact: true }).click();
  // Compact rows: the numeric priority input is gone; order is the priority.
  await expect(page.getByRole('spinbutton')).toHaveCount(0);
  await expect(page.getByText('越靠上越优先', { exact: false })).toBeVisible();
  const rows = page.getByRole('listitem');
  await expect(rows).toHaveCount(2);
  const sourceRow = rows.filter({ hasText: 'Synthetic B' }).first();
  const targetRow = rows.filter({ hasText: 'Synthetic A' }).first();
  const sourceHandle = sourceRow.getByRole('button', { name: /^调整 Synthetic B 顺序/ });
  // Let the entry quota refreshes finish first; their text can reflow rows.
  await expect(page.getByText('额度未查询')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '刷新 Synthetic B 额度' })).toBeEnabled();
  // The row reads remaining quota: the exhausted account is an explicit 0%.
  await expect(rows.filter({ hasText: 'Synthetic A' })).toContainText('剩余 0%');
  await expect(rows.filter({ hasText: 'Synthetic B' })).toContainText('剩余 80%');
  await expect(page.getByText('刚刚查询')).toHaveCount(0);
  // Refresh time is visible as well as available in the focusable quota details.
  await expect(page.getByTitle(/查询时间：/)).toHaveCount(2);
  await expect(page.getByTitle(/查询时间：/).first()).toHaveAttribute('tabindex', '0');
  await expect(rows.first().getByText(/上次刷新：/)).toBeVisible();
  outcomes.push('remaining quota 0%/80% and visible refresh time');
  interactions.push({ step: 'remaining', exhausted: '0%', healthy: '80%' });
  await sourceHandle.scrollIntoViewIfNeeded();
  const sourceBox = await sourceHandle.boundingBox();
  const targetBox = await targetRow.boundingBox();
  assert.ok(sourceBox && targetBox);
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, targetBox.y + 2, { steps: 8 });
  await expect(page.getByTestId('account-order-preview')).toContainText('第 1 位');
  await expect(page.getByTestId('account-order-insertion')).toBeVisible();
  await expect(rows.first().getByRole('heading')).toContainText('Synthetic A');
  await page.screenshot({ path: path.join(evidence, 'accounts-drag-preview.png'), fullPage: true });
  await page.mouse.up();
  await expect(page.getByText('顺序已保存。').first()).toBeVisible();
  await expect(page.getByTestId('account-order-preview')).toHaveCount(0);
  assert.equal(await rows.first().getByRole('heading').textContent(), 'Synthetic B');
  interactions.push({ step: 'mouse-drag', first: await rows.first().getByRole('heading').textContent(),
    savedOnRelease: true });
  await page.screenshot({ path: path.join(evidence, 'accounts-order-saved.png'), fullPage: true });
  // The full order is persisted as one revision and rendered back top-first.
  await expect(rows.first().getByRole('heading')).toHaveText('Synthetic B');
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await expect(rows.first().getByRole('heading')).toHaveText('Synthetic B');
  // Right-side actions never start a drag or a pending order.
  await page.getByRole('button', { name: /^刷新 Synthetic A/ }).click();
  await expect(page.getByText('顺序未保存')).toHaveCount(0);
  // Keyboard reorder: pick up, move, save with Enter.
  const keyboardHandle = page.getByRole('button', { name: /^调整 Synthetic A/ });
  await expect(keyboardHandle).toBeEnabled();
  await keyboardHandle.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowUp');
  await expect(rows.first().getByRole('heading')).toContainText('Synthetic A');
  await page.keyboard.press('Enter');
  await expect(page.getByText('顺序已保存。').first()).toBeVisible();
  await expect(rows.first().getByRole('heading')).toContainText('Synthetic A');
  interactions.push({ step: 'keyboard-save', first: await rows.first().getByRole('heading').textContent(),
    focused: await page.evaluate(() => document.activeElement?.getAttribute('aria-label')) });
  await writeFile(path.join(evidence, 'accounts-interaction.json'), JSON.stringify(interactions, null, 2));
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 950 });
    for (const row of await rows.all()) {
      await expect(row.getByRole('heading')).toBeVisible();
      await expect(row.getByText('official', { exact: true })).toBeVisible();
      await expect(row.getByText('5 小时', { exact: true })).toBeVisible();
      await expect(row.getByText('每周', { exact: true })).toBeVisible();
      await expect(row.getByText(/上次刷新：/)).toBeVisible();
      const time = row.locator('time');
      await expect(time).toBeVisible();
      assert.ok(Number.isFinite(Date.parse(await time.getAttribute('datetime'))), 'real refresh time exposed');
      await expect(row.getByRole('button', { name: /^刷新 .* 额度$/ })).toBeVisible();
      for (const tier of await row.getByTitle(/^重置于/).all()) {
        await expect(tier.locator('svg')).toBeVisible();
      }
      const textFits = await row.getByRole('heading').evaluate((heading) => {
        const style = getComputedStyle(heading);
        const range = document.createRange();
        range.selectNodeContents(heading);
        const bounds = heading.closest('li').getBoundingClientRect();
        return style.textOverflow !== 'ellipsis' && [...range.getClientRects()].every(
          (rect) => rect.left >= bounds.left && rect.right <= bounds.right + 1 &&
            rect.top >= bounds.top && rect.bottom <= bounds.bottom + 1,
        );
      });
      assert.ok(textFits, `account name fully rendered at ${width}px`);
    }
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: path.join(evidence, `accounts-${width}.png`), fullPage: true });
  }
  outcomes.push('complete account details at 1440/1024/768/390/320 px and mouse+keyboard order save');
  await verifyAccountDragging(context);
  await page.getByRole('button', { name: 'Auto Rotation', exact: true }).click();
  const channels = page.getByTestId('notification-source-cc-switch-recovery');
  await channels.getByLabel('System', { exact: true }).check();
  await expect(channels.getByText(/Saved./)).toBeVisible();
  await channels.getByLabel('Browser', { exact: true }).check();
  await expect(channels.getByText(/Saved./)).toBeVisible();
  await channels.getByLabel('QQ Report', { exact: true }).check();
  await expect(channels.getByText(/Synthetic contact/).first()).toBeVisible();
  await channels.getByRole('checkbox', { name: /Synthetic contact/ }).check();
  await channels.getByLabel('Enabled', { exact: true }).check();
  await expect(channels.getByText(/Saved./)).toBeVisible();
  outcomes.push('shared System/Browser/QQ contact controls persisted plugin grant');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 950 });
    await page.getByRole('button', { name: '刷新轮换状态' }).click();
    await expect(page.getByRole('button', { name: '刷新轮换状态' })).toBeEnabled();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 390) {
      const accounts = await page.getByRole('button', { name: '账号配置', exact: true }).boundingBox();
      assert.ok(accounts.x >= 48, 'subpage navigation clears the mobile menu button');
    }
    await page.getByRole('radio', { name: /从新事件开始/ }).focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('radio', { name: /从新事件开始/ })).toBeChecked();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'BUTTON');
    await page.screenshot({ path: path.join(evidence, `rotation-${width}.png`), fullPage: true });
  }
  outcomes.push('desktop/narrow overflow and keyboard activation/focus');
  assert.deepEqual(errors, []);
  await writeFile(path.join(evidence, 'browser-result.json'), JSON.stringify({ outcomes, errors }, null, 2));
  console.log(JSON.stringify({ outcomes, errors }));
} finally {
  await browser.close();
}
