/* global window, document, navigator, PerformanceObserver, fetch, URL, console */
// Production UI -> real HTTP/queue/Worker -> deterministic Codex CLI -> WS -> UI.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { setTimeout } from 'node:timers/promises';
import { chromium } from '@playwright/test';

const root = path.resolve(import.meta.dirname, '../../..');
const runtime = process.env.PAN_REFRESH_EVIDENCE || path.resolve(import.meta.dirname, '../test-results', `delta-regression-${Date.now()}`);
const refreshMode = process.argv.includes('--transcript-refresh');
const snapshotRace = process.argv.includes('--snapshot-race');
const coldSummary = process.argv.includes('--cold-summary');
const silentReload = !snapshotRace || process.argv.includes('--silent-reload');
const port = 8765;
const base = `http://127.0.0.1:${port}`;
const python = process.env.PAN_E2E_PYTHON || 'D:/project/Pan/.venv/Scripts/python.exe';
const evidence = { root, runtime, port, stages: [], errors: [] };
await fs.mkdir(runtime, { recursive: true });
let server, browser, page;
let fixtureCookie;
async function poll(read, check, label, timeout = 20000) {
  let last;
  for (const end = Date.now() + timeout; Date.now() < end; await setTimeout(50)) {
    last = await read();
    if (check(last)) return last;
  }
  throw new Error(`${label}: ${JSON.stringify(last).slice(0, 1000)}`);
}
async function freePort() {
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => probe.close(resolve));
  });
}
async function api(route) {
  const response = await fetch(base + route, { headers: fixtureCookie ? { Cookie: fixtureCookie } : {} });
  assert.equal(response.status, 200);
  return response.json();
}
async function gate(name) {
  await poll(() => fs.stat(path.join(runtime, name)).then(() => true).catch(() => false), Boolean, name);
}
async function release(name) { await fs.writeFile(path.join(runtime, name), 'release'); }
async function select(name) {
  const card = page.locator('[data-session-card-id]').filter({ hasText: name }).first();
  const id = await card.getAttribute('data-session-card-id');
  await card.click();
  await page.waitForFunction(id => window.__panSessionStore.getState().currentSessionId === id, id);
  return id;
}
async function send(text) {
  await page.locator('[contenteditable="true"]').first().fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true });
  else server.kill('SIGTERM');
  await poll(() => Promise.resolve(server.exitCode), code => code !== null, 'owned fixture stops');
}

