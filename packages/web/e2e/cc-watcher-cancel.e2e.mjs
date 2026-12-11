import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';

const base = process.env.PAN_TEST_BASE;
const identity = process.env.PAN_TEST_JOB_ID;
const evidence = process.env.PAN_TEST_EVIDENCE;
assert.ok(base && identity && evidence);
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
    if (request.method() !== 'GET' && /\/api\/(background-jobs|jobs)\//.test(request.url())) {
      mutations.push(new URL(request.url()).pathname);
    }
  });
  await page.goto(`${base}/react/jobs`);
  const name = page.getByRole('button', { name: 'Owned CC watcher cancellation', exact: true });
  await expect(name).toBeVisible();
  const row = name.locator('..').locator('..');
  await expect(row.getByText('running', { exact: true })).toBeVisible();
  await expect(row.getByText('Retired', { exact: true })).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Cancel job', exact: true })).toBeEnabled();
  await name.click();
  const drawer = page.getByRole('region', { name: 'Job detail', exact: true });
  await expect(drawer).toBeVisible();
  for (const name of ['Edit', 'Delete', 'Run now', 'Change target', 'Confirm failed Run retry']) {
    await expect(drawer.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(drawer.getByRole('button', { name: 'Cancel job', exact: true })).toBeVisible();
  const receipt = page.waitForResponse(response => response.request().method() === 'POST'
    && response.url() === `${base}/api/background-jobs/${identity}/cancel`);
  await drawer.getByRole('button', { name: 'Cancel job', exact: true }).click();
  const response = await receipt;
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).status, 'cancelled');
  await expect(drawer.getByText('cancelled', { exact: true }).first()).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Cancel job', exact: true })).toHaveCount(0);
  await page.screenshot({ path: path.join(evidence, 'cancelled-mobile.png'), fullPage: true });
  assert.deepEqual(mutations, [`/api/background-jobs/${identity}/cancel`]);
  assert.deepEqual(errors, []);
  await writeFile(path.join(evidence, 'chromium-result.json'), JSON.stringify({
    realProductionBundle: true, widths: [1440, 390], runningVisible: true,
    onlyCancelEnabled: true, originalCancelEndpoint: true, cancelledVisible: true, errors,
  }, null, 2));
  await context.close();
} finally {
  await browser.close();
}
