#!/usr/bin/env node
/**
 * Интеграционный тест расширения без зависимостей.
 *
 * Запускает локальный сервер с test/fixture.html, Chromium с расширением,
 * проверяет конвертацию, динамический контент, настройки и попап.
 *
 * Нужен Chromium или Chrome for Testing: обычный Google Chrome игнорирует
 * флаги --load-extension / --disable-extensions-except.
 *
 * Запуск:  node test/integration.mjs
 *          CHROME_BIN=/путь/к/Chromium node test/integration.mjs
 */
import { spawn } from 'node:child_process';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTTP_PORT = 8000 + Math.floor(Math.random() * 800);
const CDP_PORT = 9400 + Math.floor(Math.random() * 400);
const PAGE_URL = `http://127.0.0.1:${HTTP_PORT}/fixture.html`;

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function resolveChrome() {
  if (process.env.CHROME_BIN) {
    if (!(await exists(process.env.CHROME_BIN))) {
      throw new Error('CHROME_BIN не найден: ' + process.env.CHROME_BIN);
    }
    return process.env.CHROME_BIN;
  }

  const candidates = [
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
  ];

  // Chromium, установленный Playwright.
  const playwrightRoot = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  try {
    const builds = (await readdir(playwrightRoot))
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const build of builds) {
      candidates.unshift(path.join(playwrightRoot, build, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'));
    }
  } catch {
    // Каталога Playwright нет — это нормально.
  }

  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }

  throw new Error(
    'Не найден Chromium. Установите Chromium/Chrome for Testing и задайте CHROME_BIN.\n' +
    'Обычный Google Chrome не подходит: он игнорирует --load-extension.'
  );
}

let failed = false;
const results = [];