async function transcriptRefresh(id) {
  const checks = [];
  const historyPattern = `**/api/sessions/${id}/history?*`;
  const historyDeliveries = [];
  let releaseStale = () => {}, releaseFinal = () => {};
  let releaseSummary = () => {};
  const summaryPattern = /\/api\/sessions\?.*summary=1/;
  const summaryDeliveries = [];
  try {
  const check = (name, ok, detail) => { checks.push({ name, ok, detail }); console.log(ok ? 'PASS' : 'FAIL', name, detail ?? ''); };
  const timeline = [];
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    try {
      const e = JSON.parse(String(payload));
      if (e.type === 'resync.snapshot') void setTimeout(100).then(() => releaseSummary());
      if (e.sessionId !== id && e.type !== 'resync.snapshot') return;
      timeline.push({ time: Date.now(), type: e.type, taskSeq: e.taskSeq, executionSeq: e.executionSeq,
        generation: e.generation, eventSeq: e.eventSeq, historyRevision: e.historyRevision,
        event: e.event && { type: e.event.type, itemId: e.event.item_id, final: e.event.final,
          contentLength: typeof e.event.content === 'string' ? e.event.content.length : undefined,
          cumulativeLength: e.event.stream_text?.length },
        detail: e.details?.[id] && { total: e.details[id].historyTotal, revision: e.details[id].historyRevision } });
    } catch { /* non-JSON transport control */ }
  }));
  const observe = async () => page.evaluate(() => {
    window.__refreshTrace = [];
    const sample = source => {
      const s = window.__panSessionStore.getState();
      const messages = s.currentMessages.filter(m => m.nativeItemId || m.content.includes('REFRESH') || m.content.includes('identical'));
      // Sidebar previews repeat the same text. Only actual assistant bodies
      // prove that a streamed transcript row survived a rendered frame.
      const text = [...document.querySelectorAll('.message-row-assistant .msg.assistant')]
        .map(node => node.textContent).join('\n');
      const point = { source, time: performance.now(), selected: Boolean(s.currentSessionId),
        initialLoading: s.initialLoading,
        transcriptLength: s.currentMessages.length,
        prefixIndex: s.currentMessages.findIndex(m => m.role === 'assistant' && m.content.startsWith('REFRESH visible prefix')),
        viewport: (() => {
          const row = document.querySelector('[data-scroll-anchor-key]');
          const scroller = row?.parentElement?.parentElement;
          return scroller ? { top: scroller.scrollTop, height: scroller.scrollHeight,
            client: scroller.clientHeight, firstIndex: row.getAttribute('data-index') } : null;
        })(),
        rows: messages.map(m => ({ role: m.role, id: m.nativeItemId, content: m.content })),
        serverEpoch: s.serverEpoch,
        buffer: s.currentSessionId && (() => { const b = s.liveStreamBuffers[s.currentSessionId];
          return b && { finalItemId: b.finalItemId, itemId: b.itemId, start: b.historyStartOffset,
            ids: b.messages.map(m => m.nativeItemId) }; })(),
        completedRuns: s.currentSessionId && s.sessionTranscripts[s.currentSessionId]?.completedRuns
          ?.map(r => ({ start: r.start, revision: r.revision, final: r.finalRow.nativeItemId, body: r.finalRow.content })),
        storePrefix: messages.some(m => m.role === 'assistant' && m.content.startsWith('REFRESH visible prefix')),
        domPrefix: text.includes('REFRESH visible prefix'),
        thinkingButtons: [...document.querySelectorAll('button')].map(b => b.textContent).filter(t => /thinking/.test(t)),
        window: s.currentSessionId && (() => { const w = s.sessionTranscripts[s.currentSessionId]?.window;
          return w && { epoch: w.epoch, revision: w.revision, start: w.start, end: w.end, total: w.total }; })() };
      window.__refreshTrace.push(point);
    };
    window.__refreshUnsubscribe = window.__panSessionStore.subscribe(() => sample('store'));
    const frame = () => { if (!window.__refreshStop) { sample('frame'); requestAnimationFrame(frame); } };
    requestAnimationFrame(frame);
  });
  await observe();
  await send('transcript-refresh');
  await gate('refresh-prefix-ready');
  await poll(() => page.evaluate(() => window.__panSessionStore.getState().currentMessages.some(m => m.content.startsWith('REFRESH'))), Boolean, 'prefix visible');
  evidence.beforeReload = await page.evaluate(() => window.__refreshTrace);
  if (coldSummary) {
    const summaryGate = new Promise(resolve => { releaseSummary = resolve; });
    await page.route(summaryPattern, route => {
      const delivery = (async () => {
        const response = await route.fetch();
        await summaryGate;
        await route.fulfill({ response });
      })();
      summaryDeliveries.push(delivery);
      return delivery;
    });
  }
  await page.reload();
  await page.waitForFunction(() => Boolean(window.__panSessionStore));
  await observe();
  // Use the product's real summary loader so selection need not wait for the
  // deliberately slower first WS history snapshot.
  await page.evaluate(() => window.__panSessionStore.getState().loadSessions());
  await select('E2E-A');
  await Promise.all(summaryDeliveries);
  await page.unroute(summaryPattern);
  if (silentReload) {
    // The CLI is still parked at refresh-prefix-ready. No post-reload
    // provider event can repair the transcript during this assertion.
    await page.waitForFunction(() => window.__panSessionStore.getState().serverEpoch !== null);
    const seen = await poll(() => page.evaluate(() => {
      const store = window.__panSessionStore.getState();
      return {
        store: store.currentMessages.some(message => message.content.startsWith('REFRESH')),
        dom: [...document.querySelectorAll('.message-row-assistant .msg.assistant')]
          .some(element => element.textContent.startsWith('REFRESH')),
      };
    }), value => value.store && value.dom, 'live prefix restored without any new Delta', 5000);
    evidence.silentReload = seen;
  }
  await release('refresh-prefix-release');
  await gate('refresh-resumed-ready');
  await poll(() => page.evaluate(() => window.__panSessionStore.getState().currentMessages.some(m => m.content.includes('growing 0'))), Boolean, 'first resumed prefix restored');
  if (snapshotRace) {
    await page.waitForFunction(() => window.__panSessionStore.getState().serverEpoch !== null);
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(runtime, 'after-late-snapshot.png') });
  }
  await release('refresh-resumed-release');
  await gate('refresh-growth-ready');
  await poll(() => page.evaluate(() => window.__panSessionStore.getState().currentMessages.some(m => m.content.includes('growing 23'))), Boolean, 'post-reload cumulative growth');
  check('reload restores cumulative text before CLI completes', true);
  // Hold a real old history response across later deltas and result/idle,
  // then hold the authoritative final response separately. This exposes
  // intermediate loss that a final-only equality assertion would miss.
  const staleGate = new Promise(resolve => { releaseStale = resolve; });
  const finalGate = new Promise(resolve => { releaseFinal = resolve; });
  evidence.historyReads = [];
  let historyRequest = 0;
  await page.route(historyPattern, route => {
    const index = historyRequest++;
    const delivery = (async () => {
      const response = await route.fetch();
      const body = await response.json();
      evidence.historyReads.push({ index, start: body.start, total: body.total,
        revision: body.historyRevision, epoch: body.historyEpoch,
        rows: body.history?.map(m => ({ role: m.role, id: m.messageId, nativeId: m.nativeItemId, length: m.content?.length })) });
      await (index === 0 ? staleGate : finalGate);
      await route.fulfill({ response });
    })();
    historyDeliveries.push(delivery);
    return delivery;
  });
  await page.evaluate(() => { void window.__panSessionStore.getState().refreshCurrentSessionHistory(); });
  await poll(() => Promise.resolve(evidence.historyReads.length), n => n > 0, 'old real history response captured');
  await release('refresh-growth-release');
  await gate('refresh-empty-ready');
  await page.waitForTimeout(150);
  const empties = await page.evaluate(() => ({
    store: window.__panSessionStore.getState().currentMessages.filter(m => m.role === 'thinking' && !m.content.trim()).length,
    dom: [...document.querySelectorAll('button')].map(b => b.textContent).filter(t => /16 thinking blocks/.test(t)),
  }));
  check('empty placeholders do not create empty Thinking disclosures', empties.dom.length === 0, empties);
  await page.screenshot({ path: path.join(runtime, 'empty-thinking.png') });
  await release('refresh-empty-release');
  await gate('refresh-final-ready');
  await page.waitForTimeout(150);
  const same = await page.evaluate(() => window.__panSessionStore.getState().currentMessages.filter(m => m.content === 'legitimate identical reply').map(m => m.nativeItemId));
  check('duplicate native event is idempotent and distinct same-content items survive', same.length === 2 && same.includes('same-a') && same.includes('same-b'), same);
  check('empty placeholder becomes nonempty reasoning', await page.evaluate(() => window.__panSessionStore.getState().currentMessages.some(m => m.nativeItemId === 'empty:0' && m.content === 'placeholder became real reasoning')));
  await release('refresh-final-release');
  await poll(() => api(`/api/sessions/${id}`), s => s.lastResult?.result?.endsWith('23 completed'), 'durable terminal');
  await page.waitForFunction(id => Boolean(window.__panSessionStore.getState().terminalWatermarks[id]), id);
  await page.waitForTimeout(100);
  await page.screenshot({ path: path.join(runtime, 'terminal-before-history.png') });
  releaseStale();
  await page.waitForTimeout(100);
  releaseFinal();
  await Promise.all(historyDeliveries);
  await page.waitForTimeout(500);
  const history = await api(`/api/sessions/${id}/history?limit=50`);
  const actual = await page.evaluate(() => window.__panSessionStore.getState().currentMessages.filter(m => m.nativeItemId && !m.nativeItemId.startsWith('worker.result:')).map(m => ({ role: m.role, content: m.content, nativeItemId: m.nativeItemId })));
  evidence.durable = history.history.filter(m => m.nativeItemId).map(m => ({ role: m.role, content: m.content, nativeItemId: m.nativeItemId }));
  evidence.projected = actual;
  check('terminal runtime converges without manual refresh', JSON.stringify(actual) === JSON.stringify(evidence.durable), { actual: actual.length, durable: evidence.durable.length });
  evidence.trace = await page.evaluate(() => { window.__refreshStop = true; window.__refreshUnsubscribe(); return window.__refreshTrace; });
  const first = evidence.trace.findIndex(p => p.domPrefix);
  const lost = evidence.trace.slice(first).filter(p => !p.domPrefix);
  check('visible streamed prefix never disappears during history/terminal transitions', first >= 0 && lost.length === 0, { first, lost: lost.length });
  const firstStored = evidence.trace.findIndex(p => p.storePrefix);
  check('store retains the visible prefix at every merge boundary', firstStored >= 0 && evidence.trace.slice(firstStored).every(p => p.storePrefix));
  evidence.events = timeline;
  const domProjection = () => page.evaluate(() => ({
    assistants: [...document.querySelectorAll('.message-row-assistant .msg.assistant')].map(n => n.textContent),
    thinking: [...document.querySelectorAll('.thinking button')].map(n => n.textContent),
    emptyThinking: window.__panSessionStore.getState().currentMessages.filter(m => m.role === 'thinking' && !m.content.trim()).length,
  }));
  evidence.beforeTerminalReload = { rows: actual, dom: await domProjection() };
  await page.screenshot({ path: path.join(runtime, 'completed-before-reload.png') });
  // Finish all delayed response fulfillments before removing the route and
  // actually navigating. Otherwise reload could hide a route teardown race.
  await Promise.all(historyDeliveries);
  await page.unroute(historyPattern);
  await page.reload();
  await select('E2E-A');
  await poll(() => page.evaluate(() => window.__panSessionStore.getState().currentMessages.some(m => m.content.endsWith('23 completed'))), Boolean, 'terminal reload history ready');
  const afterReload = await page.evaluate(() => window.__panSessionStore.getState().currentMessages
    .filter(m => m.nativeItemId && !m.nativeItemId.startsWith('worker.result:'))
    .map(m => ({ role: m.role, content: m.content, nativeItemId: m.nativeItemId })));
  evidence.afterTerminalReload = { rows: afterReload, dom: await domProjection() };
  await page.screenshot({ path: path.join(runtime, 'completed-after-reload.png') });
  check('actual terminal reload contains exactly persisted native rows', JSON.stringify(afterReload) === JSON.stringify(evidence.durable), { before: actual.length, after: afterReload.length, durable: evidence.durable.length });
  evidence.refreshRemovedRows = actual.length - afterReload.length;
  evidence.checks = checks;
  assert.ok(checks.every(c => c.ok), 'transcript refresh gates failed');
  } finally {
    releaseSummary();
    await Promise.allSettled(summaryDeliveries);
    await page.unroute(summaryPattern);
    releaseStale();
    releaseFinal();
    await Promise.allSettled(historyDeliveries);
    await page.unroute(historyPattern);
  }
}

