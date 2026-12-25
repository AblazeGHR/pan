import { readFile, writeFile, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';

const require = createRequire(new URL('../../packages/web/package.json', import.meta.url));
const { chromium, expect } = require('@playwright/test');
const [base, executablePath] = process.argv.slice(2);
const root = process.env.AGY_BROWSER_FIXTURE_ROOT;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || /:(8767|8768)$/.test(base) || !root || !isAbsolute(root)) {
  throw new Error('Owned ephemeral loopback server and fixture directory required');
}
const wire = async () => (await readFile(join(root, 'wire.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
let password = '';
for await (const chunk of process.stdin) password += chunk;

const browser = await chromium.launch({ executablePath, headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  const page = await context.newPage();
  await page.goto(`${base}/react/`);
  await page.getByLabel('管理员密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  password = '';

  await writeFile(join(root, 'needs-login'), '');
  await page.getByTitle('Import session', { exact: true }).click({ timeout: 15000 });
  const modal = page.getByRole('dialog', { name: 'Import Session' });
  await modal.getByRole('button', { name: 'agy', exact: true }).click();
  await expect(modal.getByRole('alert')).toContainText('agy login');
  await unlink(join(root, 'needs-login'));
  await writeFile(join(root, 'empty-native-list'), '');
  await modal.getByRole('button', { name: 'Load', exact: true }).click();
  await expect(modal.getByRole('status')).toContainText('No AGY CLI conversations');
  await unlink(join(root, 'empty-native-list'));
  await modal.getByRole('button', { name: 'Load', exact: true }).click();

  await page.setViewportSize({ width: 430, height: 820 });
  const selected = modal.getByRole('button', { name: /Selected CLI conversation/ });
  const confirm = modal.getByRole('button', { name: 'Import selected conversation' });
  await expect(selected).toBeVisible();
  await expect(confirm).toBeDisabled();
  await expect(modal.getByRole('button', { name: /Extra directories/ })).toBeDisabled();
  await selected.click();
  await expect(selected).toHaveAttribute('aria-pressed', 'true');
  expect((await wire()).filter((row) => row.method).every((row) => ['initialize', 'session/list'].includes(row.method))).toBe(true);

  const waitImport = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/adapters/agy/sessions/import'
    && response.request().method() === 'POST');
  await confirm.click();
  const response = await waitImport;
  expect(response.request().postDataJSON()).toMatchObject({ session_id: 'native-selected', cwd: join(root, 'native-cwd') });
  const imported = await response.json();
  expect(imported).toMatchObject({ adapter: 'agy', cliSessionId: 'native-selected', omittedHistoryBlocks: 1 });
  await expect(modal).toHaveCount(0);
  await expect(page.getByText('Original CLI question', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Historic CLI answer', { exact: true }).first()).toBeVisible();
  const replay = (await wire()).find((row) => row.method === 'session/load');
  expect(() => process.kill(replay.pid, 0)).toThrow(/ESRCH/);
  expect((await wire()).filter((row) => row.method === 'session/prompt')).toHaveLength(0);

  const input = page.getByRole('textbox', { name: '消息输入框' });
  await input.fill('browser continues original ID');
  await input.press('Enter');
  await expect(page.getByText('hello browser continues original ID', { exact: true }).first()).toBeVisible();
  await page.reload();
  const meta = await page.request.get(`${base}/api/sessions/${imported.id}`);
  expect((await meta.json()).history.some((row) => row.content === 'hello browser continues original ID')).toBe(true);
  console.log(JSON.stringify({ importModal: true, paginatedSelection: true, loginAndEmptyStates: true,
    narrowViewport: 430, replayedHistory: true, temporaryProcessExited: true, firstPromptUsedOriginalId: true }));
} finally {
  await browser.close();
}
