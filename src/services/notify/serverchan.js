// @ts-check
/**
 * Server醬通知渠道（兼容 Server醬 Max / Server醬 3 / Server醬 Turbo）
 */
import { ok, fail, errorMessage } from './channel.js';

const SCX_SENDKEY_RE = /^scx-([1-9][0-9]{0,19})-(.+)$/;
const SCTP_SENDKEY_RE = /^sctp(\d+)t/;

/**
 * 根據 SendKey 解析 Server醬 請求地址。
 *
 * - `scx-` 前綴：Server醬 Max，嚴格校驗 `^scx-([1-9][0-9]{0,19})-(.+)$`（區分大小寫），
 *   路由至 `https://<uid>.max.ft07.com/<sendkey>.send`；非法格式直接返回錯誤，不回退到 Turbo。
 * - `sctp` 前綴：Server醬 3，匹配 `^sctp(\d+)t`，
 *   路由至 `https://<uid>.push.ft07.com/send/<sendkey>.send`；非法格式直接返回錯誤，不回退到 Turbo。
 * - 其他（如 `SCT...`）：Server醬 Turbo，路由至 `https://sctapi.ftqq.com/<sendkey>.send`。
 *
 * @param {unknown} rawSendkey
 * @returns {{ ok: boolean, sendkey?: string, endpoint?: string, error?: string }}
 */
export function resolveServerChanEndpoint(rawSendkey) {
  const sendkey = typeof rawSendkey === 'string' ? rawSendkey.trim() : '';
  if (!sendkey) {
    return { ok: false, error: '缺少 SERVERCHAN_SENDKEY' };
  }

  if (sendkey.startsWith('scx-')) {
    const match = SCX_SENDKEY_RE.exec(sendkey);
    if (!match) {
      return { ok: false, error: '無效的 Server醬 Max SendKey 格式' };
    }
    return {
      ok: true,
      sendkey,
      endpoint: `https://${match[1]}.max.ft07.com/${sendkey}.send`
    };
  }

  if (sendkey.startsWith('sctp')) {
    const match = SCTP_SENDKEY_RE.exec(sendkey);
    if (!match) {
      return { ok: false, error: '無效的 Server醬 3 SendKey 格式' };
    }
    return {
      ok: true,
      sendkey,
      endpoint: `https://${match[1]}.push.ft07.com/send/${sendkey}.send`
    };
  }

  return {
    ok: true,
    sendkey,
    endpoint: `https://sctapi.ftqq.com/${sendkey}.send`
  };
}

/**
 * 脱敏可能包含 SendKey 或完整請求地址的診斷文本。
 *
 * @param {string} text
 * @param {string} sendkey
 * @param {string} endpoint
 * @returns {string}
 */
function redactSensitive(text, sendkey, endpoint) {
  let out = String(text || '');
  if (endpoint) out = out.replaceAll(endpoint, '[REDACTED_URL]');
  if (sendkey) out = out.replaceAll(sendkey, '[REDACTED]');
  return out;
}

/** @type {import('./channel.js').Channel} */
export const serverChanChannel = {
  name: 'serverchan',

  validateConfig(config) {
    const resolved = resolveServerChanEndpoint(config?.SERVERCHAN_SENDKEY);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    return { ok: true };
  },

  async send(payload, config) {
    const resolved = resolveServerChanEndpoint(config?.SERVERCHAN_SENDKEY);
    if (!resolved.ok) return fail('serverchan', resolved.error || '配置無效');

    const body = new URLSearchParams({
      title: payload.title || '訂閲提醒',
      desp: `## ${payload.title || '訂閲提醒'}\n\n${payload.content || ''}`
    });

    try {
      const r = await fetch(resolved.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      });
      const result = await r.json().catch(() => ({}));
      const responseCode = typeof result?.code === 'number' ? result.code : null;
      const safeMessage = redactSensitive(result?.message || '', resolved.sendkey, resolved.endpoint);
      const diagnostic = { httpStatus: r.status, code: responseCode };
      return r.ok && responseCode === 0
        ? ok('serverchan', diagnostic)
        : fail(
            'serverchan',
            `Server醬返回 HTTP ${r.status}，code=${responseCode ?? '未知'}${safeMessage ? ` ${safeMessage}` : ''}`,
            diagnostic
          );
    } catch (err) {
      return fail(
        'serverchan',
        redactSensitive(errorMessage(err), resolved.sendkey, resolved.endpoint)
      );
    }
  },

  async test(config) {
    return serverChanChannel.send(
      { title: '訂閲管理 - 測試通知', content: '這是一條 Server醬 測試通知。' },
      config
    );
  }
};

/** @deprecated 舊版兼容函數 */
export async function sendServerChanNotification(title, content, config) {
  const r = await serverChanChannel.send({ title, content }, config);
  if (!r.success) console.error('[Server醬]', r.error);
  return r.success;
}
