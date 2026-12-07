// @ts-check
/**
 * 通知渠道適配器單元測試
 *
 * 關鍵：用 vi.spyOn(global, 'fetch') mock fetch，確保不真實聯網。
 * 重點覆蓋：
 * - Telegram MarkdownV2 轉義（修復 #81）
 * - 各渠道成功 / 失敗路徑
 * - dispatch 部分失敗不拋異常 + 寫日誌
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';

import { escapeMarkdownV2 } from '../../../src/services/notify/channel.js';
import { telegramChannel } from '../../../src/services/notify/telegram.js';
import { notifyxChannel } from '../../../src/services/notify/notifyx.js';
import { barkChannel } from '../../../src/services/notify/bark.js';
import { wecomChannel } from '../../../src/services/notify/wechat.js';
import { gotifyChannel } from '../../../src/services/notify/gotify.js';
import { serverChanChannel, resolveServerChanEndpoint } from '../../../src/services/notify/serverchan.js';
import { pushplusChannel } from '../../../src/services/notify/pushplus.js';
import { wpushChannel } from '../../../src/services/notify/wpush.js';
import { emailChannel } from '../../../src/services/notify/email.js';
import { webhookChannel } from '../../../src/services/notify/webhook.js';
import { dispatch, ALL_CHANNELS, testChannel } from '../../../src/services/notify/dispatch.js';
import { query } from '../../../src/data/notification-logs.repo.js';

/** 構造一個 Response */
function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status || 200,
    headers: { 'Content-Type': 'application/json' }
  });
}

beforeEach(async () => {
  // 清空 KV
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('escapeMarkdownV2 (#81 修復)', () => {
  it('轉義 _* 等 13 個字符', () => {
    expect(escapeMarkdownV2('a_b')).toBe('a\\_b');
    expect(escapeMarkdownV2('Adobe_Premiere_Pro')).toBe('Adobe\\_Premiere\\_Pro');
    expect(escapeMarkdownV2('a*b')).toBe('a\\*b');
    expect(escapeMarkdownV2('a.b!c')).toBe('a\\.b\\!c');
    expect(escapeMarkdownV2('a[b](c)')).toBe('a\\[b\\]\\(c\\)');
  });

  it('普通字符不動', () => {
    expect(escapeMarkdownV2('hello world 你好 123')).toBe('hello world 你好 123');
  });
});

describe('telegramChannel', () => {
  it('validateConfig：缺 token / chat_id 返回錯誤', () => {
    expect(telegramChannel.validateConfig({}).ok).toBe(false);
    expect(telegramChannel.validateConfig({ TG_BOT_TOKEN: 'x' }).ok).toBe(false);
    expect(telegramChannel.validateConfig({ TG_BOT_TOKEN: 'x', TG_CHAT_ID: 'y' }).ok).toBe(true);
  });

  it('send 含下劃線名稱會做 MarkdownV2 轉義', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ ok: true, result: {} });
    });

    const r = await telegramChannel.send(
      { title: 'Adobe_Premiere_Pro', content: '到期了!(明天)' },
      { TG_BOT_TOKEN: 'BOT', TG_CHAT_ID: 'CHAT' }
    );
    expect(r.success).toBe(true);

    const [, init] = captured.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.parse_mode).toBe('MarkdownV2');
    expect(body.text).toContain('Adobe\\_Premiere\\_Pro');
    expect(body.text).toContain('\\(明天\\)');
    expect(body.text).toContain('\\!');
  });

  it('MarkdownV2 失敗時降級純文本兜底', async () => {
    let call = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      call++;
      if (call === 1) {
        return jsonResponse({ ok: false, description: "can't parse entities: invalid" });
      }
      return jsonResponse({ ok: true, result: { message_id: 42 } });
    });

    const r = await telegramChannel.send(
      { title: 'X', content: 'Y' },
      { TG_BOT_TOKEN: 'BOT', TG_CHAT_ID: 'CHAT' }
    );
    expect(r.success).toBe(true);
    expect(call).toBe(2);
  });

  it('Telegram API 拒絕 → 返回失敗', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ ok: false, description: 'chat not found' })
    );
    const r = await telegramChannel.send(
      { title: 'X', content: 'Y' },
      { TG_BOT_TOKEN: 'BOT', TG_CHAT_ID: 'CHAT' }
    );
    expect(r.success).toBe(false);
    expect(r.error).toContain('chat not found');
  });

  it('網絡異常 → 返回失敗', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('network down'));
    const r = await telegramChannel.send(
      { title: 'X', content: 'Y' },
      { TG_BOT_TOKEN: 'BOT', TG_CHAT_ID: 'CHAT' }
    );
    expect(r.success).toBe(false);
    expect(r.error).toContain('network down');
  });
});

