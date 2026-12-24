#!/usr/bin/env node
/**
 * Investigation probe (not part of `verify`): reproduce cross-tab storage races
 * in a REAL Microsoft Edge with `dist/` loaded, against the live site.
 *
 * Every content script (one per tab) has its own `createRecordQueue`, so the
 * queue serialises writes inside one tab only. This probe checks what happens
 * between tabs, and leaves evidence behind:
 *
 *   E1  two tabs, two practices, answered in lockstep -> are `records` lost?
 *       (run once as-is, once with chrome.storage.local.get slowed down in the
 *       content scripts to widen the read->write window, i.e. a busy browser)
 *   E2  the same practice open in two tabs -> run/session/attempt keys shared
 *   E3  popup setting change + panel collapse at the same moment -> settings
 *       overwritten with a stale copy?
 *   E4  answer a question, then close the tab -> is the held record written?
 *   E5  the write made on completion fails once -> is the record still stored
 *       after Next and on the summary (E5), or after an in-app page change (E5P)?
 *   E6  writes keep failing past Next, then storage recovers -> stored?
 *   E7  reset cannot remove the stored record at first -> removed later?
 *
 * Output: .tmp-caps/multitab-race/<stamp>/ (screenshots, storage dumps, a
 * write log captured inside each content script, and evidence.json).
 *
 * Records are read through scripts/lib/stored-records.mjs (one `rec:` key each,
 * plus a legacy `records` list if one is left).
 *
 * Needs Node 22+ (global WebSocket), or Node 20 with --experimental-websocket.
 *
 * Usage: pnpm run build && node scripts/capture/repro-multitab-race.mjs [E1,E2,E3,E3C,E4,E5,E5P,E6,E7]
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertBrowserRunnable, resolveEdge } from '../lib/browser.mjs';
import { storedRecords } from '../lib/stored-records.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST = path.join(ROOT, 'dist');
// The pid keeps probes started at the same moment out of each other's folder.
const STAMP = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
const OUT = path.join(ROOT, '.tmp-caps', 'multitab-race', STAMP);
const PORT = 10600 + Math.floor(Math.random() * 300);
const ONLY = new Set((process.argv[2] ?? 'E1,E2,E3,E4,E5,E5P,E6,E7').split(','));

// Two URLs of the same "a+b" practice under different paths: the extension
// derives the practice key from the full path, so these are two practices.
const URL_A =
  'https://www.khanacademy.org/math/cc-third-grade-math/imp-addition-and-subtraction/imp-adding-with-regrouping-within-1000/e/addition_4';
const URL_B = 'https://www.khanacademy.org/math/cc-third-grade-math/imp-addition-and-subtraction/e/addition_4';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evidence = { startedAt: new Date().toISOString(), experiments: {} };
const log = (...a) => console.log(...a);

function extensionId(absPath) {
  const d = createHash('sha256').update(path.resolve(absPath)).digest('hex').slice(0, 32);
  return Array.from(d).map((n) => String.fromCharCode(97 + parseInt(n, 16))).join('');
}
const EXT_ID = extensionId(DIST);

/* ---------------------------------------------------------------- CDP */

class Tab {
  constructor(ws, targetId, label) {
    this.ws = ws;
    this.targetId = targetId;
    this.label = label;
    this.id = 0;
    this.pending = new Map();
    this.isolated = null; // content-script world
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Runtime.executionContextCreated') {
        const c = msg.params.context;
        if (c.auxData?.type === 'isolated' && c.auxData?.isDefault === false && c.auxData?.frameId) {
          this.isolated = c.id;
        }
      }
      if (msg.method === 'Runtime.executionContextsCleared') this.isolated = null;
      const entry = msg.id ? this.pending.get(msg.id) : null;
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else entry.resolve(msg.result);
    });
  }
  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, contextId, timeoutMs) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(contextId ? { contextId } : {}),
    }, timeoutMs);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'evaluate failed');
    return r.result?.value;
  }
  /** Evaluate inside the extension's content-script world of this tab. */
  async iso(expression) {
    for (let i = 0; i < 40 && !this.isolated; i += 1) await sleep(250);
    if (!this.isolated) throw new Error(`${this.label}: no content-script world`);
    return this.evaluate(expression, this.isolated);
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, `${name}.png`);
    await writeFile(file, Buffer.from(r.data, 'base64'));
    log(`    screenshot -> ${path.relative(ROOT, file)}`);
    return path.basename(file);
  }
  async close() {
    await fetch(`http://127.0.0.1:${PORT}/json/close/${this.targetId}`).catch(() => undefined);
  }
}