function log(ok, name, detail = '') {
  results.push({ ok, name, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed = true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, { timeout = 30000, interval = 250, label = 'condition' } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Таймаут ожидания: ${label}${lastError ? ' — ' + lastError.message : ''}`);
}

async function getTargets() {
  const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  return response.json();
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();

  ws.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!message.id) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  });

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('Ошибка WebSocket')), { once: true });
  });

  return {
    ready,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  };
}

async function evaluate(client, expression, awaitPromise = false) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true
  });
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description
      || result.exceptionDetails.text
      || 'Ошибка evaluate'
    );
  }
  return result.result.value;
}

function rubValue(text) {
  const match = String(text)
    .replace(/[\u00A0\u202F]/g, ' ')
    .match(/([\d\s]+(?:,\d+)?)\s*₽/);
  if (!match) return null;
  return Number(match[1].replace(/\s/g, '').replace(',', '.'));
}

const chromePath = await resolveChrome();
console.log('Chromium:', chromePath);

const server = spawn('python3', [
  '-m', 'http.server', String(HTTP_PORT),
  '--bind', '127.0.0.1',
  '--directory', path.join(ROOT, 'test')
], { stdio: 'ignore' });

const profile = await mkdtemp(path.join(os.tmpdir(), 'ccx-profile-'));
const chrome = spawn(chromePath, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--use-mock-keychain',
  '--password-store=basic',
  '--disable-sync',
  '--disable-background-networking',
  '--disable-component-update',
  '--user-data-dir=' + profile,
  '--disable-extensions-except=' + ROOT,
  '--load-extension=' + ROOT,
  '--remote-debugging-port=' + CDP_PORT,
  '--window-size=1200,1000',
  PAGE_URL
], { stdio: ['ignore', 'ignore', 'ignore'], detached: true });

let page = null;

try {
  const pageTarget = await waitFor(async () => {
    const targets = await getTargets();
    return targets.find((target) => target.type === 'page' && target.url.includes('fixture.html'));
  }, { label: 'страница с фикстурой' });

  page = connect(pageTarget.webSocketDebuggerUrl);
  await page.ready;
  await page.send('Runtime.enable');

  await waitFor(async () => (
    await evaluate(page, `document.querySelectorAll('.ccx-rub-badge').length`)
  ) > 0, { label: 'первый бейдж' });
  await sleep(1200);

  const structured = await evaluate(page, `(() => {
    const unit = document.querySelector('[data-usage-layout-font="unit"]');
    const group = unit.parentElement;
    const badge = unit.nextElementSibling;
    return {
      value: group.querySelector('[data-usage-layout-font="value"]').textContent,
      unit: unit.textContent,
      badgeText: badge && badge.className.includes('ccx-rub-badge') ? badge.textContent : null,
      badgeTitle: badge && badge.title || null,
      containerMarked: group.hasAttribute('data-ccx-container')
    };
  })()`);

  log(
    Boolean(structured.badgeText && structured.badgeText.startsWith('≈ ')),
    'структурированная цена получила бейдж',
    JSON.stringify(structured)
  );
  log(structured.containerMarked, 'контейнер помечен как обработанный');

  const rateMatch = String(structured.badgeTitle || '')
    .replace(/[\u00A0\u202F]/g, ' ')
    .match(/1 CNY = ([\d\s]+(?:,\d+)?) ₽/);
  const rate = rateMatch
    ? Number(rateMatch[1].replace(/\s/g, '').replace(',', '.'))
    : null;
  log(Number.isFinite(rate) && rate > 0, 'в подсказке есть курс CNY', rateMatch ? rateMatch[0] : '');

  const expected = rate ? 29.45 * rate : null;
  const actual = rubValue(structured.badgeText || '');
  log(
    actual != null && expected != null && Math.abs(actual - expected) < 0.05,
    'сумма ¥29.45 пересчитана верно',
    `ожидалось ${expected?.toFixed(2)}, получено ${actual}`
  );

  const countDefault = await evaluate(page, `document.querySelectorAll('.ccx-rub-badge').length`);
  log(countDefault === 9, 'по умолчанию конвертируется только CNY (9 бейджей)', 'получено ' + countDefault);

  const allBadges = await evaluate(page, `[...document.querySelectorAll('.ccx-rub-badge')].map((badge) => badge.textContent)`);
  console.log('  бейджи:', JSON.stringify(allBadges));

  log(
    !allBadges.some((text) => text.includes('$') || text.includes('€')),
    'USD/EUR пока не конвертируются'
  );

  await evaluate(page, `document.getElementById('add').click()`);
  await waitFor(async () => (
    await evaluate(page, `document.querySelectorAll('.ccx-rub-badge').length`)
  ) === 10, { label: 'бейдж динамической цены' });
  log(true, 'динамически добавленная цена сконвертирована');

  await evaluate(page, `document.getElementById('change').click()`);
  await waitFor(async () => {
    const text = await evaluate(page, `document.querySelector('#dynamic .ccx-rub-badge')?.textContent || ''`);
    const value = rubValue(text);
    return value != null && rate != null && Math.abs(value - 88.8 * rate) <= 0.6;
  }, { label: 'обновлённый бейдж динамической цены', timeout: 10000 });
  log(true, 'бейдж обновился при изменении цены');

  const swTarget = await waitFor(async () => {
    const targets = await getTargets();
    return targets.find((target) => target.type === 'service_worker' && target.url.endsWith('/background.js'));
  }, { label: 'service worker', timeout: 15000 });

  const extensionId = new URL(swTarget.url).host;
  log(true, 'service worker найден', extensionId);

  const sw = connect(swTarget.webSocketDebuggerUrl);
  await sw.ready;
  await sw.send('Runtime.enable');

  await evaluate(sw, `chrome.storage.sync.set({ ccxSettings: { enabled: true, allCurrencies: true } }).then(() => true)`, true);
  await waitFor(async () => (
    await evaluate(page, `document.querySelectorAll('.ccx-rub-badge').length`)
  ) === 13, { label: 'бейджи всех валют', timeout: 15000 });
  log(true, 'режим «все валюты» добавил USD и EUR');

  const usdBadge = await evaluate(page, `document.querySelector('.ccx-rub-badge[data-ccx-code="USD"]')?.textContent || null`);
  const eurBadges = await evaluate(page, `document.querySelectorAll('.ccx-rub-badge[data-ccx-code="EUR"]').length`);
  log(Boolean(usdBadge) && eurBadges === 2, 'у цен в долларах и евро появились бейджи', JSON.stringify({ usdBadge, eurBadges }));

  await evaluate(sw, `chrome.storage.sync.set({ ccxSettings: { enabled: false, allCurrencies: true } }).then(() => true)`, true);
  await waitFor(async () => (
    await evaluate(page, `document.querySelectorAll('.ccx-rub-badge').length`)
  ) === 0, { label: 'очистка бейджей', timeout: 15000 });
  log(true, 'выключение убирает все бейджи');

  await evaluate(sw, `chrome.storage.sync.set({ ccxSettings: { enabled: true, allCurrencies: false } }).then(() => true)`, true);
  await waitFor(async () => (
    await evaluate(page, `document.querySelectorAll('.ccx-rub-badge').length`)
  ) === 10, { label: 'возврат бейджей', timeout: 15000 });
  log(true, 'включение возвращает бейджи (только CNY)');

  await evaluate(sw, `chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') }).then((tab) => tab.id)`, true);
  const popupTarget = await waitFor(async () => {
    const targets = await getTargets();
    return targets.find((target) => target.type === 'page' && target.url.includes('popup.html'));
  }, { label: 'попап', timeout: 15000 });

  const popup = connect(popupTarget.webSocketDebuggerUrl);
  await popup.ready;
  await popup.send('Runtime.enable');

  await waitFor(async () => {
    const text = await evaluate(popup, `document.getElementById('rate-value').textContent`);
    return text && text !== '— ₽' && /\d/.test(text);
  }, { label: 'курс в попапе', timeout: 15000 });

  const popupRate = await evaluate(popup, `document.getElementById('rate-value').textContent`);
  const popupMeta = await evaluate(popup, `document.getElementById('rate-meta').textContent`);
  const popupEnabled = await evaluate(popup, `document.getElementById('enabled').checked`);
  log(/^\d/.test(popupRate), 'попап показывает курс', popupRate + ' · ' + popupMeta);
  log(popupEnabled === true, 'попап отражает настройку');

  popup.close();
  sw.close();
} catch (error) {
  console.error('ОШИБКА ТЕСТА:', error);
  failed = true;
} finally {
  try { process.kill(-chrome.pid, 'SIGKILL'); } catch { /* ignore */ }
  try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
  try { server.kill('SIGKILL'); } catch { /* ignore */ }
  if (page) page.close();
  await sleep(800);
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

const passed = results.filter((result) => result.ok).length;
console.log(`\n${passed}/${results.length} проверок пройдено`);
process.exit(failed || passed !== results.length ? 1 : 0);
