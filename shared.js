/**
 * Общие данные и утилиты для фонового скрипта, контент-скрипта и попапа.
 * Подключается как обычный скрипт (importScripts / <script> / content_scripts).
 */
(function (root) {
  'use strict';

  // Порядок важен: при неоднозначности (например, ¥) побеждает валюта, объявленная раньше.
  // ¥ по умолчанию считается юанем — основной сценарий расширения.
  const SYMBOLS = {
    CNY: ['CN¥', 'CNY¥', '人民币', 'RMB', 'юань', 'юаня', 'юаней', '元', '￥', '¥'],
    USD: ['US$', 'USD$', '$'],
    EUR: ['€'],
    GBP: ['£'],
    JPY: ['JP¥', 'JPY¥', '円'],
    KRW: ['₩', '원'],
    HKD: ['HK$'],
    TWD: ['NT$'],
    SGD: ['S$', 'SG$'],
    AUD: ['A$', 'AU$'],
    CAD: ['C$', 'CA$'],
    NZD: ['NZ$'],
    INR: ['₹'],
    KZT: ['₸', 'тг', 'тенге'],
    UAH: ['₴', 'грн'],
    BYN: ['Br', 'бел. руб.'],
    TRY: ['₺'],
    THB: ['฿'],
    VND: ['₫'],
    ILS: ['₪'],
    PHP: ['₱'],
    PLN: ['zł'],
    CZK: ['Kč'],
    RSD: ['дин.'],
    CHF: ['CHF']
  };

  const ISO_CODES = new Set([
    'AED', 'AMD', 'AUD', 'AZN', 'BGN', 'BRL', 'BYN', 'CAD', 'CHF', 'CNY',
    'CZK', 'DKK', 'EGP', 'EUR', 'GBP', 'GEL', 'HKD', 'HUF', 'IDR', 'ILS',
    'INR', 'JPY', 'KRW', 'KGS', 'KZT', 'MDL', 'MNT', 'NOK', 'NZD', 'PLN',
    'QAR', 'RON', 'RSD', 'RUB', 'SAR', 'SEK', 'SGD', 'THB', 'TJS', 'TRY',
    'TWD', 'UAH', 'USD', 'UZS', 'VND', 'ZAR'
  ]);

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  const symbolLookup = new Map();
  for (const [code, symbols] of Object.entries(SYMBOLS)) {
    for (const symbol of symbols) {
      if (!symbolLookup.has(symbol)) symbolLookup.set(symbol, code);
    }
  }

  const symbolsByLength = Array.from(symbolLookup.keys())
    .sort((a, b) => b.length - a.length);

  /**
   * Символы, которые можно искать внутри текста без границ слова
   * (значки валют и иероглифы), — в отличие от «RMB», «CHF», «Br» и т. п.
   */
  const embeddedSymbols = symbolsByLength.filter(
    (symbol) => /[^\sA-Za-zА-Яа-яЁё]/u.test(symbol) || /[元円人民币]/u.test(symbol)
  );

  const letterSymbols = new Map();
  for (const [symbol, code] of symbolLookup) {
    if (symbol.length >= 2 && !embeddedSymbols.includes(symbol)) {
      letterSymbols.set(symbol.toLowerCase(), code);
    }
  }

  function normalizeText(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\u00A0\u202F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Определяет код валюты по тексту юнита: «CNY», «¥», «RMB», «US$» и т. д.
   */
  function detectCurrency(raw) {
    const text = normalizeText(raw);
    if (!text) return null;

    const upper = text.toUpperCase();
    if (ISO_CODES.has(upper)) return upper;
    if (symbolLookup.has(text)) return symbolLookup.get(text);
    if (symbolLookup.has(upper)) return symbolLookup.get(upper);

    const tokens = text.split(/[\s,;:()[\]{}«»"'`]+/).filter(Boolean);
    for (const token of tokens) {
      const tokenUpper = token.toUpperCase();
      if (ISO_CODES.has(tokenUpper)) return tokenUpper;
      const mapped = symbolLookup.get(tokenUpper);
      if (mapped) return mapped;
    }

    for (const symbol of embeddedSymbols) {
      if (text.includes(symbol)) return symbolLookup.get(symbol);
    }

    for (const token of tokens) {
      const clean = token.replace(/[.,]+$/g, '').toLowerCase();
      if (letterSymbols.has(clean)) return letterSymbols.get(clean);
    }

    return null;
  }

  /**
   * Определяет код валюты по значку внутри строки цены: «¥29.45», «$12».
   */
  function symbolToCode(symbol) {
    if (symbol == null) return null;
    return symbolLookup.get(String(symbol))
      || letterSymbols.get(String(symbol).toLowerCase())
      || null;
  }

  /**
   * Разбирает цену в число: «¥29.45», «1 234,56», «1,234.56», «1.234».
   */
  function parseAmount(raw) {
    if (raw == null) return null;
    const text = String(raw).replace(/[\u00A0\u202F]/g, ' ');
    const match = text.match(/-?\d(?:[\d\s.,'’]*\d)?/);
    if (!match) return null;

    let numeric = match[0].replace(/[\s'’]/g, '');
    if (!numeric) return null;

    const hasDot = numeric.includes('.');
    const hasComma = numeric.includes(',');

    if (hasDot && hasComma) {
      const decimalSeparator = numeric.lastIndexOf('.') > numeric.lastIndexOf(',') ? '.' : ',';
      const thousandsSeparator = decimalSeparator === '.' ? ',' : '.';
      numeric = numeric.split(thousandsSeparator).join('');
      const lastIndex = numeric.lastIndexOf(decimalSeparator);
      numeric = numeric.slice(0, lastIndex).split(decimalSeparator).join('') + '.' + numeric.slice(lastIndex + 1);
    } else if (hasDot || hasComma) {
      const separator = hasDot ? '.' : ',';
      const parts = numeric.split(separator);
      if (parts.length > 2) {
        numeric = parts.join('');
      } else {
        const [integerPart, fractionPart] = parts;
        const looksLikeThousands = fractionPart.length === 3
          && integerPart.length <= 3
          && integerPart !== '0';
        numeric = looksLikeThousands ? integerPart + fractionPart : integerPart + '.' + fractionPart;
      }
    }

    const value = Number(numeric);
    return Number.isFinite(value) ? value : null;
  }

  const rubFormatters = new Map();

  function formatRub(value) {
    if (!Number.isFinite(value)) return '';
    const rounded = Math.abs(value) >= 1000 ? 0 : 2;
    if (!rubFormatters.has(rounded)) {
      rubFormatters.set(rounded, new Intl.NumberFormat('ru-RU', {
        style: 'currency',
        currency: 'RUB',
        minimumFractionDigits: 0,
        maximumFractionDigits: rounded
      }));
    }
    return rubFormatters.get(rounded).format(value);
  }

  let rateFormatter = null;

  function formatRate(value) {
    if (!Number.isFinite(value)) return '';
    if (!rateFormatter) {
      rateFormatter = new Intl.NumberFormat('ru-RU', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 4
      });
    }
    return rateFormatter.format(value);
  }

  function formatDate(value) {
    if (!value) return '';
    const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (match) return match[3] + '.' + match[2] + '.' + match[1];
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString('ru-RU');
  }

  /**
   * Подпись-подсказка для бейджа: «1 CNY = 11,5487 ₽ · ЦБ РФ · 02.12.2026».
   */
  function rateTitle(code, rateInfo) {
    if (!rateInfo || !rateInfo.rates) return '';
    const rate = rateInfo.rates[code];
    if (!Number.isFinite(rate)) return '';
    const parts = ['1 ' + code + ' = ' + formatRate(rate) + ' ₽'];
    if (rateInfo.source) parts.push(rateInfo.source);
    const date = formatDate(rateInfo.date);
    if (date) parts.push(date);
    if (rateInfo.stale) parts.push('курс устарел');
    return parts.join(' · ');
  }

  /**
   * Регулярное выражение для «сырых» цен в тексте: «¥29.45», «29.45 CNY», «USD 12», «399元».
   * Именованные группы: symbol / codeBefore / codeAfter / symbolAfter.
   */
  function buildGenericRegex() {
    const symbolPattern = Array.from(new Set(embeddedSymbols))
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join('|');
    const codePattern = Array.from(ISO_CODES)
      .filter((code) => code !== 'RUB')
      .sort((a, b) => b.length - a.length)
      .join('|');
    const amount = String.raw`(?:\d{1,3}(?:[ \u00A0\u202F]\d{3})+(?:[.,]\d{1,2})?|\d{1,3}(?:[.,'\u2019]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)`;

    return new RegExp(
      `(?<symbol>${symbolPattern})\\s?${amount}` +
      `|(?<![A-Za-z])(?<codeBefore>${codePattern})(?![A-Za-z])\\s?${amount}` +
      `|${amount}\\s?(?<codeAfter>${codePattern})(?![A-Za-z])` +
      `|${amount}\\s?(?<symbolAfter>${symbolPattern})`,
      'g'
    );
  }

  root.CCX = {
    ISO_CODES,
    SYMBOLS,
    DEFAULT_SETTINGS: { enabled: true, allCurrencies: false },
    RATES_KEY: 'ccxRates',
    SETTINGS_KEY: 'ccxSettings',
    normalizeText,
    detectCurrency,
    symbolToCode,
    parseAmount,
    formatRub,
    formatRate,
    formatDate,
    rateTitle,
    buildGenericRegex
  };
})(globalThis);