async function openTab(url, label) {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  if (!res.ok) throw new Error(`could not open ${url}: ${res.status}`);
  const target = await res.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('ws error')), { once: true });
    setTimeout(() => reject(new Error('ws timeout')), 20000);
  });
  const tab = new Tab(ws, target.id, label);
  await tab.send('Page.enable');
  await tab.send('Runtime.enable');
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  return tab;
}

async function waitForDevTools() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) return;
    } catch {
      /* not ready */
    }
    await sleep(300);
  }
  throw new Error('devtools endpoint never became ready');
}

/* ------------------------------------------------------- page helpers */

const PANEL = `(() => {
  const host = document.getElementById('khan-academy-timer-host');
  const root = host && host.shadowRoot;
  if (!root) return { present: false };
  const q = (r) => root.querySelector('[data-role="' + r + '"]');
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  return { present: true, visible: host.style.display !== 'none', time: norm(q('time')?.textContent),
    meta: norm(q('meta')?.textContent), foot: norm(q('foot')?.textContent),
    collapsed: q('pill') ? q('pill').style.display !== 'none' : null };
})()`;

const SOLVE = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const region = document.querySelector('form[name="answerform"]');
  if (!region) return { ok: false, reason: 'no region' };
  const m = norm(region.textContent).match(/(\\d[\\d,]*)\\s*[+]\\s*(\\d[\\d,]*)/);
  if (!m) return { ok: false, reason: 'no a+b pattern' };
  const answer = String(Number(m[1].replace(/,/g, '')) + Number(m[2].replace(/,/g, '')));
  const input = region.querySelector('input[type="text"], input:not([type]), textarea');
  if (!input) return { ok: false, reason: 'no input' };
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, answer);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  const btn = document.querySelector('[data-testid="exercise-check-answer"]');
  if (!btn) return { ok: false, reason: 'no check button' };
  btn.click();
  return { ok: true, answer };
})()`;

const FINISHED = `!!document.querySelector('[data-testid="exercise-next-question"]') && !document.querySelector('[data-testid="exercise-check-answer"]')`;
const CLICK_NEXT = `(() => { const b = document.querySelector('[data-testid="exercise-next-question"]'); if (!b) return false; b.click(); return true; })()`;
const SUMMARY_CARD = `(() => {
  const host = document.getElementById('khan-academy-timer-summary');
  const root = host && host.shadowRoot;
  if (!root) return { present: false };
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const rows = Array.from(root.querySelectorAll('tbody tr')).map((r) => norm(r.textContent));
  host.scrollIntoView({ block: 'center' });
  return { present: true, rows, text: norm(root.textContent).slice(0, 400) };
})()`;

/** Close the site's own overlays (cookie banner: least-permissive choice; donation modal). */
const DISMISS = `(() => {
  const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const out = [];
  for (const b of Array.from(document.querySelectorAll('button, [role="button"]'))) {
    const label = norm(b.textContent) + ' ' + norm(b.getAttribute('aria-label'));
    if (/strictly necessary only/.test(label) || /^\\s*close\\b|dismiss/.test(norm(b.getAttribute('aria-label')))) {
      b.click(); out.push(label.trim().slice(0, 40));
    }
  }
  return out;
})()`;

/** Screenshot only the end-of-exercise card (the extension's shadow host). */
async function shotCard(tab, name) {
  await tab.evaluate(DISMISS).catch(() => null);
  await sleep(800);
  const rect = await tab.evaluate(`(() => { const h = document.getElementById('khan-academy-timer-summary'); if (!h) return null; h.scrollIntoView({ block: 'center' }); const r = h.getBoundingClientRect(); return { x: r.x, y: r.y + window.scrollY, width: r.width, height: r.height }; })()`);
  if (!rect || rect.height < 5) return null;
  const r = await tab.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { ...rect, scale: 1 } });
  const file = path.join(OUT, `${name}.png`);
  await writeFile(file, Buffer.from(r.data, 'base64'));
  log(`    card screenshot -> ${path.relative(ROOT, file)}`);
  return path.basename(file);
}

async function waitPanel(tab, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const p = await tab.evaluate(PANEL).catch(() => null);
    if (p?.visible) return p;
    await sleep(800);
  }
  return null;
}

async function answer(tab) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const s = await tab.evaluate(SOLVE).catch((e) => ({ ok: false, reason: e.message }));
    if (!s?.ok) return s;
    await sleep(2600);
    if (await tab.evaluate(FINISHED).catch(() => false)) return s;
  }
  return { ok: false, reason: 'never graded correct' };
}

/**
 * Observation hook inside the content-script world: logs every records write
 * (how many rows it read, how many it wrote). With `delayMs` it also slows
 * down `get`, standing in for a busy browser; nothing else is changed.
 */
const instrument = (label, delayMs) => `(() => {
  const area = chrome.storage.local;
  if (area.__probe) { area.__probe.delayMs = ${delayMs}; return 'already'; }
  const probe = (area.__probe = { label: ${JSON.stringify(label)}, delayMs: ${delayMs}, writes: [] });
  const get = area.get.bind(area);
  const set = area.set.bind(area);
  area.get = async (...args) => {
    const r = await get(...args);
    if (probe.delayMs) await new Promise((res) => setTimeout(res, probe.delayMs));
    return r;
  };
  area.set = async (items) => {
    // Records are one 'rec:' key each: log every record key written.
    for (const [key, r] of Object.entries(items || {})) {
      if (!key.startsWith('rec:')) continue;
      probe.writes.push({ at: Date.now(), key,
        last: (r.exerciseKey || '').split('/').slice(-3).join('/') + ' q' + r.questionIndex });
    }
    return set(items);
  };
  return 'installed';
})()`;
const PROBE_LOG = `(chrome.storage.local.__probe || { writes: [] }).writes`;

/* -------------------------------------------------------- the browser */

let popup;
const POPUP_READY = `typeof chrome !== 'undefined' && !!chrome.storage && document.readyState === 'complete'`;

/** Open the popup page and wait (bounded) until chrome.storage is there. */
async function openPopup() {
  const tab = await openTab(`chrome-extension://${EXT_ID}/popup.html`, 'popup');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await tab.evaluate(POPUP_READY, undefined, 1000).catch(() => false)) return tab;
    await sleep(150);
  }
  throw new Error('popup page not ready within 8 s');
}

