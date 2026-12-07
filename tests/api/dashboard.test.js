// @ts-check
/**
 * 儀表盤統計 API 與頁面迴歸測試（覆蓋 Issue #210 及同源問題）
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import app from '../../src/app.js';
import * as schedulerLogsRepo from '../../src/data/scheduler-logs.repo.js';
import * as subRepo from '../../src/data/subscriptions.repo.js';
import dashboardPageHtml from '../../src/views/dashboardPage.html';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

async function loginCookie() {
  await env.SUBSCRIPTIONS_KV.put(
    'config',
    JSON.stringify({
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD: 'password',
      JWT_SECRET: 'dash-test-secret',
      TIMEZONE: 'Asia/Shanghai'
    })
  );
  const res = await app.request(
    '/api/login',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password' })
    },
    env
  );
  return res.headers.get('Set-Cookie')?.split(';')[0] || '';
}

beforeEach(async () => {
  await clearKv();
  vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('GET /api/dashboard/stats (#210)', () => {
  it('未登錄返回 401', async () => {
    const res = await app.request('/api/dashboard/stats', {}, env);
    expect(res.status).toBe(401);
  });

  it('schedulerStatus 與 schedulerStatusHistory 均包含 lastRunAt、sent 與 sendResult 統計', async () => {
    const cookie = await loginCookie();

    await schedulerLogsRepo.writeLog(env, {
      startedAt: '2026-10-10T00:00:00.000Z',
      finishedAt: '2026-10-10T00:00:02.000Z',
      timezone: 'Asia/Shanghai',
      currentHour: '08',
      configuredHours: ['08'],
      inWindow: true,
      checkedCount: 3,
      matchedCount: 1,
      dedupedCount: 0,
      sentCount: 2,
      autoRenewedCount: 0,
      status: 'ok',
      reason: '發送到 3 個渠道，成功 2 / 失敗 1',
      extra: {
        channelResults: {
          telegram: true,
          bark: true,
          webhook: false
        }
      }
    });

    await schedulerLogsRepo.writeLog(env, {
      startedAt: '2026-10-09T23:00:00.000Z',
      finishedAt: '2026-10-09T23:00:01.000Z',
      timezone: 'Asia/Shanghai',
      currentHour: '07',
      configuredHours: ['08'],
      inWindow: false,
      checkedCount: 3,
      matchedCount: 0,
      dedupedCount: 0,
      sentCount: 0,
      autoRenewedCount: 0,
      status: 'skipped',
      reason: '不在允許發送的小時內'
    });

    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    const { schedulerStatus, schedulerStatusHistory } = body.data;
    expect(schedulerStatus).toBeTruthy();
    expect(schedulerStatus.lastRunAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatus.startedAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatus.sent).toBe(true);
    expect(schedulerStatus.sendResult).toEqual({
      attempted: 3,
      successCount: 2,
      failedCount: 1
    });

    expect(schedulerStatusHistory).toHaveLength(2);
    expect(schedulerStatusHistory[0].lastRunAt).toBe('2026-10-10T00:00:00.000Z');
    expect(schedulerStatusHistory[0].sent).toBe(true);
    expect(schedulerStatusHistory[0].sendResult).toEqual({
      attempted: 3,
      successCount: 2,
      failedCount: 1
    });
    expect(schedulerStatusHistory[1].lastRunAt).toBe('2026-10-09T23:00:00.000Z');
    expect(schedulerStatusHistory[1].sent).toBe(false);
    expect(schedulerStatusHistory[1].status).toBe('skipped');
  });

  it('到期當天 00:01 後仍計入 expiringSoon 與 upcomingRenewals', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-10T02:00:00.000Z')); // 北京時間 10:00
    const cookie = await loginCookie();

    await subRepo.save(env, {
      id: 'today-sub',
      name: '今日到期訂閲',
      isActive: true,
      expiryDate: '2026-10-09T16:00:00.000Z', // 北京時間 2026-10-10 00:00
      amount: 10,
      currency: 'CNY'
    });

    const res = await app.request('/api/dashboard/stats', { headers: { Cookie: cookie } }, env);
    const body = await res.json();
    expect(body.data.activeSubscriptions.expiringSoon).toBe(1);
    expect(body.data.upcomingRenewals).toHaveLength(1);
    expect(body.data.upcomingRenewals[0].daysUntilRenewal).toBe(0);
  });
});

describe('dashboardPage.html 模板迴歸檢查', () => {
  it('不再硬編碼 (UTC) 時區標籤，具備 HTML 轉義與 startedAt/sentCount 兜底', () => {
    expect(dashboardPageHtml).not.toContain('當前小時 / 配置時段（UTC）');
    expect(dashboardPageHtml).toContain('function escapeHtml(');
    expect(dashboardPageHtml).toContain('item.lastRunAt || item.startedAt || item.finishedAt');
    expect(dashboardPageHtml).toContain('Number(item.sentCount) > 0');
    expect(dashboardPageHtml).toContain('https://cdnjs.cloudflare.com/ajax/libs/tailwindcss/2.2.19/tailwind.min.css');
  });
});
