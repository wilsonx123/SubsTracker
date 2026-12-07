// @ts-check
/**
 * 企業微信機器人通知渠道
 *
 * 支持 text / markdown 兩種消息格式，可配置 @所有人 / @手機號。
 */
import { ok, fail, errorMessage, stripMarkdown, fetchWithTimeout, redactSecrets } from './channel.js';

/** @type {import('./channel.js').Channel} */
export const wecomChannel = {
  name: 'wechatbot',

  validateConfig(config) {
    const raw = config && config.WECHATBOT_WEBHOOK ? String(config.WECHATBOT_WEBHOOK).trim() : '';
    if (!raw) return { ok: false, error: '缺少 WECHATBOT_WEBHOOK' };
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, error: 'WECHATBOT_WEBHOOK 必須為 http 或 https 地址' };
      }
    } catch {
      return { ok: false, error: 'WECHATBOT_WEBHOOK URL 格式無效' };
    }
    return { ok: true };
  },

  async send(payload, config) {
    const v = wecomChannel.validateConfig(config);
    if (!v.ok) return fail('wechatbot', v.error || '配置無效');

    const webhookUrl = String(config.WECHATBOT_WEBHOOK).trim();
    const msgType = config.WECHATBOT_MSG_TYPE || 'text';
    let messageData;

    if (msgType === 'markdown') {
      const markdownContent = `# ${payload.title}\n\n${payload.content}`;
      messageData = { msgtype: 'markdown', markdown: { content: markdownContent } };
    } else {
      const textContent = `${payload.title}\n\n${stripMarkdown(payload.content)}`;
      messageData = { msgtype: 'text', text: { content: textContent } };
    }

    const atAll = config.WECHATBOT_AT_ALL === true || config.WECHATBOT_AT_ALL === 'true';
    if (atAll && msgType === 'text') {
      messageData.text.mentioned_list = ['@all'];
    } else if (config.WECHATBOT_AT_MOBILES) {
      const mobiles = String(config.WECHATBOT_AT_MOBILES)
        .split(/[,，\s]+/)
        .map((m) => m.trim())
        .filter(Boolean);
      if (mobiles.length > 0 && msgType === 'text') {
        messageData.text.mentioned_mobile_list = mobiles;
      }
    }

    try {
      const r = await fetchWithTimeout(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(messageData)
      });
      const text = await r.text();
      if (!r.ok) return fail('wechatbot', `HTTP ${r.status ?? '?'}`, text);

      let result;
      try {
        result = JSON.parse(text);
      } catch {
        return fail('wechatbot', '響應非 JSON', text);
      }
      return result.errcode === 0
        ? ok('wechatbot', result)
        : fail('wechatbot', `企業微信返回 errcode=${result.errcode} ${result.errmsg || ''}`, result);
    } catch (err) {
      return fail('wechatbot', redactSecrets(errorMessage(err), config));
    }
  },

  async test(config) {
    return wecomChannel.send(
      { title: '訂閲管理 - 測試通知', content: '這是一條企業微信測試通知。' },
      config
    );
  }
};

/** @deprecated 舊版兼容函數 */
export async function sendWechatBotNotification(title, content, config) {
  const r = await wecomChannel.send({ title, content }, config);
  if (!r.success) console.error('[企業微信]', r.error);
  return r.success;
}