/**
 * Evaluate in the popup's extension context. A popup that stopped answering
 * (seen on this build) is replaced by a fresh one instead of stalling the run.
 */
async function inPopup(expression) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await popup.evaluate(expression, undefined, 5000);
    } catch (error) {
      log(`    popup did not answer (${error.message}); reopening it`);
      await popup.close();
      popup = await openPopup();
    }
  }
  throw new Error('popup never answered');
}

async function storageDump() {
  return inPopup(`chrome.storage.local.get(null)`);
}
async function resetStorage() {
  await inPopup(`(async () => {
    await chrome.storage.local.clear();
    await chrome.storage.local.set({ settings: { language: 'zh-CN' } });
  })()`);
}
async function saveJson(name, data) {
  await writeFile(path.join(OUT, `${name}.json`), JSON.stringify(data, null, 2));
}
function recordsByPractice(dump) {
  const rows = storedRecords(dump);
  const out = {};
  for (const r of rows) {
    const k = r.exerciseKey.includes('imp-adding-with-regrouping') ? 'A' : 'B';
    out[k] = (out[k] ?? 0) + 1;
  }
  return { total: rows.length, byTab: out };
}

/* -------------------------------------------------------- experiments */

/** E1: two tabs, two practices, answered and advanced in lockstep. */
async function e1(variant, delayMs) {
  const name = `E1-${variant}`;
  log(`\n[${name}] two tabs, two practices, lockstep (content-script get delay ${delayMs} ms)`);
  await resetStorage();
  const a = await openTab(URL_A, 'A');
  const b = await openTab(URL_B, 'B');
  const result = { delayMs, rounds: [], expected: { A: 0, B: 0 } };
  try {
    const [pa, pb] = await Promise.all([waitPanel(a), waitPanel(b)]);
    if (!pa || !pb) throw new Error(`panel missing A=${!!pa} B=${!!pb}`);
    await Promise.all([a.iso(instrument('A', delayMs)), b.iso(instrument('B', delayMs))]);
    await Promise.all([a.shot(`${name}-01-tabA-start`), b.shot(`${name}-01-tabB-start`)]);

    for (let round = 1; round <= 8; round += 1) {
      const [sa, sb] = await Promise.all([answer(a), answer(b)]);
      if (!sa?.ok || !sb?.ok) {
        log(`  round ${round}: cannot answer (A=${JSON.stringify(sa)} B=${JSON.stringify(sb)})`);
        break;
      }
      result.expected.A += 1;
      result.expected.B += 1;
      // Both learners press "Next" at the same moment.
      const [na, nb] = await Promise.all([a.evaluate(CLICK_NEXT), b.evaluate(CLICK_NEXT)]);
      await sleep(4500);
      const dump = await storageDump();
      const counts = recordsByPractice(dump);
      result.rounds.push({ round, nextA: na, nextB: nb, stored: counts, expected: { ...result.expected } });
      log(`  round ${round}: expected A=${result.expected.A} B=${result.expected.B} | stored ${JSON.stringify(counts)}`);
      const [ca, cb] = await Promise.all([a.evaluate(SUMMARY_CARD), b.evaluate(SUMMARY_CARD)]);
      if (ca.present && cb.present) break;
    }
    await sleep(3000);
    const [ca, cb] = await Promise.all([a.evaluate(SUMMARY_CARD), b.evaluate(SUMMARY_CARD)]);
    result.summaryA = ca;
    result.summaryB = cb;
    await Promise.all([a.evaluate(DISMISS).catch(() => null), b.evaluate(DISMISS).catch(() => null)]);
    await sleep(800);
    await Promise.all([a.shot(`${name}-02-tabA-end`), b.shot(`${name}-02-tabB-end`)]);
    result.cardShots = { A: await shotCard(a, `${name}-04-tabA-card`), B: await shotCard(b, `${name}-04-tabB-card`) };
    result.writeLog = { A: await a.iso(PROBE_LOG).catch(() => null), B: await b.iso(PROBE_LOG).catch(() => null) };
    const dump = await storageDump();
    result.finalStored = recordsByPractice(dump);
    await saveJson(`${name}-storage`, dump);
    await popup.send('Page.reload');
    await sleep(2500);
    result.popupShot = await popup.shot(`${name}-03-popup-records`);
    const lost = result.expected.A + result.expected.B - result.finalStored.total;
    result.verdict =
      result.rounds.length === 0
        ? 'INCONCLUSIVE: no round completed in both tabs'
        : lost > 0
          ? `REPRODUCED: ${lost} record(s) lost`
          : `not reproduced in ${result.rounds.length} round(s)`;
    log(`  -> ${result.verdict}  final=${JSON.stringify(result.finalStored)} expected=${JSON.stringify(result.expected)}`);
  } catch (error) {
    result.error = error.message;
    log(`  error: ${error.message}`);
  } finally {
    await a.close();
    await b.close();
  }
  evidence.experiments[name] = result;
}