describe('其它渠道 happy path', () => {
  /** @type {Array<[string, any, any, any]>} */
  const cases = [
    ['notifyx', notifyxChannel, { NOTIFYX_API_KEY: 'k' }, { status: 'queued' }],
    ['gotify', gotifyChannel, { GOTIFY_SERVER_URL: 'http://g.example', GOTIFY_APP_TOKEN: 't' }, { id: 1 }],
    ['serverchan', serverChanChannel, { SERVERCHAN_SENDKEY: 'k' }, { code: 0 }],
    ['pushplus', pushplusChannel, { PUSHPLUS_TOKEN: 'k' }, { code: 200 }],
    ['bark', barkChannel, { BARK_DEVICE_KEY: 'k', BARK_SERVER: 'https://api.day.app' }, { code: 200 }],
    ['email', emailChannel, { RESEND_API_KEY: 'k', EMAIL_FROM: 'a@b.com', EMAIL_TO: 'c@d.com' }, { id: 'x' }],
    ['webhook', webhookChannel, { WEBHOOK_URL: 'https://x.example' }, { ok: true }],
    [
      'wechatbot',
      wecomChannel,
      { WECHATBOT_WEBHOOK: 'https://qyapi.example/x' },
      { errcode: 0 }
    ]
  ];

  cases.forEach(([name, ch, config, body]) => {
    it(`${name} 成功`, async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(body));
      const r = await ch.send({ title: '測試', content: '內容' }, config);
      expect(r.success).toBe(true);
      expect(r.channel).toBe(name);
    });

    it(`${name} 配置缺失 → 直接失敗`, async () => {
      const r = await ch.send({ title: '測試', content: '內容' }, {});
      expect(r.success).toBe(false);
    });
  });
});

describe('barkChannel 自定義服務器 URL', () => {
  it('BARK_SERVER 含路徑 → 直接 POST 全 URL', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      captured(url);
      return jsonResponse({ code: 200 });
    });
    const r = await barkChannel.send(
      { title: 'T', content: 'C' },
      { BARK_SERVER: 'https://my-bark.example/MYKEY' }
    );
    expect(r.success).toBe(true);
    expect(captured.mock.calls[0][0]).toBe('https://my-bark.example/MYKEY');
  });

  it('BARK_SERVER 無路徑 → 拼 /push + device_key', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ code: 200 });
    });
    await barkChannel.send(
      { title: 'T', content: 'C' },
      { BARK_SERVER: 'https://api.day.app', BARK_DEVICE_KEY: 'KKK' }
    );
    expect(captured.mock.calls[0][0]).toBe('https://api.day.app/push');
    const body = JSON.parse(captured.mock.calls[0][1].body);
    expect(body.device_key).toBe('KKK');
  });

  it('BARK_SERVER 含 user:pass → 發送 Basic Auth header', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ code: 200 });
    });
    const r = await barkChannel.send(
      { title: 'T', content: 'C' },
      { BARK_SERVER: 'https://admin:p%40ss@my-bark.example/MYKEY' }
    );
    expect(r.success).toBe(true);
    expect(captured.mock.calls[0][0]).toBe('https://my-bark.example/MYKEY');
    const headers = captured.mock.calls[0][1].headers;
    expect(headers['Authorization']).toBe(`Basic ${btoa('admin:p@ss')}`);
  });
});

describe('webhookChannel 模板', () => {
  it('應用 {{title}} {{content}} 模板', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(init);
      return new Response('ok', { status: 200 });
    });

    await webhookChannel.send(
      { title: '到期', content: 'Netflix 即將到期', metadata: { tags: ['會員', '月度'] } },
      {
        WEBHOOK_URL: 'https://x.example',
        WEBHOOK_TEMPLATE: JSON.stringify({ msg: '{{title}}: {{content}}', tags: '{{tagsLine}}' })
      }
    );

    const body = JSON.parse(captured.mock.calls[0][0].body);
    expect(body.msg).toBe('到期: Netflix 即將到期');
    expect(body.tags).toBe('標籤：會員、月度');
  });

  it('模板格式錯誤 → 退回默認結構', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(init);
      return new Response('ok', { status: 200 });
    });

    await webhookChannel.send(
      { title: 'T', content: 'C' },
      { WEBHOOK_URL: 'https://x.example', WEBHOOK_TEMPLATE: '{ this is not valid json' }
    );

    const body = JSON.parse(captured.mock.calls[0][0].body);
    expect(body.title).toBe('T');
    expect(body.content).toBe('C');
  });
});

