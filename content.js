/**
 * Контент-скрипт: находит цены на странице и добавляет рядом сумму в рублях.
 *
 * Основной сценарий — разметка вида
 *   <span data-usage-layout-font="value">¥29.45</span>
 *   <span data-usage-layout-font="unit">CNY</span>
 * Плюс запасной вариант — цены прямо в тексте: «¥29.45», «29.45 CNY», «USD 12».
 */
(() => {
  'use strict';

  const C = globalThis.CCX;
  if (!C || typeof chrome === 'undefined' || !chrome.runtime) return;

  const BADGE_CLASS = 'ccx-rub-badge';
  const CONTAINER_ATTR = 'data-ccx-container';
  const UNIT_SELECTOR = '[data-usage-layout-font="unit"]';
  const VALUE_SELECTOR = '[data-usage-layout-font="value"]';
  const MAX_BADGES = 500;

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT',
    'SELECT', 'OPTION', 'CODE', 'PRE', 'KBD', 'SAMP', 'SVG'
  ]);

  let settings = Object.assign({}, C.DEFAULT_SETTINGS);
  let rateInfo = null;
  let running = false;
  let initialized = false;
  let observer = null;
  let genericRegex = null;
  let badgeCount = 0;
  let retryTimer = null;
  let retryCount = 0;
  let scanTimer = null;
  let scanQueue = [];
  let handledTextNodes = new WeakSet();

  function normalizeSettings(value) {
    const source = value && typeof value === 'object' ? value : {};
    return {
      enabled: typeof source.enabled === 'boolean' ? source.enabled : C.DEFAULT_SETTINGS.enabled,
      allCurrencies: typeof source.allCurrencies === 'boolean'
        ? source.allCurrencies
        : C.DEFAULT_SETTINGS.allCurrencies
    };
  }

  function shouldConvert(code) {
    if (!code || !rateInfo || !rateInfo.rates) return false;
    if (code === 'RUB') return false;
    if (!Number.isFinite(rateInfo.rates[code])) return false;
    if (!settings.allCurrencies && code !== 'CNY') return false;
    return true;
  }

  function removeBadge(badge) {
    if (!badge) return;
    badge.remove();
    badgeCount = Math.max(0, badgeCount - 1);
  }

  function createBadge(code, amountRub) {
    const text = C.formatRub(amountRub);
    const title = C.rateTitle(code, rateInfo);
    const badge = document.createElement('span');
    badge.className = BADGE_CLASS;
    badge.textContent = '≈ ' + text;
    if (title) {
      badge.title = title;
      badge.setAttribute('aria-label', 'Примерно ' + text + ' (' + title + ')');
    }
    badge.dataset.ccxCode = code;
    return badge;
  }

  function readElementText(element) {
    if (!element) return '';
    const clone = element.cloneNode(true);
    clone.querySelectorAll('.' + BADGE_CLASS).forEach((badge) => badge.remove());
    return clone.textContent;
  }

  async function requestRates(force) {
    try {
      const response = await Promise.race([
        chrome.runtime.sendMessage({ type: 'CCX_GET_RATES', force: Boolean(force) }),
        new Promise((resolve) => setTimeout(() => resolve(null), 20000))
      ]);
      if (response && response.ok && response.data && response.data.rates) {
        rateInfo = response.data;
        return true;
      }
      if (response && response.error) console.warn('[CCX] Курс недоступен:', response.error);
    } catch (error) {
      console.warn('[CCX] Не удалось запросить курс:', error);
    }
    return false;
  }

  function clearRetry() {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retryCount = 0;
  }

  function scheduleRetry() {
    if (retryTimer || !settings.enabled || rateInfo || retryCount >= 5) return;
    const delay = Math.min(30000 * Math.pow(2, retryCount), 5 * 60 * 1000);
    retryCount += 1;
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      const ok = await requestRates(false);
      if (!ok) {
        scheduleRetry();
        return;
      }
      retryCount = 0;
      refreshView();
    }, delay);
  }

  function stop() {
    running = false;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = null;
    scanQueue = [];
  }

  function clearBadges() {
    document.querySelectorAll('.' + BADGE_CLASS).forEach((badge) => badge.remove());
    document.querySelectorAll('[' + CONTAINER_ATTR + ']').forEach((element) => {
      element.removeAttribute(CONTAINER_ATTR);
    });
    handledTextNodes = new WeakSet();
    badgeCount = 0;
  }

  function start() {
    if (running || !settings.enabled || !rateInfo || !rateInfo.rates) return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', () => start(), { once: true });
      return;
    }
    running = true;
    genericRegex = genericRegex || C.buildGenericRegex();
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
    scanRoot(document.body);
  }

  function refreshView() {
    if (!settings.enabled) {
      stop();
      clearRetry();
      clearBadges();
      return;
    }
    if (!rateInfo || !rateInfo.rates) {
      scheduleRetry();
      return;
    }
    clearRetry();
    stop();
    clearBadges();
    start();
  }

  function onStorageChanged(changes, area) {
    if (!initialized) return;

    if (area === 'sync' && changes[C.SETTINGS_KEY]) {
      const next = normalizeSettings(changes[C.SETTINGS_KEY].newValue);
      const changed = next.enabled !== settings.enabled
        || next.allCurrencies !== settings.allCurrencies;
      settings = next;
      if (changed) {
        refreshView();
        if (settings.enabled && !rateInfo) {
          requestRates(false).then(() => refreshView());
        }
      }
    }

    if (area === 'local' && changes[C.RATES_KEY]) {
      const next = changes[C.RATES_KEY].newValue;
      if (!next || !next.rates) return;
      if (rateInfo && next.fetchedAt === rateInfo.fetchedAt) {
        rateInfo = next;
        return;
      }
      rateInfo = next;
      refreshView();
    }
  }

  function onMutations(records) {
    if (!running) return;

    const roots = new Set();
    for (const record of records) {
      if (record.type === 'childList') {
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) {
            if (node.classList && node.classList.contains(BADGE_CLASS)) continue;
            roots.add(node);
            continue;
          }
          if (node.nodeType !== 3 || handledTextNodes.has(node)) continue;
          const parent = node.parentElement;
          if (!parent || parent.closest('.' + BADGE_CLASS)) continue;
          const container = parent.closest('[' + CONTAINER_ATTR + ']');
          if (container) {
            roots.add(container);
            continue;
          }
          const structured = parent.closest(UNIT_SELECTOR + ', ' + VALUE_SELECTOR);
          roots.add(structured ? (structured.parentElement || structured) : parent);
        }
        continue;
      }

      if (record.type === 'characterData') {
        const parent = record.target.parentElement;
        if (!parent || parent.closest('.' + BADGE_CLASS)) continue;
        const container = parent.closest('[' + CONTAINER_ATTR + ']');
        if (container) {
          roots.add(container);
          continue;
        }
        const structured = parent.closest(UNIT_SELECTOR + ', ' + VALUE_SELECTOR);
        if (structured) roots.add(structured.parentElement || structured);
      }
    }

    scheduleRoots(roots);
  }

  function scheduleRoots(roots) {
    if (!roots.size) return;
    for (const root of roots) scanQueue.push(root);
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      const queue = scanQueue;
      scanQueue = [];
      for (const root of queue) {
        if (!running) return;
        if (!root || !root.isConnected) continue;
        try {
          scanRoot(root);
        } catch (error) {
          console.warn('[CCX] Ошибка обработки элемента:', error);
        }
      }
    }, 100);
  }

  function scanRoot(root) {
    if (!running || !root || root.nodeType !== 1) return;

    if (root.matches(UNIT_SELECTOR)) processStructured(root);
    const units = root.querySelectorAll(UNIT_SELECTOR);
    for (const unit of units) processStructured(unit);

    scanTextNodes(root);
  }

  function findValueElement(container, unitElement) {
    let node = unitElement.previousElementSibling;
    while (node) {
      if (node.matches(VALUE_SELECTOR)) return node;
      if (node.querySelector) {
        const inner = node.querySelector(VALUE_SELECTOR);
        if (inner) return inner;
      }
      node = node.previousElementSibling;
    }

    node = unitElement.nextElementSibling;
    while (node) {
      if (node.matches(VALUE_SELECTOR)) return node;
      if (node.querySelector) {
        const inner = node.querySelector(VALUE_SELECTOR);
        if (inner) return inner;
      }
      node = node.nextElementSibling;
    }

    const fallback = container.querySelector(VALUE_SELECTOR);
    return fallback && fallback !== unitElement ? fallback : null;
  }

  function removeOwnBadges(unitElement) {
    const badges = [];
    let node = unitElement.nextElementSibling;
    while (node && node.classList && node.classList.contains(BADGE_CLASS)) {
      badges.push(node);
      node = node.nextElementSibling;
    }
    for (const badge of badges) removeBadge(badge);
  }

  function clearStructuredState(unitElement, container) {
    removeOwnBadges(unitElement);
    if (container && !container.querySelector('.' + BADGE_CLASS)) {
      container.removeAttribute(CONTAINER_ATTR);
    }
  }

  function processStructured(unitElement) {
    if (!running || !unitElement || !unitElement.isConnected) return;

    const container = unitElement.parentElement;
    if (!container) return;

    const code = C.detectCurrency(unitElement.textContent);
    const valueElement = findValueElement(container, unitElement);

    if (!code || !shouldConvert(code) || !valueElement) {
      clearStructuredState(unitElement, container);
      return;
    }

    const amount = C.parseAmount(readElementText(valueElement));
    if (!Number.isFinite(amount) || amount <= 0) {
      clearStructuredState(unitElement, container);
      return;
    }

    const rate = rateInfo.rates[code];
    if (!Number.isFinite(rate)) {
      clearStructuredState(unitElement, container);
      return;
    }

    // Убираем бейджи, добавленные запасным (текстовым) способом.
    valueElement.querySelectorAll('.' + BADGE_CLASS).forEach((badge) => removeBadge(badge));
    removeOwnBadges(unitElement);

    if (badgeCount >= MAX_BADGES) return;

    const badge = createBadge(code, amount * rate);
    unitElement.insertAdjacentElement('afterend', badge);
    badgeCount += 1;
    container.setAttribute(CONTAINER_ATTR, '1');
  }

  function scanTextNodes(root) {
    if (!running || badgeCount >= MAX_BADGES) return;

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (handledTextNodes.has(node)) return NodeFilter.FILTER_REJECT;
        if (parent.closest('.' + BADGE_CLASS)) return NodeFilter.FILTER_REJECT;
        if (parent.closest('[' + CONTAINER_ATTR + ']')) return NodeFilter.FILTER_REJECT;
        if (SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
        if (parent.isContentEditable) return NodeFilter.FILTER_REJECT;
        if (parent.namespaceURI && parent.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
          return NodeFilter.FILTER_REJECT;
        }
        const value = node.nodeValue;
        if (!value || value.length < 2) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      if (!running || badgeCount >= MAX_BADGES) return;
      try {
        convertTextNode(node);
      } catch (error) {
        console.warn('[CCX] Ошибка разбора текста:', error);
      }
    }
  }

  function convertTextNode(node) {
    const text = node.nodeValue;
    if (!text || text.length > 8000) return;

    genericRegex.lastIndex = 0;
    const matches = [];
    let match;
    while ((match = genericRegex.exec(text)) !== null) {
      if (!match[0]) {
        genericRegex.lastIndex += 1;
        continue;
      }

      const groups = match.groups || {};
      let code = null;
      if (groups.symbol) code = C.symbolToCode(groups.symbol);
      else if (groups.symbolAfter) code = C.symbolToCode(groups.symbolAfter);
      else if (groups.codeBefore) code = groups.codeBefore.toUpperCase();
      else if (groups.codeAfter) code = groups.codeAfter.toUpperCase();

      if (!code || !shouldConvert(code)) continue;

      const amount = C.parseAmount(match[0]);
      if (!Number.isFinite(amount) || amount <= 0) continue;

      const rate = rateInfo.rates[code];
      if (!Number.isFinite(rate)) continue;

      matches.push({
        index: match.index,
        length: match[0].length,
        code,
        amountRub: amount * rate
      });
      if (matches.length >= 25) break;
    }

    if (!matches.length) return;

    handledTextNodes.add(node);
    let current = node;
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      const item = matches[i];
      const splitIndex = item.index + item.length;
      if (splitIndex > current.length) continue;

      const tail = current.splitText(splitIndex);
      handledTextNodes.add(tail);
      if (!current.parentNode) break;

      const badge = createBadge(item.code, item.amountRub);
      current.parentNode.insertBefore(badge, tail);
      badgeCount += 1;
      if (badgeCount >= MAX_BADGES) break;
    }
  }

  async function init() {
    const [syncData, localData] = await Promise.all([
      chrome.storage.sync.get(C.SETTINGS_KEY).catch(() => ({})),
      chrome.storage.local.get(C.RATES_KEY).catch(() => ({}))
    ]);

    settings = normalizeSettings(syncData[C.SETTINGS_KEY]);
    const cached = localData[C.RATES_KEY];
    if (cached && cached.rates) rateInfo = cached;

    if (settings.enabled && !rateInfo) {
      await requestRates(false);
    }

    initialized = true;
    refreshView();
  }

  chrome.storage.onChanged.addListener(onStorageChanged);
  init().catch((error) => {
    console.warn('[CCX] Ошибка инициализации:', error);
    initialized = true;
    refreshView();
  });
})();
