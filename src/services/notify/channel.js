// @ts-check
/**
 * 通知渠道統一適配器協議
 *
 * 所有渠道實現均遵循此 shape：
 *
 *   export const xxxChannel = {
 *     name: 'xxx',                        // 渠道名（必須與 ENABLED_NOTIFIERS / 配置 key 保持一致）
 *     validateConfig(config) { ... },     // 返回 { ok: true } 或 { ok: false, error: '...' }
 *     async send(payload, config) { ... },// 實際發送
 *     async test(config) { ... }          // 用配置發送一條測試通知
 *   };
 *
 * 這樣 dispatch / 通知日誌 / 配置頁測試按鈕可以用同一份代碼處理 9 種渠道。
 *
 */

/**
 * @typedef {Object} ChannelPayload 通知內容載荷
 * @property {string} title 標題
 * @property {string} content 正文（Markdown 風格，由各渠道按需轉換）
 * @property {Object} [metadata] 元數據（tags、subscriptionId 等）
 */

/**
 * @typedef {Object} ChannelResult 渠道發送結果
 * @property {boolean} success 是否成功
 * @property {string} channel 渠道名
 * @property {string} [error] 失敗原因（HTTP 錯誤、API 拒絕等）
 * @property {any} [raw] 三方接口原始返回，便於排查
 */

/**
 * @typedef {Object} ValidateResult
 * @property {boolean} ok
 * @property {string} [error]
 */

/**
 * @typedef {Object} Channel
 * @property {string} name
 * @property {(config: any) => ValidateResult} validateConfig
 * @property {(payload: ChannelPayload, config: any) => Promise<ChannelResult>} send
 * @property {(config: any) => Promise<ChannelResult>} test
 */

import { SECRET_FIELDS } from '../../api/handlers/config.js';

/**
 * Telegram MarkdownV2 轉義。
 *
 * 修復 #81：訂閲名包含 `_*[]()~`>#+-=|{}.!\\` 時 Telegram 會拒絕消息。
 * 注意：這個函數只用於發往 Telegram 的內容，不要污染其他渠道。
 *
 * @param {string} text
 * @returns {string}
 */