describe('dispatch（多渠道併發 + 日誌）', () => {
  it('未啓用任何渠道 → 直接返回 0', async () => {
    const r = await dispatch(
      { title: 'T', content: 'C' },
      { ENABLED_NOTIFIERS: [] }
    );
    expect(r.attempted).toBe(0);
  });

  it('部分渠道失敗 → 整體不拋，結果數組完整', async () => {
    let call = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      call++;
      if (call === 1) return jsonResponse({ ok: true, result: {} });          // telegram OK
      if (call === 2) return jsonResponse({ status: 'queued' });               // notifyx OK
      throw new Error('webhook 網絡故障');                                      // webhook 拋
    });

    const config = {
      ENABLED_NOTIFIERS: ['telegram', 'notifyx', 'webhook'],
      TG_BOT_TOKEN: 'B',
      TG_CHAT_ID: 'C',
      NOTIFYX_API_KEY: 'K',
      WEBHOOK_URL: 'https://x.example'
    };

    const r = await dispatch({ title: 'T', content: 'C' }, config);
    expect(r.attempted).toBe(3);
    expect(r.successCount).toBe(2);
    expect(r.failedCount).toBe(1);
    expect(r.channelResults.telegram).toBe(true);
    expect(r.channelResults.notifyx).toBe(true);
    expect(r.channelResults.webhook).toBe(false);
  });

  it('帶 env + subId 時把每條結果寫入 notify_log', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true, result: {} }));
    const config = {
      ENABLED_NOTIFIERS: ['telegram'],
      TG_BOT_TOKEN: 'B',
      TG_CHAT_ID: 'C'
    };
    await dispatch(
      { title: 'T', content: 'C' },
      config,
      { env, subId: 'sub-x', ruleId: 'rule-y' }
    );

    const logs = await query(env, { subId: 'sub-x' });
    expect(logs).toHaveLength(1);
    expect(logs[0].channel).toBe('telegram');
    expect(logs[0].status).toBe('success');
    expect(logs[0].ruleId).toBe('rule-y');
  });
});

describe('testChannel', () => {
  it('未知渠道返回失敗', async () => {
    const r = await testChannel('unknown', {});
    expect(r.success).toBe(false);
    expect(r.error).toContain('未知渠道');
  });

  it('已知渠道走 channel.test()', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true, result: {} }));
    const r = await testChannel('telegram', { TG_BOT_TOKEN: 'B', TG_CHAT_ID: 'C' });
    expect(r.success).toBe(true);
    expect(r.channel).toBe('telegram');
  });
});

describe('註冊表完整性', () => {
  it('ALL_CHANNELS 包含 11 個渠道', () => {
    expect(Object.keys(ALL_CHANNELS).sort()).toEqual(
      ['bark', 'email', 'gotify', 'notifyx', 'ntfy', 'pushplus', 'serverchan', 'telegram', 'webhook', 'wechatbot', 'wpush'].sort()
    );
  });

  it('每個渠道都有 4 個必備字段', () => {
    for (const [name, ch] of Object.entries(ALL_CHANNELS)) {
      expect(ch.name).toBe(name);
      expect(typeof ch.validateConfig).toBe('function');
      expect(typeof ch.send).toBe('function');
      expect(typeof ch.test).toBe('function');
    }
  });
});


import { ntfyChannel } from '../../../src/services/notify/ntfy.js';

