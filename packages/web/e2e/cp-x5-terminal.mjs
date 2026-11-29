// Actual built UI, owned authenticated server, isolated Chromium profile.
import { chromium, expect } from '@playwright/test';
const [base] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || /:(8767|8768)$/.test(base)) throw Error('Owned port required');
if (!process.env.PAN_TEST_TERMINAL_AUTH) throw Error('Owned fixture authorization required');
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ extraHTTPHeaders: { Authorization: process.env.PAN_TEST_TERMINAL_AUTH } });
  const frames = [];
  page.on('websocket', socket => socket.on('framereceived', event => {
    try { frames.push(JSON.parse(event.payload.toString())); } catch { /* Only protocol JSON is evidence. */ }
  }));
  await page.goto(base + '/react/terminals');
  await expect(page.getByRole('button', { name: '新建终端', exact: true })).toBeVisible();
  const selected = page.getByLabel('选择终端', { exact: true });
  await expect(selected.locator('option')).toHaveCount(2);
  const id = await selected.locator('option').nth(1).getAttribute('value');
  await selected.selectOption(id);
  await expect(page.getByRole('button', { name: '取得输入控制权', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '取得输入控制权', exact: true }).click();
  await expect(page.getByRole('button', { name: '释放控制权', exact: true })).toBeEnabled();
  const before = frames.length;
  await page.getByRole('button', { name: '重取服务器屏幕', exact: true }).click();
  await expect.poll(() => frames.slice(before).some(frame => frame.type === 'snapshot')).toBe(true);
  const snapshot = frames.slice(before).find(frame => frame.type === 'snapshot');
  expect(snapshot.cursors_valid).toBe(true);
  expect(Buffer.from(snapshot.data_b64, 'base64').toString('utf8')).toContain('CP_X5_AUTHENTICATED');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(selected).toBeVisible();
  }
  console.log('PASS actual terminal route, authenticated WS control, snapshot, desktop/narrow');
} finally {
  await browser.close();
}
