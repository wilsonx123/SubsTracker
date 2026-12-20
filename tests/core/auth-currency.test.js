// @ts-check
/**
 * auth + currency 邊界
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
// @ts-ignore
import { env } from 'cloudflare:test';
import { generateJWT, verifyJWT } from '../../src/core/auth.js';
import {
  FALLBACK_RATES,
  convertToHKD,
  getDynamicRates,
  getUpcomingRenewals,
  getExpenseByCategory,
  calculateMonthlyExpense
} from '../../src/core/currency.js';

async function clearKv() {
  const list = await env.SUBSCRIPTIONS_KV.list();
  await Promise.all(list.keys.map((k) => env.SUBSCRIPTIONS_KV.delete(k.name)));
}

beforeEach(clearKv);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('convertToHKD', () => {
  // Frankfurter base=HKD 口徑：1 HKD = rate 外幣
  const rates = { HKD: 1, USD: 0.128, EUR: 0.118 };

  it('HKD 原樣', () => {
    expect(convertToHKD(10, 'HKD', rates)).toBe(10);
  });

  it('USD 用 base=HKD 匯率換算 amount/rate', () => {
    expect(convertToHKD(12.8, 'USD', rates)).toBeCloseTo(100, 4);
    expect(convertToHKD(11.8, 'EUR', rates)).toBeCloseTo(100, 4);
  });

  it('FALLBACK_RATES 口徑與 base=HKD 一致（TWD/USD/JPY 不倒置）', () => {
    // 100 TWD ≈ 24 HKD（不是 418 HKD）
    const twd = convertToHKD(100, 'TWD', FALLBACK_RATES);
    expect(twd).toBeGreaterThan(15);
    expect(twd).toBeLessThan(30);
    // 10 USD ≈ 78 HKD（不是 1.3 HKD）
    const usd = convertToHKD(10, 'USD', FALLBACK_RATES);
    expect(usd).toBeGreaterThan(60);
    expect(usd).toBeLessThan(85);
    // 1000 JPY ≈ 51 HKD
    const jpy = convertToHKD(1000, 'JPY', FALLBACK_RATES);
    expect(jpy).toBeGreaterThan(35);
    expect(jpy).toBeLessThan(65);
  });

  it('未知幣種不拋錯，返回原金額', () => {
    expect(convertToHKD(5, 'XYZ', rates)).toBe(5);
  });

  it('非正金額返回 0', () => {
    expect(convertToHKD(0, 'USD', rates)).toBe(0);
    expect(convertToHKD(-1, 'USD', rates)).toBe(0);
  });
});

describe('getDynamicRates', () => {
  it('API 失敗時返回 FALLBACK', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
    const rates = await getDynamicRates(env);
    expect(rates.HKD).toBe(1);
    expect(rates.USD).toBeLessThan(1);
    expect(rates.TWD).toBeGreaterThan(1);
  });

  it('API 成功時合併並緩存', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ rates: { USD: 0.141, EUR: 0.129 } })
    }));
    const rates = await getDynamicRates(env);
    expect(rates.USD).toBe(0.141);
    expect(rates.TWD).toBe(FALLBACK_RATES.TWD);
    // 第二次應走緩存，不再 fetch
    let called = 0;
    vi.stubGlobal('fetch', async () => {
      called++;
      return { ok: true, json: async () => ({ rates: { USD: 1 } }) };
    });
    const rates2 = await getDynamicRates(env);
    expect(called).toBe(0);
    expect(rates2.USD).toBe(0.141);
  });

  it('快取過期且接口失敗時優先沿用最近一次快取匯率（stale-if-error）', async () => {
    await env.SUBSCRIPTIONS_KV.put(
      'SYSTEM_EXCHANGE_RATES_V3',
      JSON.stringify({
        ts: Date.now() - 48 * 3600 * 1000,
        rates: { HKD: 1, USD: 0.127, EUR: 0.118 }
      })
    );
    vi.stubGlobal('fetch', async () => {
      throw new Error('network down');
    });

    const rates = await getDynamicRates(env);
    expect(rates.USD).toBe(0.127);
    expect(rates.EUR).toBe(0.118);
    expect(rates.TWD).toBe(FALLBACK_RATES.TWD);
  });

  it('API 返回缺少 rates 字段時不覆蓋有效過期快取', async () => {
    await env.SUBSCRIPTIONS_KV.put(
      'SYSTEM_EXCHANGE_RATES_V3',
      JSON.stringify({
        ts: Date.now() - 48 * 3600 * 1000,
        rates: { HKD: 1, USD: 0.126 }
      })
    );
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({ error: 'temporarily unavailable' })
    }));

    const rates = await getDynamicRates(env);
    expect(rates.USD).toBe(0.126);
  });
});

describe('支出與即將續費邊界', () => {
  it('到期當天 00:01 後仍保留在即將續費列表（daysUntilRenewal=0）', () => {
    vi.useFakeTimers();
    // 北京時間 2026-06-15 10:00:00
    vi.setSystemTime(new Date('2026-06-15T02:00:00.000Z'));
    const subs = [
      {
        id: 'today',
        name: '今日到期',
        isActive: true,
        expiryDate: '2026-06-14T16:00:00.000Z', // 北京時間 2026-06-15 00:00:00
        amount: 20,
        currency: 'CNY'
      }
    ];
    const upcoming = getUpcomingRenewals(subs, 'Asia/Shanghai');
    expect(upcoming).toHaveLength(1);
    expect(upcoming[0].daysUntilRenewal).toBe(0);
  });

  it('支付記錄優先使用 payment.currency 且跳過非法日期，純分隔符分類歸入未分類', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T02:00:00.000Z'));
    const rates = { HKD: 1, USD: 0.14 };
    const subs = [
      {
        id: 's1',
        name: 'Sub',
        currency: 'CNY',
        category: ' , / ',
        paymentHistory: [
          { date: '2026-06-10T00:00:00.000Z', amount: 14, currency: 'USD' },
          { date: 'invalid-date', amount: 999, currency: 'CNY' }
        ]
      }
    ];
    const monthly = calculateMonthlyExpense(subs, 'Asia/Shanghai', rates);
    expect(monthly.amount).toBeCloseTo(100, 4);
    const byCat = getExpenseByCategory(subs, 'Asia/Shanghai', rates);
    expect(byCat).toHaveLength(1);
    expect(byCat[0].category).toBe('未分類');
    expect(byCat[0].percentage).toBe(100);
  });
});

describe('JWT 邊界', () => {
  it('空 token/secret → null', async () => {
    expect(await verifyJWT('', 's')).toBeNull();
    expect(await verifyJWT('a.b.c', '')).toBeNull();
  });

  it('格式錯誤 → null', async () => {
    expect(await verifyJWT('not-a-jwt', 's')).toBeNull();
  });
});