describe('ntfyChannel', () => {
  it('validateConfig：缺 topic 失敗', () => {
    expect(ntfyChannel.validateConfig({}).ok).toBe(false);
  });

  it('send 成功路徑', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      expect(String(url)).toContain('https://ntfy.sh/my-topic');
      expect(init.method).toBe('POST');
      expect(init.headers.Title).toBeTruthy();
      return { ok: true, json: async () => ({ id: '1' }), text: async () => '' };
    };
    try {
      const r = await ntfyChannel.send(
        { title: 't', content: 'c' },
        { NTFY_SERVER: 'https://ntfy.sh', NTFY_TOPIC: 'my-topic' }
      );
      expect(r.success).toBe(true);
      expect(r.channel).toBe('ntfy');
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('wpushChannel', () => {
  it('validateConfig：缺 apikey 失敗', () => {
    expect(wpushChannel.validateConfig({}).ok).toBe(false);
    expect(wpushChannel.validateConfig({ WPUSH_APIKEY: '  ' }).ok).toBe(false);
    expect(wpushChannel.validateConfig({ WPUSH_APIKEY: 'WPUSHkey' }).ok).toBe(true);
  });

  it('send 成功路徑：code===0，可選 channel/topic_code', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ code: 0, message: 'ok' });
    });

    const r = await wpushChannel.send(
      { title: '標題', content: '正文' },
      { WPUSH_APIKEY: 'WPUSHsecret', WPUSH_CHANNEL: 'feishu', WPUSH_TOPIC_CODE: 'topic-1' }
    );
    expect(r.success).toBe(true);
    expect(r.channel).toBe('wpush');
    expect(captured.mock.calls[0][0]).toBe('https://api.wpush.cn/api/v1/send');
    const body = JSON.parse(captured.mock.calls[0][1].body);
    expect(body).toEqual({
      apikey: 'WPUSHsecret',
      title: '標題',
      content: '正文',
      channel: 'feishu',
      topic_code: 'topic-1'
    });
  });

  it('send：code!==0 → 失敗，且錯誤信息不含 apikey', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ code: 40001, message: 'invalid WPUSHshould-not-leak', apikey: 'WPUSHshould-not-leak' })
    );
    const r = await wpushChannel.send(
      { title: 'T', content: 'C' },
      { WPUSH_APIKEY: 'WPUSHshould-not-leak' }
    );
    expect(r.success).toBe(false);
    expect(r.error).toContain('40001');
    expect(r.error).not.toContain('WPUSHshould-not-leak');
    expect(JSON.stringify(r.raw)).not.toContain('WPUSHshould-not-leak');
  });

  it('第三方回顯 apikey 時通知日誌不保存密鑰', async () => {
    const apiKey = 'WPUSHlog-secret';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ code: 40001, message: `invalid ${apiKey}`, apikey: apiKey })
    );
    await dispatch(
      { title: '測試', content: '正文' },
      { ENABLED_NOTIFIERS: ['wpush'], WPUSH_APIKEY: apiKey },
      { env, subId: 'wpush-sub' }
    );
    const logs = await query(env, { subId: 'wpush-sub' });
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(apiKey);
  });

  it('網絡異常信息回顯 apikey 時脱敏', async () => {
    const apiKey = 'WPUSHnetwork-secret';
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(`network failed for ${apiKey}`));
    const result = await wpushChannel.send(
      { title: '測試', content: '正文' },
      { WPUSH_APIKEY: apiKey }
    );
    expect(result.success).toBe(false);
    expect(result.error).not.toContain(apiKey);
  });

  it('配置缺失 → 直接失敗', async () => {
    const r = await wpushChannel.send({ title: 'T', content: 'C' }, {});
    expect(r.success).toBe(false);
  });
});

