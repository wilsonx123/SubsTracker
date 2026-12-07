// @ts-check
/**
 * NotifyX 通知渠道（https://www.notifyx.cn）
 */
import { ok, fail, errorMessage, fetchWithTimeout, redactSecrets } from './channel.js';

/** @type {import('./channel.js').Channel} */
export const notifyxChannel = {
  name: 'notifyx',

  validateConfig(config) {
    if (!config.NOTIFYX_API_KEY || !String(config.NOTIFYX_API_KEY).trim()) {
      return { ok: false, error: '缺少 NOTIFYX_API_KEY' };
    }
    return { ok: true };
  },

  async send(payload, config) {
    const v = notifyxChannel.validateConfig(config);
    if (!v.ok) return fail('notifyx', v.error || '配置無效');

    const apiKey = String(config.NOTIFYX_API_KEY).trim();
    const url = `https://www.notifyx.cn/api/v1/send/${encodeURIComponent(apiKey)}`;
    const body = JSON.stringify({
      title: payload.title || '訂閲提醒',
      content: `## ${payload.title || '訂閲提醒'}\n\n${payload.content || ''}`,
      description: '訂閲提醒'
    });

    try {
      const r = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      const result = await r.json().catch(() => ({}));
      return r.ok && result && result.status === 'queued'
        ? ok('notifyx', result)
        : fail(
            'notifyx',
            `NotifyX 返回 HTTP ${r.status ?? '?'} ${result?.status || result?.message || 'unknown'}`,
            result
          );
    } catch (err) {
      return fail('notifyx', redactSecrets(errorMessage(err), config));
    }
  },

  async test(config) {
    return notifyxChannel.send(
      { title: '訂閲管理 - 測試通知', content: '這是一條 NotifyX 測試通知。' },
      config
    );
  }
};

/** @deprecated 舊版兼容函數 */
export async function sendNotifyXNotification(title, content, _description, config) {
  // 早期接口簽名帶一個 description 參數；新接口已棄用此字段
  void _description;
  const r = await notifyxChannel.send({ title, content }, config);
  if (!r.success) console.error('[NotifyX]', r.error);
  return r.success;
}