/** E2: the same practice in two tabs. */
async function e2() {
  const name = 'E2-same-practice';
  log(`\n[${name}] the same practice open in two tabs`);
  await resetStorage();
  const a = await openTab(URL_A, 'A');
  const b = await openTab(URL_A, 'B');
  const result = { steps: [] };
  const keys = (dump) =>
    Object.fromEntries(Object.entries(dump).filter(([k]) => /^(run|session|attempt):/.test(k)).map(([k, v]) => [k.split('/').slice(-2).join('/') + ' [' + k.split(':')[0] + ']', v]));
  try {
    const [pa, pb] = await Promise.all([waitPanel(a), waitPanel(b)]);
    if (!pa || !pb) throw new Error(`panel missing A=${!!pa} B=${!!pb}`);
    result.steps.push({ step: 'both tabs opened', keys: keys(await storageDump()) });
    // Tab A works through two questions, tab B only sits on its first one.
    let answeredA = 0;
    for (let i = 0; i < 2; i += 1) {
      const s = await answer(a);
      if (!s?.ok) break;
      answeredA += 1;
      await a.evaluate(CLICK_NEXT);
      await sleep(4500);
    }
    await sleep(6000); // let B checkpoint its own session
    result.steps.push({ step: `A answered ${answeredA}, B answered 0`, keys: keys(await storageDump()) });
    await Promise.all([a.shot(`${name}-01-tabA`), b.shot(`${name}-01-tabB`)]);
    // Now B finishes the practice; its summary card shows what it thinks B did.
    let answeredB = 0;
    for (let i = 0; i < 8; i += 1) {
      const card = await b.evaluate(SUMMARY_CARD);
      if (card.present) break;
      const s = await answer(b);
      if (!s?.ok) break;
      answeredB += 1;
      await b.evaluate(CLICK_NEXT);
      await sleep(4500);
    }
    await sleep(3000);
    const cardB = await b.evaluate(SUMMARY_CARD);
    result.answered = { A: answeredA, B: answeredB };
    result.summaryB = cardB;
    await b.evaluate(DISMISS).catch(() => null);
    await sleep(800);
    await b.shot(`${name}-02-tabB-summary`);
    result.cardShot = await shotCard(b, `${name}-03-tabB-card`);
    result.recordRows = storedRecords(await storageDump()).map((r) => ({ q: r.questionIndex, startedAt: r.startedAt, ms: r.durationMs }));
    const dump = await storageDump();
    result.steps.push({ step: 'B reached the summary', keys: keys(dump) });
    await saveJson(`${name}-storage`, dump);
    const rows = cardB.present ? cardB.rows.length : null;
    result.verdict =
      rows === null
        ? 'summary card not reached'
        : rows > answeredB
          ? `REPRODUCED: tab B's card lists ${rows} rows but B answered ${answeredB} (A's questions mixed in)`
          : `card rows=${rows}, B answered=${answeredB}`;
    log(`  -> ${result.verdict}`);
  } catch (error) {
    result.error = error.message;
    log(`  error: ${error.message}`);
  } finally {
    await a.close();
    await b.close();
  }
  evidence.experiments[name] = result;
}