describe('serverChanChannel（Turbo / Server醬 3 / Max 路由與脱敏）', () => {
  it('resolveServerChanEndpoint：正確路由 Max / SC3 / Turbo 並自動去除首尾空白、嚴格保留大小寫', () => {
    const maxKey = 'scx-12345-AbCdEfGhIjKlMnOpQrStUvWx';
    const maxRes = resolveServerChanEndpoint(`  ${maxKey}  `);
    expect(maxRes).toEqual({
      ok: true,
      sendkey: maxKey,
      endpoint: 'https://12345.max.ft07.com/scx-12345-AbCdEfGhIjKlMnOpQrStUvWx.send'
    });

    const sc3Key = 'sctp12345tAbCdEf';
    expect(resolveServerChanEndpoint(sc3Key)).toEqual({
      ok: true,
      sendkey: sc3Key,
      endpoint: 'https://12345.push.ft07.com/send/sctp12345tAbCdEf.send'
    });

    const turboKey = 'SCT12345TAbCdEf';
    expect(resolveServerChanEndpoint(turboKey)).toEqual({
      ok: true,
      sendkey: turboKey,
      endpoint: 'https://sctapi.ftqq.com/SCT12345TAbCdEf.send'
    });
  });

  it('send：Server醬 Max 路由至 <uid>.max.ft07.com 併發送表單 POST', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ code: 0, message: '', data: { pushid: '1' } });
    });

    const sendkey = 'scx-12345-AbCdEfGhIjKlMnOpQrStUvWx';
    const r = await serverChanChannel.send(
      { title: '訂閲提醒', content: 'Netflix 將於明天到期' },
      { SERVERCHAN_SENDKEY: ` ${sendkey} ` }
    );

    expect(r.success).toBe(true);
    expect(r.channel).toBe('serverchan');
    expect(captured).toHaveBeenCalledTimes(1);
    const [url, init] = captured.mock.calls[0];
    expect(url).toBe('https://12345.max.ft07.com/scx-12345-AbCdEfGhIjKlMnOpQrStUvWx.send');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const params = new URLSearchParams(init.body);
    expect(params.get('title')).toBe('訂閲提醒');
    expect(params.get('desp')).toContain('Netflix 將於明天到期');
  });

  it('send：Server醬 3 路由至 <uid>.push.ft07.com/send/<key>.send', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ code: 0, message: '' });
    });

    const r = await serverChanChannel.send(
      { title: 'SC3 標題', content: 'SC3 內容' },
      { SERVERCHAN_SENDKEY: 'sctp12345tAbCdEf' }
    );

    expect(r.success).toBe(true);
    const [url, init] = captured.mock.calls[0];
    expect(url).toBe('https://12345.push.ft07.com/send/sctp12345tAbCdEf.send');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const params = new URLSearchParams(init.body);
    expect(params.get('title')).toBe('SC3 標題');
    expect(params.get('desp')).toContain('SC3 內容');
  });

  it('send：Server醬 Turbo 路由至 sctapi.ftqq.com/<key>.send', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ code: 0, message: '' });
    });

    const r = await serverChanChannel.send(
      { title: 'Turbo 標題', content: 'Turbo 內容' },
      { SERVERCHAN_SENDKEY: 'SCT12345TAbCdEf' }
    );

    expect(r.success).toBe(true);
    const [url, init] = captured.mock.calls[0];
    expect(url).toBe('https://sctapi.ftqq.com/SCT12345TAbCdEf.send');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
  });

  it.each([
    'scx-0-abc',
    'scx-abc-def',
    'scx-1-',
    'scx-1',
    'scx-123456789012345678901-abc'
  ])('非法 scx- SendKey (%s)：顯式報錯、不回退 sctapi 且錯誤信息不泄露密鑰', async (badKey) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const v = serverChanChannel.validateConfig({ SERVERCHAN_SENDKEY: badKey });
    expect(v.ok).toBe(false);
    expect(v.error).toBeTruthy();
    expect(v.error).not.toContain(badKey);

    const r = await serverChanChannel.send(
      { title: 'T', content: 'C' },
      { SERVERCHAN_SENDKEY: badKey }
    );
    expect(r.success).toBe(false);
    expect(r.error).toBeTruthy();
    expect(r.error).not.toContain(badKey);
    expect(r.error).not.toContain('sctapi.ftqq.com');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(['sctpabc', 'sctp-123', 'sctp123'])('非法 sctp SendKey (%s)：顯式報錯、不回退 sctapi 且不泄露密鑰', async (badKey) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const v = serverChanChannel.validateConfig({ SERVERCHAN_SENDKEY: badKey });
    expect(v.ok).toBe(false);
    expect(v.error).not.toContain(badKey);

    const r = await serverChanChannel.send(
      { title: 'T', content: 'C' },
      { SERVERCHAN_SENDKEY: badKey }
    );
    expect(r.success).toBe(false);
    expect(r.error).not.toContain(badKey);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('空白 SendKey → 失敗且不發起請求', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(serverChanChannel.validateConfig({ SERVERCHAN_SENDKEY: '   ' }).ok).toBe(false);
    const r = await serverChanChannel.send({ title: 'T', content: 'C' }, { SERVERCHAN_SENDKEY: '   ' });
    expect(r.success).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('上游響應或網絡異常回顯 SendKey/URL 時脱敏且日誌不泄露密鑰', async () => {
    const sendkey = 'scx-12345-AbCdEfGhIjKlMnOpQrStUvWx';
    const endpoint = `https://12345.max.ft07.com/${sendkey}.send`;

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({ code: 40001, message: `bad key ${sendkey} at ${endpoint}`, sendkey }, { status: 400 })
    );
    await dispatch(
      { title: '測試', content: '正文' },
      { ENABLED_NOTIFIERS: ['serverchan'], SERVERCHAN_SENDKEY: sendkey },
      { env, subId: 'scx-sub' }
    );
    const logs = await query(env, { subId: 'scx-sub' });
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('failed');
    expect(JSON.stringify(logs)).not.toContain(sendkey);
    expect(JSON.stringify(logs)).not.toContain(endpoint);

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error(`fetch failed for ${endpoint}`));
    const netRes = await serverChanChannel.send(
      { title: '測試', content: '正文' },
      { SERVERCHAN_SENDKEY: sendkey }
    );
    expect(netRes.success).toBe(false);
    expect(netRes.error).not.toContain(sendkey);
    expect(netRes.error).not.toContain(endpoint);
  });
});

