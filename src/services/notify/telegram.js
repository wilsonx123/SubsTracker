// @ts-check
/**
 * Telegram 通知渠道
 *
 * 接口：MarkdownV2 + 失敗時降級純文本兜底。
 * 關鍵修復（#81）：訂閲名含 `_*` 等特殊字符時不再炸。
 */
import { escapeMarkdownV2, ok, fail, errorMessage, fetchWithTimeout, redactSecrets } from './channel.js';

/**
 * 安全解析 Telegram HTTP 響應（兼容非 JSON 錯誤頁與最小測試樁）。
 * @param {any} r
 * @returns {Promise<any>}
 */
async function readJsonSafe(r) {
  if (typeof r.text === 'function') {
    const text = await r.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return { _rawText: text.slice(0, 300) };
    }
  }
  if (typeof r.json === 'function') {
    return await r.json().catch(() => ({}));
  }
  return {};
}

/** @type {import('./channel.js').Channel} */
/**
 * 可選 Topic ID（Forum 羣組 message_thread_id）。空字符串視為未配置。
 * @param {any} config
 * @returns {number|undefined}
 */
function resolveTopicId(config) {
  const raw = config && config.TG_TOPIC_ID != null ? String(config.TG_TOPIC_ID).trim() : '';
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/**
 * @param {any} config
 * @param {string} text
 * @param {string} [parseMode]
 */
function buildSendBody(config, text, parseMode) {
  /** @type {Record<string, any>} */
  const body = {
    chat_id: String(config.TG_CHAT_ID).trim(),
    text
  };
  if (parseMode) body.parse_mode = parseMode;
  const topicId = resolveTopicId(config);
  if (topicId !== undefined) body.message_thread_id = topicId;
  return body;
}

export const telegramChannel = {
  name: 'telegram',

  validateConfig(config) {
    if (!config.TG_BOT_TOKEN || !String(config.TG_BOT_TOKEN).trim()) {
      return { ok: false, error: '缺少 TG_BOT_TOKEN' };
    }
    if (!config.TG_CHAT_ID || !String(config.TG_CHAT_ID).trim()) {
      return { ok: false, error: '缺少 TG_CHAT_ID' };
    }
    return { ok: true };
  },

  async send(payload, config) {
    const v = telegramChannel.validateConfig(config);
    if (!v.ok) return fail('telegram', v.error || '配置無效');

    const botToken = String(config.TG_BOT_TOKEN).trim();
    const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
    const titleStr = payload.title ? String(payload.title) : '';
    const contentStr = String(payload.content || '');
    const fullText = titleStr ? `${titleStr}\n\n${contentStr}` : contentStr;
    // 標題與正文分別做 MarkdownV2 轉義，保留標題加粗語法 *title*
    const escaped = titleStr
      ? `*${escapeMarkdownV2(titleStr)}*\n\n${escapeMarkdownV2(contentStr)}`
      : escapeMarkdownV2(contentStr);

    try {
      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSendBody(config, escaped, 'MarkdownV2'))
      });
      const result = await readJsonSafe(r);

      if (r.ok && result && result.ok) return ok('telegram', result);

      // 兜底：MarkdownV2 仍解析失敗時降級純文本
      if (result && result.description && /parse entities/i.test(result.description)) {
        const r2 = await fetchWithTimeout(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(buildSendBody(config, fullText))
        });
        const result2 = await readJsonSafe(r2);
        return r2.ok && result2 && result2.ok
          ? ok('telegram', result2)
          : fail(
              'telegram',
              `Telegram 拒絕: ${result2?.description || `HTTP ${r2.status ?? '?'}`}`,
              result2
            );
      }

      return fail(
        'telegram',
        `Telegram 拒絕: ${result?.description || `HTTP ${r.status ?? '?'}`}`,
        result
      );
    } catch (err) {
      return fail('telegram', redactSecrets(errorMessage(err), config));
    }
  },

  async test(config) {
    return telegramChannel.send(
      {
        title: '訂閲管理 - 測試通知',
        content: '這是一條來自訂閲管理系統的測試消息。如果你收到此消息，説明 Telegram 配置正常。'
      },
      config
    );
  }
};

/**
 * 舊的導出函數：調用方傳 `*title*\n\n...` 拼好的 message。
 *
 * @deprecated 新代碼請用 telegramChannel.send
 * @param {string} message
 * @param {any} config
 * @returns {Promise<boolean>}
 */
export async function sendTelegramNotification(message, config) {
  // 舊調用方傳入的 message 已經是組合好的 `*title*\n\ncontent`
  // 這裏把它整體作為 content，title 留空避免重複加包裝
  const r = await telegramChannel.send({ title: '', content: message }, config);
  if (!r.success) console.error('[Telegram]', r.error);
  return r.success;
}

export { escapeMarkdownV2 };
