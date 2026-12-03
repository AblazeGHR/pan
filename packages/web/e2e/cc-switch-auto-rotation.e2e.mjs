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
try {
  const context = await browser.newContext();
  const response = await context.request.post(`${base}/api/automation/login`, {
    headers: { Origin: base }, data: { key: process.env.PAN_TEST_PASSWORD },
  });
  assert.equal(response.status(), 200);
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/react/plugins/cc-switch-bridge/accounts?page=auto-rotation`);
  await expect(page.getByRole('heading', { name: 'Auto Rotation', exact: true })).toBeVisible();
  await expect(page.getByText('首次暂无账本', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: '启用自动轮换', exact: true })).toBeDisabled();
  await page.getByRole('radio', { name: /从新事件开始/ }).check();
  await page.getByRole('button', { name: '启用自动轮换', exact: true }).click();
  await expect(page.getByRole('button', { name: '停用自动轮换', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '停用自动轮换', exact: true }).click();
  await expect(page.getByRole('button', { name: '启用自动轮换', exact: true })).toBeDisabled();
  await page.getByRole('radio', { name: /接续上次关闭后的账本游标/ }).check();
  await page.getByRole('button', { name: '启用自动轮换', exact: true }).click();
  await expect(page.getByRole('button', { name: '停用自动轮换', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '停用自动轮换', exact: true }).click();
  outcomes.push('explicit new/resume and disable use production HTTP Panel');
  await page.getByRole('button', { name: '账号配置', exact: true }).click();
  const priority = page.getByRole('spinbutton', { name: 'Synthetic A 轮换优先级' });
  await expect(priority).toBeVisible();
  await priority.fill('8');
  await page.getByRole('article').filter({ has: priority }).getByRole('button', { name: '保存优先级' }).click();
  await expect(priority).toHaveValue('8');
  outcomes.push('priority editing persisted by production Panel config');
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
