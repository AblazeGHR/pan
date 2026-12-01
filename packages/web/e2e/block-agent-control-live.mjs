import { chromium, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

const [base, out] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || /:(8767|8768)$/.test(base)) throw Error('Owned dynamic port required');
const baseline = process.env.PAN_TEST_BLOCK_BASELINE === '1';
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const result = {};
try {
  await page.goto(base + '/react/');
  await page.getByLabel('管理员密码', { exact: true }).fill(process.env.PAN_TEST_AUTH_PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '登录 Pan', exact: true })).toHaveCount(0);
  await page.goto(base + '/react/manage/' + process.env.PAN_TEST_BLOCK_TARGET);
  const label = baseline ? 'Readonly' : 'Block agent control';
  const toggle = page.getByRole('button', { name: label, exact: true }).first();
  await expect(toggle).toBeVisible();
  await expect(toggle).toBeEnabled();
  result.onlineToggleEnabled = true;
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: path.join(out, 'manage.png') });
  await page.setViewportSize({ width: 390, height: 850 });
  await expect(toggle).toBeVisible();
  await page.screenshot({ path: path.join(out, 'manage-narrow.png') });
  await page.setViewportSize({ width: 1440, height: 1000 });
  result.label = label;
  await page.goto(base + '/react/?session=' + process.env.PAN_TEST_BLOCK_TARGET);
  await page.locator('#send-queue-button').click();
  await page.getByRole('button', { name: /owned-user-(queued|edited)/ }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  result.queuePreviewEditVisible = await dialog.getByRole('button', { name: '编辑', exact: true }).count() > 0;
  await page.screenshot({ path: path.join(out, 'queue-preview.png') });
  if (!baseline) {
    await dialog.getByRole('button', { name: '编辑', exact: true }).click();
    await expect(page.getByRole('button', { name: '保存队列编辑', exact: true })).toBeEnabled();
    const released = page.waitForResponse(r => r.url().endsWith('/edit/release') && r.request().method() === 'POST');
    await page.getByRole('button', { name: '取消队列编辑', exact: true }).click();
    expect((await released).status()).toBe(200);
  }
} finally {
  await fs.writeFile(path.join(out, 'browser.json'), JSON.stringify(result, null, 2));
  await browser.close();
}