export function escapeMarkdownV2(text = '') {
  return String(text).replace(/([_*\[\]()~`>#+\-=|{}.!\\])/g, '\\$1');
}

/**
 * 把 commonContent 中的常見 Markdown 標記移除（用於純文本渠道），
 * 同時避免誤傷 URL 錨點（#anchor）、C#、乘號等正文字符。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripMarkdown(text = '') {
  return String(text)
    .replace(/(^|\n)#{1,6}\s+/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|[\s(（])\*([^*\n]+)\*(?=[\s)），。！？、:：]|$)/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1');
}

/**
 * UTF-8 安全 Base64 編碼（避免 btoa 遇到非 Latin1 字符拋錯）。
 *
 * @param {string} str
 * @returns {string}
 */
export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * RFC 2047 UTF-8 Base64 HTTP 頭編碼（用於 ntfy Title 等不支持直接傳非 ASCII 字節串的 HTTP 頭）。
 * 純可打印 ASCII 原樣返回，含中文/Emoji 時自動編碼，避免 Fetch Headers 拋出 ByteString TypeError。
 *
 * @param {string} value
 * @returns {string}
 */
export function encodeRfc2047(value) {
  const clean = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return '';
  if (!/[^\x20-\x7E]/.test(clean)) return clean;
  return `=?UTF-8?B?${utf8ToBase64(clean)}?=`;
}

/**
 * 帶超時的 fetch 封裝，防止單個卡死的通知端點拖垮整個 Cron 調度器。
 *
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {number} [timeoutMs=10000]
 * @returns {Promise<Response>}
 */
export function fetchWithTimeout(url, init = {}, timeoutMs = 10000) {
  const options = { ...init };
  if (!options.signal) {
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        options.signal = AbortSignal.timeout(timeoutMs);
      }
    } catch {
      /* ignore */
    }
  }
  return fetch(url, options);
}

/**
 * 從配置中提取需要脱敏的敏感字符串集合（含原始值與 URL 編碼形式）。
 *
 * @param {any} config
 * @returns {string[]}
 */
export function collectSecrets(config) {
  if (!config || typeof config !== 'object') return [];
  /** @type {Set<string>} */
  const secrets = new Set();

  /** @param {unknown} v */
  const addSecret = (v) => {
    if (typeof v !== 'string') return;
    const trimmed = v.trim();
    if (trimmed.length < 3) return;
    secrets.add(trimmed);
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed && encoded.length >= 3) secrets.add(encoded);
    } catch {
      /* ignore */
    }
  };

  for (const field of SECRET_FIELDS) {
    addSecret(config[field]);
  }

  // 提取 BARK_SERVER 中內嵌的 Basic Auth 密碼或自定義路徑 key
  if (typeof config.BARK_SERVER === 'string' && config.BARK_SERVER.trim()) {
    try {
      const parsed = new URL(config.BARK_SERVER.trim());
      if (parsed.password) {
        addSecret(parsed.password);
        try { addSecret(decodeURIComponent(parsed.password)); } catch { /* ignore */ }
      }
      if (parsed.username) {
        addSecret(`${parsed.username}:${parsed.password}`);
      }
      if (parsed.pathname && parsed.pathname !== '/') {
        const seg = parsed.pathname.split('/').filter(Boolean)[0];
        if (seg && seg.length >= 6) addSecret(seg);
      }
    } catch {
      /* ignore */
    }
  }

  // 提取 WEBHOOK_HEADERS JSON 裏的每個 header 值（如 Authorization: Bearer ...）
  if (typeof config.WEBHOOK_HEADERS === 'string' && config.WEBHOOK_HEADERS.trim()) {
    try {
      const parsed = JSON.parse(config.WEBHOOK_HEADERS);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const val of Object.values(parsed)) {
          addSecret(val);
        }
      }
    } catch {
      /* ignore */
    }
  }

  // 長的先替換，避免子串殘留
  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

/**
 * 替換文本中可能回顯的密鑰與憑證。
 *
 * @param {string} text
 * @param {any} config
 * @returns {string}
 */
export function redactSecrets(text, config) {
  let out = String(text ?? '');
  if (!out) return out;
  for (const secret of collectSecrets(config)) {
    out = out.replaceAll(secret, '[REDACTED]');
  }
  return out;
}

/**
 * 清理並截斷寫入通知日誌的 raw 字段（脱敏 + 防止超大 HTML 錯誤頁撐爆 KV）。
 *
 * @param {any} raw
 * @param {any} config
 * @param {number} [maxChars=2000]
 * @returns {any}
 */
export function sanitizeRawForLog(raw, config, maxChars = 2000) {
  if (raw === undefined || raw === null) return raw;
  const secrets = collectSecrets(config);
  let serialized;
  try {
    serialized = typeof raw === 'string' ? raw : JSON.stringify(raw);
  } catch {
    serialized = String(raw);
  }
  for (const secret of secrets) {
    serialized = serialized.replaceAll(secret, '[REDACTED]');
  }
  if (serialized.length > maxChars) {
    return serialized.slice(0, maxChars) + '...(truncated)';
  }
  if (typeof raw === 'string') return serialized;
  try {
    return JSON.parse(serialized);
  } catch {
    return serialized;
  }
}

/**
 * 構造統一的成功結果。
 *
 * @param {string} name
 * @param {any} [raw]
 * @returns {ChannelResult}
 */
export function ok(name, raw) {
  return { success: true, channel: name, raw };
}

/**
 * 構造統一的失敗結果。
 *
 * @param {string} name
 * @param {string} error
 * @param {any} [raw]
 * @returns {ChannelResult}
 */
export function fail(name, error, raw) {
  return { success: false, channel: name, error, raw };
}

/**
 * 把任意 error 轉字符串（兼容 fetch 拋出的 TypeError、Response 等）。
 *
 * @param {any} err
 * @returns {string}
 */
export function errorMessage(err) {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  if (err.message) return String(err.message);
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
