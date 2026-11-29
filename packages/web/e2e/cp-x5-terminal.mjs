// Actual built UI, owned authenticated server, isolated Chromium profile.
import { chromium, expect } from '@playwright/test';
const [base] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || /:(8767|8768)$/.test(base)) throw Error('Owned port required');
if (!process.env.PAN_TEST_TERMINAL_AUTH) throw Error('Owned fixture authorization required');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ extraHTTPHeaders: { Authorization: process.env.PAN_TEST_TERMINAL_AUTH } });
  await page.goto(base + '/react/terminals');
  await expect(page.getByRole('button', { name: '新建终端', exact: true })).toBeVisible();
  const selected = page.getByLabel('选择终端', { exact: true });
  await expect(selected.locator('option')).toHaveCount(2);
  const id = await selected.locator('option').nth(1).getAttribute('value');
  await selected.selectOption(id);
  await expect(page.getByRole('button', { name: '取得输入控制权', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '取得输入控制权', exact: true }).click();
  await expect(page.getByRole('button', { name: '释放控制权', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '重取服务器屏幕', exact: true }).click();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(selected).toBeVisible();
  }
  console.log('PASS actual terminal route, authenticated WS control, snapshot, desktop/narrow');
} finally {
  await browser.close();
}
