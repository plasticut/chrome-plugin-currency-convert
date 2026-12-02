/**
 * Фоновый service worker: загружает и кэширует курсы валют ЦБ РФ.
 */
importScripts('shared.js');

const CBR_URL = 'https://www.cbr-xml-daily.ru/daily_json.js';
const FALLBACK_URL = 'https://open.er-api.com/v6/latest/RUB';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 часов
const RATES_KEY = CCX.RATES_KEY;

let inflight = null;

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { cache: 'no-store', signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeCbrDate(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? match[1] + '-' + match[2] + '-' + match[3] : null;
}

async function fetchCbrRates() {
  const response = await fetchWithTimeout(CBR_URL, 15000);
  if (!response.ok) throw new Error('CBR HTTP ' + response.status);

  const json = await response.json();
  if (!json || !json.Valute) throw new Error('Некорректный ответ ЦБ РФ');

  const rates = { RUB: 1 };
  for (const [code, item] of Object.entries(json.Valute)) {
    const nominal = Number(item && item.Nominal) || 1;
    const value = Number(item && item.Value);
    if (!Number.isFinite(value) || value <= 0) continue;
    rates[code] = value / nominal;
  }

  if (!Number.isFinite(rates.CNY)) throw new Error('В ответе ЦБ РФ нет курса CNY');

  return {
    base: 'RUB',
    rates,
    source: 'ЦБ РФ',
    sourceUrl: 'https://www.cbr.ru/currency_base/daily/',
    date: normalizeCbrDate(json.Date),
    fetchedAt: Date.now()
  };
}

async function fetchFallbackRates() {
  const response = await fetchWithTimeout(FALLBACK_URL, 15000);
  if (!response.ok) throw new Error('API HTTP ' + response.status);

  const json = await response.json();
  if (!json || json.result !== 'success' || !json.rates) {
    throw new Error('Некорректный ответ API курсов');
  }

  const rates = { RUB: 1 };
  for (const [code, value] of Object.entries(json.rates)) {
    const perRub = Number(value);
    if (!Number.isFinite(perRub) || perRub <= 0) continue;
    rates[code] = 1 / perRub;
  }

  if (!Number.isFinite(rates.CNY)) throw new Error('В ответе API нет курса CNY');

  const updatedAt = Number(json.time_last_update_unix);
  return {
    base: 'RUB',
    rates,
    source: 'open.er-api.com',
    sourceUrl: 'https://open.er-api.com/',
    date: Number.isFinite(updatedAt) && updatedAt > 0
      ? new Date(updatedAt * 1000).toISOString().slice(0, 10)
      : null,
    fetchedAt: Date.now()
  };
}

async function getRates(force) {
  const stored = await chrome.storage.local.get(RATES_KEY);
  const cached = stored && stored[RATES_KEY];
  const cacheValid = cached
    && cached.rates
    && Number.isFinite(cached.rates.CNY)
    && Date.now() - Number(cached.fetchedAt || 0) < CACHE_TTL_MS;

  if (!force && cacheValid) return cached;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      let fresh;
      try {
        fresh = await fetchCbrRates();
      } catch (primaryError) {
        console.warn('[CCX] Не удалось получить курс ЦБ РФ, пробуем резервный источник:', primaryError);
        fresh = await fetchFallbackRates();
      }
      await chrome.storage.local.set({ [RATES_KEY]: fresh });
      return fresh;
    } catch (error) {
      if (cached && cached.rates && Number.isFinite(cached.rates.CNY)) {
        return Object.assign({}, cached, { stale: true, error: String(error && error.message || error) });
      }
      throw error;
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'CCX_GET_RATES') return false;

  getRates(Boolean(message.force))
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({
      ok: false,
      error: String(error && error.message || error)
    }));

  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  getRates(true).catch((error) => {
    console.warn('[CCX] Не удалось загрузить курс при установке:', error);
  });
});
