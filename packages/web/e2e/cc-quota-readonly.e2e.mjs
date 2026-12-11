import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';

const base = process.env.PAN_TEST_BASE;
const evidence = process.env.PAN_TEST_EVIDENCE;
assert.ok(base && evidence);
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ headless: true });
const errors = [];
const mutations = [];
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const login = await context.request.post(`${base}/api/automation/login`, {
    headers: { Origin: base }, data: { key: process.env.PAN_TEST_PASSWORD },
  });
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.method() !== 'GET' && /\/api\/(background-jobs|jobs|legacy\/jobs)\//.test(request.url())) {
      mutations.push(new URL(request.url()).pathname);
    }
  });
  await page.goto(`${base}/react/jobs`);
  for (const [name, status] of [['Quota monitor95', 'scheduled'], ['Quota once', 'completed']]) {
    const button = page.getByRole('button', { name, exact: true });
    await expect(button).toBeVisible();
    const row = button.locator('..').locator('..');
    await expect(row.getByText(status, { exact: true })).toBeVisible();
    await expect(row.getByText('Retired', { exact: true })).toHaveCount(0);
    await expect(row.getByRole('button', { name: 'Cancel job', exact: true })).toHaveCount(0);
    await button.click();
    const drawer = page.getByRole('region', { name: 'Job detail', exact: true });
    await expect(drawer.getByText('Quota monitor record', { exact: true })).toBeVisible();
    await expect(drawer.getByText(status, { exact: true }).first()).toBeVisible();
    await expect(drawer.getByText('Retired execution record', { exact: true })).toHaveCount(0);
    for (const control of ['Edit', 'Delete', 'Run now', 'Change target', 'Cancel job', 'Confirm failed Run retry']) {
      await expect(drawer.getByRole('button', { name: control, exact: true })).toHaveCount(0);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(drawer.getByText('Quota monitor record', { exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(evidence, `${status}-mobile.png`), fullPage: true });
    await drawer.getByRole('button', { name: 'Close', exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
  }
  assert.deepEqual(mutations, []);
  assert.deepEqual(errors, []);
  await writeFile(path.join(evidence, 'chromium-result.json'), JSON.stringify({
    realProductionBundle: true, syntheticQuotaBoundary: true, widths: [1440, 390],
    onceCompletedUnknown: true, monitor95Scheduled: true, readOnly: true, mutations, errors,
  }, null, 2));
  await context.close();
} finally {
  await browser.close();
}
