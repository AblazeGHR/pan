import { chromium, expect } from '@playwright/test';
import fs from 'node:fs/promises';

const [base, out] = process.argv.slice(2);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || /:(8767|8768)$/.test(base)) throw Error('Owned dynamic port required');
const browser = await chromium.launch({ headless: true });
const evidence = { source: 'production React', checks: [], errors: [] };
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const login = await context.request.post(`${base}/api/automation/login`, {
    headers: { Origin: base }, data: { key: process.env.PAN_TEST_POLICY_KEY },
  });
  expect(login.status()).toBe(200);
  const page = await context.newPage();
  page.on('pageerror', error => evidence.errors.push(error.message));
  const open = async () => {
    await page.goto(`${base}/react/`);
    await page.locator('button[title="App settings"]:visible').first().click();
    const dialog = page.getByRole('dialog', { name: 'App Settings', exact: true });
    await dialog.getByRole('tab', { name: 'Behavior', exact: true }).click();
    return dialog;
  };
  let dialog = await open();
  const policy = () => dialog.getByTestId('error-illegal-policy');
  const exclusions = () => dialog.getByTestId('error-notification-exclusions');
  await expect(policy().getByRole('searchbox')).toBeHidden();
  await expect(exclusions().getByRole('searchbox')).toBeHidden();
  await expect(dialog.getByRole('combobox', { name: 'Runtime error classification' })).toBeHidden();
  evidence.checks.push('all three actual error selectors start collapsed');
  await policy().locator('summary').click();
  await policy().getByRole('searchbox').fill('quota_exhausted');
  const selected = policy().getByRole('checkbox', { name: 'cli.error · quota_exhausted', exact: true });
  await selected.click();
  await expect(selected).toBeChecked();
  await expect(selected).toBeEnabled();
  const settings = await context.request.get(`${base}/api/settings/ui`);
  expect((await settings.json()).terminalBehavior.illegalByErrorType).toContain('cli.error/quota_exhausted');
  await exclusions().locator('summary').click();
  await exclusions().getByRole('searchbox').fill('tool_failure');
  await exclusions().getByRole('checkbox', { name: 'Pan kind · tool_failure', exact: true }).click();
  await expect(exclusions().getByRole('checkbox', { name: 'Pan kind · tool_failure', exact: true })).toBeChecked();
  await expect(exclusions().getByRole('checkbox', { name: 'Pan kind · tool_failure', exact: true })).toBeEnabled();
  evidence.checks.push('new selection and original notification filter persist independently');
  dialog = await open();
  await expect(policy().getByRole('searchbox')).toBeHidden();
  await policy().locator('summary').click();
  await expect(policy().getByRole('checkbox', { name: 'cli.error · quota_exhausted', exact: true })).toBeChecked();
  await exclusions().locator('summary').click();
  await expect(exclusions().getByRole('checkbox', { name: 'Pan kind · tool_failure', exact: true })).toBeChecked();
  evidence.checks.push('reload retains settings and resets disclosures');
  await dialog.getByRole('tab', { name: 'Search', exact: true }).click();
  await dialog.getByTestId('settings-search-input').fill('offline');
  await dialog.getByTestId('settings-search-hit-offline-error-policy').click();
  await expect(policy().getByRole('searchbox')).toBeVisible();
  evidence.checks.push('settings search expands and locates policy selector');
  await page.screenshot({ path: `${out}/desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await policy().getByRole('searchbox').fill('quota');
  await expect(policy().getByRole('checkbox', { name: 'cli.error · quota_exhausted', exact: true })).toBeVisible();
  const bounds = await policy().boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(391);
  await page.screenshot({ path: `${out}/narrow.png`, fullPage: true });
  evidence.checks.push('390px selector search and checkbox remain usable');
  expect(evidence.errors).toEqual([]);
} finally {
  await fs.writeFile(`${out}/browser-proof.json`, JSON.stringify(evidence, null, 2));
  await browser.close();
}
