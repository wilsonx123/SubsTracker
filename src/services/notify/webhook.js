// @ts-check
/**
 * Webhook 通知渠道
 *
 * 支持自定義請求方法、Header、消息模板（{{title}} / {{content}} / {{tags}} 等）。
 */
import { ok, fail, errorMessage, fetchWithTimeout, redactSecrets } from './channel.js';
import { formatLocalDate } from '../../core/time.js';

/**
 * 把 value 轉成可嵌入 JSON 字符串的安全片段。
 *
 * @param {any} value
 */
function escapeForJsonString(value) {
  if (value === null || value === undefined) return '';
  return JSON.stringify(String(value)).slice(1, -1);
}

/**
 * @param {any} template
 * @param {Record<string,any>} data
 */
function applyTemplate(template, data) {
  const templateString = JSON.stringify(template);
  const replaced = templateString.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    if (Object.prototype.hasOwnProperty.call(data, key)) {
      return escapeForJsonString(data[key]);
    }
    return '';
  });
  return JSON.parse(replaced);
}

/**
 * 構造可供模板替換的變量集合。
 *
 * @param {import('./channel.js').ChannelPayload} payload
 * @param {any} config
 */
function buildTemplateData(payload, config) {
  const tagsArray = Array.isArray(payload.metadata?.tags)
    ? payload.metadata.tags
        .filter((t) => typeof t === 'string' && t.trim().length > 0)
        .map((t) => t.trim())
    : [];
  const tagsBlock = tagsArray.length ? tagsArray.map((t) => `- ${t}`).join('\n') : '';
  const tagsLine = tagsArray.length ? '標籤：' + tagsArray.join('、') : '';
  const timestamp = formatLocalDate(new Date(), config?.TIMEZONE || 'UTC', 'datetime');
  const formattedMessage = [
    payload.title,
    payload.content,
    tagsLine,
    `發送時間：${timestamp}`
  ]
    .filter((s) => s && s.trim().length > 0)
    .join('\n\n');

  return {
    title: payload.title,
    content: payload.content,
    tags: tagsBlock,
    tagsLine,
    rawTags: tagsArray,
    timestamp,
    formattedMessage,
    message: formattedMessage,
    // 擴展字段，便於規則化模板
    daysRemaining: payload.metadata?.daysRemaining ?? '',
    ruleType: payload.metadata?.ruleType ?? '',
    ruleValue: payload.metadata?.ruleValue ?? ''
  };
}

/** @type {import('./channel.js').Channel} */
export const webhookChannel = {
  name: 'webhook',

  validateConfig(config) {
    const url = config && config.WEBHOOK_URL ? String(config.WEBHOOK_URL).trim() : '';
    if (!url) return { ok: false, error: '缺少 WEBHOOK_URL' };
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'WEBHOOK_URL 必須以 http:// 或 https:// 開頭' };
      }
    } catch {
      return { ok: false, error: 'WEBHOOK_URL 不是合法 URL' };
    }
    return { ok: true };
  },

  async send(payload, config) {
    const v = webhookChannel.validateConfig(config);
    if (!v.ok) return fail('webhook', v.error || '配置無效');

    const method = String(config.WEBHOOK_METHOD || 'POST').trim().toUpperCase() || 'POST';
    const isBodylessMethod = method === 'GET' || method === 'HEAD';

    /** @type {Record<string, string>} */
    const headers = isBodylessMethod ? {} : { 'Content-Type': 'application/json' };
    if (config.WEBHOOK_HEADERS) {
      try {
        const customHeaders = JSON.parse(config.WEBHOOK_HEADERS);
        if (customHeaders && typeof customHeaders === 'object' && !Array.isArray(customHeaders)) {
          for (const [k, val] of Object.entries(customHeaders)) {
            // 大小寫不敏感覆蓋 Content-Type，避免重複頭
            if (k.toLowerCase() === 'content-type') {
              delete headers['Content-Type'];
            }
            headers[k] = String(val);
          }
        }
      } catch {
        console.warn('[Webhook] 自定義請求頭格式錯誤，使用默認請求頭');
      }
    }

    const data = buildTemplateData(payload, config);
    let requestBody;
    if (config.WEBHOOK_TEMPLATE) {
      try {
        const template = JSON.parse(config.WEBHOOK_TEMPLATE);
        requestBody = applyTemplate(template, data);
      } catch {
        console.warn('[Webhook] 消息模板格式錯誤，使用默認格式');
        requestBody = { ...data };
      }
    } else {
      requestBody = { ...data };
    }

    const targetUrl = String(config.WEBHOOK_URL).trim();
    /** @type {RequestInit} */
    const init = { method, headers };
    if (!isBodylessMethod) {
      init.body = JSON.stringify(requestBody);
    }

    try {
      const r = await fetchWithTimeout(targetUrl, init);
      const text = await r.text().catch(() => '');
      return r.ok ? ok('webhook', text) : fail('webhook', `HTTP ${r.status}`, text);
    } catch (err) {
      return fail('webhook', redactSecrets(errorMessage(err), config));
    }
  },

  async test(config) {
    return webhookChannel.send(
      { title: '訂閲管理 - 測試通知', content: '這是一條 Webhook 測試通知。' },
      config
    );
  }
};

/** @deprecated 舊版兼容函數 */
export async function sendWebhookNotification(title, content, config, metadata = {}) {
  const r = await webhookChannel.send({ title, content, metadata }, config);
  if (!r.success) console.error('[Webhook]', r.error);
  return r.success;
}