describe('渠道邊界加固與脱敏迴歸測試', () => {
  it('ntfyChannel 中文標題採用 RFC 2047 編碼，構造 Headers 不拋 ByteString TypeError', async () => {
    let capturedHeaders = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedHeaders = new Headers(init.headers);
      return jsonResponse({ id: '1' });
    });
    const r = await ntfyChannel.send(
      { title: '訂閲到期/續費提醒', content: '中文正文' },
      { NTFY_SERVER: 'https://ntfy.sh', NTFY_TOPIC: 'my-topic' }
    );
    expect(r.success).toBe(true);
    expect(capturedHeaders.get('Title')).toMatch(/^=\?UTF-8\?B\?.+\?=$/);
  });

  it('ntfyChannel 僅斜槓的 topic 被拒絕', async () => {
    const r = await ntfyChannel.send({ title: 't', content: 'c' }, { NTFY_TOPIC: '///' });
    expect(r.success).toBe(false);
  });

  it('webhookChannel GET/HEAD 不攜帶 body 且大小寫覆蓋 Content-Type', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      captured(init);
      return new Response('ok', { status: 200 });
    });

    const rGet = await webhookChannel.send(
      { title: 'T', content: 'C' },
      { WEBHOOK_URL: 'https://x.example/hook', WEBHOOK_METHOD: 'GET' }
    );
    expect(rGet.success).toBe(true);
    expect(captured.mock.calls[0][0].method).toBe('GET');
    expect(captured.mock.calls[0][0].body).toBeUndefined();

    const rPost = await webhookChannel.send(
      { title: 'T', content: 'C' },
      {
        WEBHOOK_URL: 'https://x.example/hook',
        WEBHOOK_METHOD: 'POST',
        WEBHOOK_HEADERS: JSON.stringify({ 'content-type': 'text/plain' })
      }
    );
    expect(rPost.success).toBe(true);
    const headers = captured.mock.calls[1][0].headers;
    expect(headers['content-type']).toBe('text/plain');
    expect(headers['Content-Type']).toBeUndefined();
  });

  it('barkChannel 錯誤信息不泄露 URL/密碼，且支持反向代理子路徑 + device_key', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      captured(url);
      return jsonResponse({ code: 400, message: 'bad' }, { status: 400 });
    });

    const r = await barkChannel.send(
      { title: 'T', content: 'C' },
      { BARK_SERVER: 'https://user:supersecret@my-bark.example/bark', BARK_DEVICE_KEY: 'DEVKEY999' }
    );
    expect(r.success).toBe(false);
    expect(captured.mock.calls[0][0]).toBe('https://my-bark.example/bark/push');
    expect(r.error).not.toContain('supersecret');
    expect(r.error).not.toContain('my-bark.example');
  });

  it('gotifyChannel 使用 X-Gotify-Key 請求頭而非 URL query string', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      captured(url, init);
      return jsonResponse({ id: 1 });
    });
    const r = await gotifyChannel.send(
      { title: 'T', content: 'C' },
      { GOTIFY_SERVER_URL: 'https://gotify.example/message', GOTIFY_APP_TOKEN: 'APPSECRET123' }
    );
    expect(r.success).toBe(true);
    expect(captured.mock.calls[0][0]).toBe('https://gotify.example/message');
    expect(captured.mock.calls[0][0]).not.toContain('APPSECRET123');
    expect(captured.mock.calls[0][1].headers['X-Gotify-Key']).toBe('APPSECRET123');
  });

  it('dispatch 去重重複渠道名並對日誌中的錯誤與 raw 進行密鑰脱敏', async () => {
    const token = 'SUPER_SECRET_BOT_TOKEN_XYZ';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ ok: false, description: `invalid token ${token}` }, { status: 401 })
    );
    const res = await dispatch(
      { title: 'T', content: 'C' },
      {
        ENABLED_NOTIFIERS: ['telegram', 'telegram'],
        TG_BOT_TOKEN: token,
        TG_CHAT_ID: '123'
      },
      { env, subId: 'redact-sub' }
    );
    expect(res.attempted).toBe(1);
    const logs = await query(env, { subId: 'redact-sub' });
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain(token);
  });
});