/** E3: popup language change and panel collapse at the same moment. */
async function e3(control = false) {
  const name = control ? 'E3-control-popup-only' : 'E3-settings';
  log(`\n[${name}] popup changes the language while a tab collapses its panel`);
  await resetStorage();
  const a = await openTab(URL_A, 'A');
  const result = { trials: [] };
  try {
    if (!(await waitPanel(a))) throw new Error('panel missing');
    for (let t = 1; t <= 6; t += 1) {
      await inPopup(`chrome.storage.local.get('settings').then(({settings}) => chrome.storage.local.set({ settings: Object.assign({}, settings, { language: 'zh-CN' }) }))`);
      await popup.send('Page.reload');
      await sleep(2000);
      await sleep(1500); // the tab has received the zh-CN settings by now
      const target = 'en';
      // The user picks English in the popup; at the same moment the panel's
      // collapse button is clicked in the tab.
      await Promise.all([
        popup.evaluate(`(() => { const s = document.getElementById('language'); s.value = '${target}'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`),
        control ? Promise.resolve(true) : a.evaluate(`(() => { const r = document.getElementById('khan-academy-timer-host').shadowRoot; const b = r.querySelector('[data-role="collapse"]') ; const p = r.querySelector('[data-role="pill"]'); (p && p.style.display !== 'none' ? p : b).click(); return true; })()`),
      ]);
      await sleep(1500);
      const { settings } = await inPopup(`chrome.storage.local.get('settings')`);
      const kept = settings?.language === target;
      result.trials.push({ trial: t, wanted: target, stored: settings?.language, collapsed: settings?.overlayCollapsed });
      log(`  trial ${t}: user picked ${target}, storage has language=${settings?.language} -> ${kept ? 'kept' : 'LOST'}`);
      if (!kept && !result.lostShot) {
        await popup.send('Page.reload');
        await sleep(2000);
        result.lostShot = await popup.shot(`${name}-01-popup-after-lost-change`);
        await a.shot(`${name}-02-tabA-after-lost-change`);
      }
    }
    const lost = result.trials.filter((x) => x.stored !== x.wanted).length;
    result.verdict = lost > 0 ? `REPRODUCED: ${lost}/${result.trials.length} language changes overwritten` : 'not reproduced';
    log(`  -> ${result.verdict}`);
  } catch (error) {
    result.error = error.message;
    log(`  error: ${error.message}`);
  } finally {
    await a.close();
  }
  evidence.experiments[name] = result;
}

/** E4: answer a question and close the tab before moving on. */
async function e4() {
  const name = 'E4-close-tab';
  log(`\n[${name}] answer, then close the tab without pressing Next`);
  await resetStorage();
  const result = { trials: [] };
  for (let t = 1; t <= 3; t += 1) {
    const tab = await openTab(URL_A, `C${t}`);
    try {
      if (!(await waitPanel(tab))) throw new Error('panel missing');
      const before = storedRecords(await storageDump()).length;
      const s = await answer(tab);
      if (!s?.ok) throw new Error(`cannot answer: ${JSON.stringify(s)}`);
      await sleep(1500);
      const panel = await tab.evaluate(PANEL);
      if (t === 1) await tab.shot(`${name}-01-answered-before-close`);
      await tab.close();
      await sleep(2500);
      const after = storedRecords(await storageDump()).length;
      result.trials.push({ trial: t, panelTime: panel?.time, recordsBefore: before, recordsAfter: after, written: after > before });
      log(`  trial ${t}: panel ${panel?.time}, records ${before} -> ${after} ${after > before ? '(written)' : '(LOST)'}`);
    } catch (error) {
      result.trials.push({ trial: t, error: error.message });
      log(`  trial ${t} error: ${error.message}`);
      await tab.close();
    }
  }
  const lost = result.trials.filter((x) => x.written === false).length;
  const valid = result.trials.filter((x) => !x.error).length;
  result.verdict =
    valid === 0
      ? 'INCONCLUSIVE: no trial completed'
      : lost > 0
        ? `REPRODUCED: ${lost}/${valid} answered questions never stored`
        : `not reproduced: ${valid}/${valid} stored (${result.trials.length - valid} trial(s) did not complete)`;
  log(`  -> ${result.verdict}`);
  await popup.send('Page.reload');
  await sleep(2000);
  await popup.shot(`${name}-02-popup-records`);
  evidence.experiments[name] = result;
}

/**
 * Make the next `times` record writes of this tab's content script fail, then
 * let storage work again. Only `rec:` writes are touched.
 */
