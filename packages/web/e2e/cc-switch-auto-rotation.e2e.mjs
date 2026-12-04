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
  await page.mouse.up();
  await expect(page.getByText('顺序未保存')).toBeVisible();
  assert.equal(await rows.first().getByRole('heading').textContent(), 'Synthetic B');
  interactions.push({ step: 'mouse-drag', first: await rows.first().getByRole('heading').textContent(),
    draft: await page.getByText('顺序未保存').isVisible() });
  await page.screenshot({ path: path.join(evidence, 'accounts-order-draft.png'), fullPage: true });
  await page.getByRole('button', { name: '保存顺序', exact: true }).click();
  await expect(page.getByText('顺序已保存。').first()).toBeVisible();
  // The full order is persisted as one revision and rendered back top-first.
  await expect(rows.first().getByRole('heading')).toHaveText('Synthetic B');
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await expect(rows.first().getByRole('heading')).toHaveText('Synthetic B');
  // Right-side actions never start a drag or a pending order.
  await page.getByRole('button', { name: /^刷新 Synthetic A/ }).click();
  await expect(page.getByText('顺序未保存')).toHaveCount(0);
  // Keyboard reorder: pick up, move, save with Enter.
  const keyboardHandle = page.getByRole('button', { name: /^调整 Synthetic A/ });
  await keyboardHandle.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowUp');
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