try {
  await freePort();
  server = spawn(python, [path.join(import.meta.dirname, 'frontend-full.server.py')], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PAN_PORT: String(port), PAN_E2E_RUNTIME: runtime,
      PAN_E2E_TRANSCRIPT_REFRESH: '1',
      PAN_E2E_REFRESH_SNAPSHOT_DELAY: snapshotRace ? '3' : '0' },
  });
  const logs = [];
  server.stdout.on('data', chunk => logs.push(chunk));
  server.stderr.on('data', chunk => logs.push(chunk));
  server.on('exit', () => fs.writeFile(path.join(runtime, 'server.log'), Buffer.concat(logs)));
  await poll(async () => { try { return await api('/api/health'); } catch { return null; } }, Boolean, 'fixture ready');
  {
    const login = await fetch(base + '/api/automation/login', { method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'transcript-fixture-password-20261215' }) });
    assert.equal(login.status, 200, 'owned fixture login succeeds');
    fixtureCookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(fixtureCookie, 'login establishes an authenticated browser session');
  }
  await api('/api/sessions?summary=1');
  evidence.identity = JSON.parse(await fs.readFile(path.join(runtime, 'server-identity.json'), 'utf8'));
  assert.equal(path.resolve(evidence.identity.checkout), root);
  assert.equal(path.resolve(evidence.identity.sessionDir), path.join(runtime, 'sessions'));
  assert.equal(evidence.identity.port, port);
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  if (fixtureCookie) {
    const split = fixtureCookie.indexOf('=');
    await page.context().addCookies([{ name: fixtureCookie.slice(0, split),
      value: fixtureCookie.slice(split + 1), url: base }]);
  }
  page.on('pageerror', error => evidence.errors.push(String(error)));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(`${base}/react/?panE2E=1`);
  const id = await select('E2E-A');
  if (refreshMode) {
    await transcriptRefresh(id);
  } else {
  for (const language of ['typescript', 'diff']) {
    const label = `large-code-regression-${language}`;
    await send(label);
    await gate(`${label}-small-ready`);
    const reply = page.locator('.message-row-assistant').filter({ has: page.getByRole('heading', { name: label, exact: true }) });
    await reply.waitFor();
    assert.equal(await reply.getByTestId('large-code-window').count(), 0, 'small code retains normal layout');
    if (language === 'typescript') assert.ok(await reply.locator('.hljs-keyword').count() > 0, 'small code retains highlighting');
    await release(`${label}-small-release`);
    await gate(`${label}-large-ready`);
    const code = reply.getByTestId('large-code-window');
    await code.waitFor();
    assert.ok(await code.locator('[data-code-line]').count() < 100);
    await select('E2E-B');
    await select('E2E-A');
    await code.waitFor();
    await code.evaluate(el => { el.scrollTop = 1000; });
    await page.waitForTimeout(100);
    const oldTop = await code.evaluate(el => el.scrollTop);
    await page.evaluate(() => {
      window.__deltaLongTasks = [];
      window.__deltaObserver = new PerformanceObserver(list => window.__deltaLongTasks.push(...list.getEntries().map(e => e.duration)));
      window.__deltaObserver.observe({ type: 'longtask' });
    });
    await release(`${label}-large-release`);
    await gate(`${label}-finish-ready`);
    await poll(() => page.evaluate(label => window.__panSessionStore.getState().currentMessages.find(m => m.content.startsWith(`# ${label}`))?.content.includes('value1999'), label), Boolean, 'all deltas arrive');
    assert.equal(await code.evaluate(el => el.scrollTop), oldTop, 'live updates preserve internal reading position');
    const tasks = await page.evaluate(() => { window.__deltaObserver.disconnect(); return window.__deltaLongTasks; });
    await release(`${label}-finish-release`);
    const final = await poll(() => api(`/api/sessions/${id}`), s => s.lastResult?.result?.includes(label), 'durable final');
    const text = final.lastResult.result;
    await poll(() => page.evaluate(text => window.__panSessionStore.getState().currentMessages.filter(m => m.role === 'assistant' && m.content === text).length, text), n => n === 1, 'one canonical completed reply');
    const history = await api(`/api/sessions/${id}/history?limit=50`);
    assert.equal(history.history.filter(m => m.role === 'assistant' && m.content === text).length, 1);
    await page.reload();
    await select('E2E-A');
    await poll(() => page.evaluate(text => window.__panSessionStore.getState().currentMessages.some(m => m.content === text), text), Boolean, 'reload matches durable final');
    await code.waitFor();
    await code.hover();
    await page.mouse.wheel(0, 100_000);
    await code.locator('[data-code-line="1999"]').waitFor();
    const bounded = await code.locator('[data-code-line]').count();
    assert.ok(bounded > 0 && bounded < 100);
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true,
        value: { writeText: async text => { window.__copiedCode = text; } } });
    });
    await reply.getByRole('button', { name: 'Copy code', exact: true }).click();
    const copied = await page.evaluate(() => window.__copiedCode);
    assert.equal(copied, text.split(`\`\`\`${language}\n`)[1].split('\n```')[0]);
    const stage = { label, historyCopies: 1, mountedCodeLines: bounded, clipboardMatchesCanonical: true,
      liveReadingPositionPreserved: true, longTasks: tasks };
    evidence.stages.push(stage);
    console.log('PASS', stage);
  }
  await send('thinking-scroll-regression');
  await gate('thinking-ready');
  await page.getByRole('button', { name: 'thinking', exact: true }).last().click();
  const thinking = page.getByTestId('thinking-content-window').last().locator('div').first();
  await thinking.evaluate(el => { el.scrollTop = 500; });
  await thinking.hover();
  await page.mouse.wheel(0, -200);
  await page.waitForTimeout(100);
  const before = await thinking.evaluate(el => el.scrollTop);
  await release('thinking-release');
  await gate('thinking-appended');
  await poll(() => page.evaluate(() => window.__panSessionStore.getState().currentMessages.some(m => m.role === 'thinking' && m.content.includes('Thought 80:'))), Boolean, 'thinking delta visible');
  await page.waitForTimeout(100);
  assert.equal(await thinking.evaluate(el => el.scrollTop), before);
  await release('thinking-finish');
  await poll(() => api(`/api/sessions/${id}`), s => s.lastResult?.result === 'Thinking scroll fixture completed.', 'thinking task completes');
  evidence.stages.push({ label: 'thinking wheel position survives real delta', before });
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileCode = page.getByTestId('large-code-window').last();
  await mobileCode.scrollIntoViewIfNeeded();
  await mobileCode.focus();
  await page.keyboard.press('Home');
  await poll(() => mobileCode.evaluate(el => el.scrollTop), top => top === 0, 'keyboard Home reaches first code line');
  await page.keyboard.press('End');
  await mobileCode.locator('[data-code-line="1999"]').waitFor();
  const mobile = await mobileCode.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return { viewport: window.innerWidth, left: rect.left, right: rect.right,
      bodyWidth: document.body.scrollWidth, mountedLines: el.querySelectorAll('[data-code-line]').length };
  });
  assert.ok(mobile.left >= 0 && mobile.right <= mobile.viewport + 1, 'code stays inside narrow viewport');
  assert.ok(mobile.bodyWidth <= mobile.viewport + 1, 'wide code does not stretch the page');
  assert.ok(mobile.mountedLines < 100);
  evidence.stages.push({ label: '390px code window and keyboard scrolling', ...mobile });
  }
  await page.screenshot({ path: path.join(runtime, 'final.png') });
  assert.deepEqual(evidence.errors, []);
  evidence.pass = true;
} catch (error) {
  evidence.failure = String(error.stack || error);
  await page?.screenshot({ path: path.join(runtime, 'failure.png') }).catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await stop();
  await freePort();
  evidence.cleanup = { portFree: true };
  await fs.writeFile(path.join(runtime, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log('EVIDENCE', runtime);
}
