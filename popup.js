(function () {
  'use strict';

  const C = globalThis.CCX;
  if (!C) return;

  const els = {
    enabled: document.getElementById('enabled'),
    allCurrencies: document.getElementById('all-currencies'),
    rateValue: document.getElementById('rate-value'),
    rateMeta: document.getElementById('rate-meta'),
    refresh: document.getElementById('refresh'),
    status: document.getElementById('status')
  };

  let rateInfo = null;
  let statusTimer = null;

  function normalizeSettings(value) {
    const source = value && typeof value === 'object' ? value : {};
    return {
      enabled: typeof source.enabled === 'boolean' ? source.enabled : C.DEFAULT_SETTINGS.enabled,
      allCurrencies: typeof source.allCurrencies === 'boolean'
        ? source.allCurrencies
        : C.DEFAULT_SETTINGS.allCurrencies
    };
  }

  function setStatus(text, kind) {
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = null;
    els.status.textContent = text || '';
    els.status.className = 'status' + (kind ? ' is-' + kind : '');
    if (text) {
      statusTimer = setTimeout(() => {
        els.status.textContent = '';
        els.status.className = 'status';
      }, 3500);
    }
  }

  function renderRate() {
    if (!rateInfo || !rateInfo.rates || !Number.isFinite(rateInfo.rates.CNY)) {
      els.rateValue.textContent = '— ₽';
      els.rateMeta.textContent = 'Курс пока недоступен';
      els.rateMeta.classList.add('is-error');
      return;
    }

    els.rateMeta.classList.remove('is-error');
    els.rateValue.textContent = C.formatRate(rateInfo.rates.CNY) + ' ₽';

    const parts = [];
    if (rateInfo.source) parts.push(rateInfo.source);
    const date = C.formatDate(rateInfo.date);
    if (date) parts.push(date);
    if (rateInfo.fetchedAt) {
      const time = new Date(rateInfo.fetchedAt).toLocaleTimeString('ru-RU', {
        hour: '2-digit',
        minute: '2-digit'
      });
      parts.push('обновлено ' + time);
    }
    if (rateInfo.stale) parts.push('курс устарел');
    els.rateMeta.textContent = parts.join(' · ');
  }

  async function loadSettings() {
    const data = await chrome.storage.sync.get(C.SETTINGS_KEY).catch(() => ({}));
    const settings = normalizeSettings(data[C.SETTINGS_KEY]);
    els.enabled.checked = settings.enabled;
    els.allCurrencies.checked = settings.allCurrencies;
  }

  async function loadRates(force) {
    els.refresh.disabled = true;
    els.refresh.classList.add('is-loading');

    try {
      const stored = await chrome.storage.local.get(C.RATES_KEY).catch(() => ({}));
      if (stored[C.RATES_KEY] && stored[C.RATES_KEY].rates) {
        rateInfo = stored[C.RATES_KEY];
        renderRate();
      }

      const response = await Promise.race([
        chrome.runtime.sendMessage({ type: 'CCX_GET_RATES', force: Boolean(force) }),
        new Promise((resolve) => setTimeout(() => resolve(null), 15000))
      ]);

      if (response && response.ok && response.data && response.data.rates) {
        rateInfo = response.data;
        renderRate();
        if (force) {
          if (response.data.stale) setStatus('Не удалось обновить, показан старый курс', 'error');
          else setStatus('Курс обновлён', 'ok');
        }
        return;
      }

      throw new Error(response && response.error ? response.error : 'Нет ответа от расширения');
    } catch (error) {
      console.warn('[CCX] Не удалось получить курс:', error);
      if (!rateInfo) {
        els.rateValue.textContent = '— ₽';
        els.rateMeta.textContent = 'Не удалось загрузить курс';
        els.rateMeta.classList.add('is-error');
      }
      if (force) setStatus('Не удалось обновить', 'error');
      else setStatus('Курс недоступен', 'error');
    } finally {
      els.refresh.disabled = false;
      els.refresh.classList.remove('is-loading');
    }
  }

  async function saveSettings() {
    const settings = {
      enabled: els.enabled.checked,
      allCurrencies: els.allCurrencies.checked
    };
    try {
      await chrome.storage.sync.set({ [C.SETTINGS_KEY]: settings });
      setStatus('Сохранено', 'ok');
    } catch (error) {
      console.warn('[CCX] Не удалось сохранить настройки:', error);
      setStatus('Не удалось сохранить', 'error');
    }
  }

  els.enabled.addEventListener('change', saveSettings);
  els.allCurrencies.addEventListener('change', saveSettings);
  els.refresh.addEventListener('click', () => loadRates(true));

  (async () => {
    await loadSettings();
    await loadRates(false);
  })();
})();