const failRecordWrites = (times) => `(() => {
  const area = chrome.storage.local;
  if (!area.__fail) {
    const f = (area.__fail = { armed: 0, failed: 0, passed: 0 });
    const set = area.set.bind(area);
    area.set = async (items) => {
      if (Object.keys(items || {}).some((k) => k.startsWith('rec:'))) {
        if (f.armed > 0) { f.armed -= 1; f.failed += 1; throw new Error('injected: record write failed'); }
        f.passed += 1;
      }
      return set(items);
    };
  }
  area.__fail.armed = ${times};
  return true;
})()`;
const FAIL_STATS = `chrome.storage.local.__fail`;

/** What the page looks like when a step could not be done, for the evidence. */
const PAGE_DIAG = `(() => ({
  path: location.pathname,
  ageMs: Math.round(performance.now()),
  nav: performance.getEntriesByType('navigation')[0]?.type,
  marker: window.__samePage === true,
  form: !!document.querySelector('form[name="answerform"]'),
  testids: Array.from(document.querySelectorAll('[data-testid^="exercise-"]')).map((e) => e.getAttribute('data-testid')).slice(0, 12),
  text: (document.querySelector('main') || document.body).innerText.replace(/\\s+/g, ' ').slice(0, 200),
}))()`;

/** Wait until the question can be answered, on two readings in a row. */
async function waitAnswerable(tab, ms = 15000) {
  const end = Date.now() + ms;
  let seen = 0;
  while (Date.now() < end) {
    const ok = await tab
      .evaluate(`!!document.querySelector('form[name="answerform"] input') && !!document.querySelector('[data-testid="exercise-check-answer"]')`)
      .catch(() => false);
    seen = ok ? seen + 1 : 0;
    if (seen >= 2) return true;
    await sleep(400);
  }
  return false;
}

/** Open the practice until a question is really on screen (some loads show none). */
async function openWithQuestion(label) {
  for (let i = 1; i <= 4; i += 1) {
    const tab = await openTab(URL_A, `${label}${i}`);
    if ((await waitPanel(tab, 15000)) && (await waitAnswerable(tab))) return tab;
    await tab.close();
  }
  return null;
}

/** E5: the write made on completion fails once; is the record still stored? */
async function e5(part) {
  const name = part === 'park' ? 'E5P-failed-write-leave' : 'E5-failed-write';
  log(`\n[${name}] ${part === 'park' ? 'the first record write fails once, then the learner follows a link' : 'record writes fail until the learner leaves each question'}`);
  await resetStorage();
  const result = { questions: [] };
  evidence.experiments[name] = result;
  const count = async () => storedRecords(await storageDump()).length;

  let tab;
  if (part !== 'park') {
    // Next question, and the summary after the last one.
    tab = await openWithQuestion('F');
    try {
      if (!tab) throw new Error('no question could be opened');
      for (let q = 1; q <= 8; q += 1) {
        await tab.iso(failRecordWrites(1e6));
        const before = await count();
        if (!(await waitAnswerable(tab))) {
          result.diag = await tab.evaluate(PAGE_DIAG).catch((e) => e.message);
          log(`  page: ${JSON.stringify(result.diag)}`);
          await tab.shot(`${name}-diag`);
        }
        const s = await answer(tab);
        if (!s?.ok) throw new Error(`cannot answer question ${q}: ${JSON.stringify(s)}`);
        await sleep(800);
        const afterAnswer = await count();
        const stats = await tab.iso(FAIL_STATS);
        // Storage recovers only at the moment the learner leaves the question.
        await tab.iso(failRecordWrites(0));
        await tab.evaluate(CLICK_NEXT);
        await sleep(5000);
        const afterLeave = await count();
        const card = await tab.evaluate(SUMMARY_CARD);
        const row = { question: q, before, afterAnswer, afterLeave, injectedFailures: stats.failed, leftTo: card.present ? 'summary' : 'next question' };
        result.questions.push(row);
        log(`  question ${q}: records ${before} -> (write failed) ${afterAnswer} -> ${row.leftTo} ${afterLeave}`);
        if (card.present) {
          result.cardRows = card.rows;
          log(`  card: ${JSON.stringify(card.rows)}`);
          await tab.evaluate(DISMISS).catch(() => null);
          result.cardShot = await shotCard(tab, `${name}-01-summary-card`);
          break;
        }
      }
    } catch (error) {
      result.error = error.message;
      log(`  error: ${error.message}`);
    } finally {
      await tab?.close();
    }
    await popup.close();
    popup = await openPopup();
    await sleep(1500);
    await popup.shot(`${name}-02-popup-records`);
    await saveJson(`${name}-storage`, await storageDump());
  } else {
    // Leaving through an in-app link (no page load) to something else.
    tab = await openWithQuestion('P');
    try {
      if (!tab) throw new Error('no question could be opened');
      await tab.iso(failRecordWrites(1));
      const s = await answer(tab);
      if (!s?.ok) throw new Error(`cannot answer: ${JSON.stringify(s)}`);
      await sleep(800);
      const afterAnswer = await count();
      const stats = await tab.iso(FAIL_STATS);
      const link = await tab.evaluate(`(() => {
        window.__samePage = true;
        const here = location.pathname;
        const a = Array.from(document.querySelectorAll('a[href]')).find((x) =>
          x.origin === location.origin && x.pathname !== here && /\\/(v|e|a)\\/[^/]+$/.test(x.pathname));
        if (!a) return null;
        a.click();
        return a.pathname;
      })()`);
      // KA may change the route in-app, or load a whole new page: note which.
      const timeline = [];
      const clicked = Date.now();
      while (Date.now() - clicked < 6000) {
        const at = await tab.evaluate(`({ path: location.pathname, inApp: window.__samePage === true })`, undefined, 2000).catch(() => null);
        const state = at === null ? 'loading' : `${at.path === link ? 'target' : 'practice'}/${at.inApp ? 'same document' : 'new document'}`;
        if (timeline.at(-1)?.state !== state) timeline.push({ ms: Date.now() - clicked, state });
        await sleep(40);
      }
      const now = await tab.evaluate(`({ path: location.pathname, inApp: window.__samePage === true })`);
      result.park = { afterAnswer, afterLeave: await count(), injectedFailures: stats.failed, link, now, timeline };
      log(`  other page: records (first write failed) ${afterAnswer} -> ${result.park.afterLeave}  ${JSON.stringify(timeline)}`);
      await tab.evaluate(DISMISS).catch(() => null);
      await tab.shot(`${name}-03-after-leaving`);
    } catch (error) {
      result.parkError = error.message;
      log(`  other page error: ${error.message}`);
    } finally {
      await tab?.close();
    }
  }

  // Only cases where the injected failure really hit count.
  const valid = [
    ...result.questions.filter((x) => x.injectedFailures >= x.question && x.afterAnswer === x.before),
    ...(result.park?.injectedFailures === 1 && result.park.link === result.park.now.path
      ? [{ before: 0, afterLeave: result.park.afterLeave }] : []),
  ];
  const lost = valid.filter((x) => x.afterLeave <= x.before).length;
  result.verdict = valid.length === 0 ? 'INCONCLUSIVE: no valid case'
    : lost > 0 ? `REPRODUCED: ${lost}/${valid.length} answered questions lost`
      : `not reproduced: ${valid.length}/${valid.length} stored after a failed write`;
  log(`  -> ${result.verdict}`);
}

/** Make this tab's removals of `rec:` keys fail (or work again). */
const failRecordRemoves = (on) => `(() => {
  const area = chrome.storage.local;
  if (!area.__failRemove) {
    const f = (area.__failRemove = { on: false, failed: 0 });
    const remove = area.remove.bind(area);
    area.remove = async (keys) => {
      if (f.on && [].concat(keys).some((k) => String(k).startsWith('rec:'))) {
        f.failed += 1;
        throw new Error('injected: record removal failed');
      }
      return remove(keys);
    };
  }
  area.__failRemove.on = ${on};
  return area.__failRemove.failed;
})()`;

/** E6: storage stays broken past leaving the question, then recovers. */
async function e6() {
  const name = 'E6-late-recovery';
  log(`\n[${name}] writes still fail when the learner moves on; storage recovers later`);
  await resetStorage();
  const result = {};
  evidence.experiments[name] = result;
  const tab = await openWithQuestion('L');
  try {
    if (!tab) throw new Error('no question could be opened');
    await tab.iso(failRecordWrites(1e6));
    const s = await answer(tab);
    if (!s?.ok) throw new Error(`cannot answer: ${JSON.stringify(s)}`);
    result.meta = [(await tab.evaluate(PANEL)).meta];
    await tab.evaluate(CLICK_NEXT);
    await sleep(5000);
    result.meta.push((await tab.evaluate(PANEL)).meta);
    result.whileFailing = storedRecords(await storageDump()).length;
    result.injectedFailures = (await tab.iso(FAIL_STATS)).failed;
    await tab.iso(failRecordWrites(0));
    await sleep(3000);
    result.afterRecovery = storedRecords(await storageDump()).length;
    await tab.shot(`${name}-01-next-question`);
    log(`  ${result.meta.join(' -> ')}: ${result.injectedFailures} writes failed, records ${result.whileFailing} -> storage recovers ${result.afterRecovery}`);
    const moved = result.meta[0] !== result.meta[1];
    result.verdict = !moved || result.whileFailing !== 0 || result.injectedFailures < 1
      ? 'INCONCLUSIVE: the case was not set up'
      : result.afterRecovery === 1 ? 'not reproduced: stored once storage recovered' : `REPRODUCED: ${result.afterRecovery} records after recovery`;
  } catch (error) {
    result.error = error.message;
    result.verdict = `INCONCLUSIVE: ${error.message}`;
  } finally {
    await tab?.close();
  }
  log(`  -> ${result.verdict}`);
}

/** E7: "Reset this question" cannot remove the stored record at first. */
async function e7() {
  const name = 'E7-failed-reset-removal';
  log(`\n[${name}] reset after answering while removals fail; storage recovers later`);
  await resetStorage();
  const result = {};
  evidence.experiments[name] = result;
  const tab = await openWithQuestion('R');
  try {
    if (!tab) throw new Error('no question could be opened');
    const s = await answer(tab);
    if (!s?.ok) throw new Error(`cannot answer: ${JSON.stringify(s)}`);
    await sleep(500);
    const starts = async () => storedRecords(await storageDump()).map((r) => r.startedAt);
    result.answered = await starts();
    await tab.iso(failRecordRemoves(true));
    await tab.evaluate(`document.getElementById('khan-academy-timer-host').shadowRoot.querySelector('[data-role="reset"]').click()`);
    await sleep(2500);
    result.whileFailing = await starts();
    result.injectedFailures = await tab.iso(failRecordRemoves(false));
    await sleep(3000);
    // Leaving the question finalises the retimed stretch.
    await tab.evaluate(CLICK_NEXT);
    await sleep(4500);
    result.final = await starts();
    const old = result.answered[0];
    log(`  answered ${JSON.stringify(result.answered)}; ${result.injectedFailures} removals failed ${JSON.stringify(result.whileFailing)}; final ${JSON.stringify(result.final)}`);
    result.verdict = result.answered.length !== 1 || result.injectedFailures < 1 || !result.whileFailing.includes(old)
      ? 'INCONCLUSIVE: the case was not set up'
      : result.final.includes(old) ? `REPRODUCED: the reset record is still stored (${result.final.length} records)` : `not reproduced: the reset record is gone (${result.final.length} record(s) left)`;
    await popup.close();
    popup = await openPopup();
    await sleep(1200);
    await popup.shot(`${name}-01-popup-records`);
  } catch (error) {
    result.error = error.message;
    result.verdict = `INCONCLUSIVE: ${error.message}`;
  } finally {
    await tab?.close();
  }
  log(`  -> ${result.verdict}`);
}

/* --------------------------------------------------------------- main */

async function main() {
  if (typeof WebSocket === 'undefined') {
    throw new Error('this probe needs Node 22+ (or Node 20 with --experimental-websocket)');
  }
  assertBrowserRunnable();
  await mkdir(OUT, { recursive: true });
  const profile = await mkdtemp(path.join(tmpdir(), 'kat-race-'));
  const edge = spawn(
    resolveEdge(),
    [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-crash-reporter', '--disable-breakpad', `--crash-dumps-dir=${profile}/crash`,
      '--no-first-run', '--no-default-browser-check', '--no-service-autorun',
      '--disable-features=Translate,MediaRouter', '--lang=zh-CN',
      // Background tabs must keep running timers like a visible one would.
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`,
      `--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`,
      '--window-size=1280,900', 'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );
  try {
    await waitForDevTools();
    const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
    evidence.browser = version.Browser;
    evidence.extensionId = EXT_ID;
    log(`browser: ${version.Browser}   extension: ${EXT_ID}   out: ${path.relative(ROOT, OUT)}`);
    popup = await openPopup();
    if (ONLY.has('E1')) {
      await e1('natural', 0);
      await e1('slow-storage', 250);
    }
    if (ONLY.has('E2')) await e2();
    if (ONLY.has('E3')) await e3();
    if (ONLY.has('E3C')) await e3(true);
    if (ONLY.has('E4')) await e4();
    if (ONLY.has('E5')) await e5();
    if (ONLY.has('E5P')) await e5('park');
    if (ONLY.has('E6')) await e6();
    if (ONLY.has('E7')) await e7();
  } finally {
    evidence.finishedAt = new Date().toISOString();
    try {
      await saveJson('evidence', evidence);
    } finally {
      edge.kill('SIGKILL');
      await sleep(600);
      await rm(profile, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  log('\nverdicts:');
  for (const [k, v] of Object.entries(evidence.experiments)) log(`  ${k}: ${v.verdict ?? v.error}`);
  log(`evidence: ${path.relative(ROOT, OUT)}`);
}

main().catch((error) => {
  console.error('probe failed:', error);
  process.exitCode = 1;
});
