import { MS_PER_DAY, getCurrentTimeInTimezone, getDaysBetween, getTimezoneDateParts } from './time.js';

const CATEGORY_SEPARATOR_REGEX = /[\/，,\s]+/;

// 兜底匯率配置（單位：1 HKD 可兑換的外幣數量，與 Frankfurter ?base=HKD 返回口徑一致）
// 當匯率接口不可用或缺少特定幣種（如 ECB 未收錄的 TWD）時使用
const FALLBACK_RATES = {
  'HKD': 1,
  'CNY': 0.92,
  'USD': 0.1278,
  'TWD': 4.181,
  'JPY': 19.576,
  'EUR': 0.1179,
  'GBP': 0.1011,
  'KRW': 176.92,
  'TRY': 4.60
};

async function getDynamicRates(env) {
  const CACHE_KEY = 'SYSTEM_EXCHANGE_RATES_V3';
  const CACHE_TTL = 86400000; // 24小時
  let staleRates = null;

  try {
    const cached = await env.SUBSCRIPTIONS_KV.get(CACHE_KEY, { type: 'json' });
    if (cached && cached.rates && typeof cached.rates === 'object') {
      if (cached.ts && (Date.now() - cached.ts < CACHE_TTL)) {
        return cached.rates;
      }
      // 保留過期快取作為二級兜底（stale-if-error），主接口臨時故障時避免回退到靜態默認值
      staleRates = {
        ...FALLBACK_RATES,
        ...cached.rates,
        'HKD': 1
      };
    }

    const fetchInit = {};
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchInit.signal = AbortSignal.timeout(5000);
      }
    } catch {
      /* ignore */
    }
    const response = await fetch('https://api.frankfurter.dev/v1/latest?base=HKD', fetchInit);
    if (response.ok) {
      const data = await response.json();
      if (data && data.rates && typeof data.rates === 'object') {
        const newRates = {
          ...FALLBACK_RATES,
          ...data.rates,
          'HKD': 1
        };

        await env.SUBSCRIPTIONS_KV.put(CACHE_KEY, JSON.stringify({
          ts: Date.now(),
          rates: newRates
        }));

        return newRates;
      }
      console.warn('[匯率] API 返回數據缺少有效 rates');
    } else {
      console.warn(
        `[匯率] API 請求失敗 (HTTP ${response.status})，${staleRates ? '沿用最近快取匯率' : '使用兜底匯率'}`
      );
    }
  } catch (error) {
    console.error('[匯率] 獲取過程出錯:', error);
  }
  return staleRates || FALLBACK_RATES;
}

function convertToHKD(amount, currency, rates) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const code = String(currency || 'HKD').trim().toUpperCase();
  if (code === 'HKD') return num;
  const rate = rates && rates[code];
  if (!Number.isFinite(rate) || rate <= 0) return num;
  return num / rate;
}

function calculateMonthlyExpense(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const currentMonth = parts.month;

  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear && paymentParts.month === currentMonth) {
        amount += convertToHKD(payment.amount, payment.currency || sub.currency, rates);
      }
    });
  });

  const lastMonth = currentMonth === 1 ? 12 : currentMonth - 1;
  const lastMonthYear = currentMonth === 1 ? currentYear - 1 : currentYear;
  let lastMonthAmount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === lastMonthYear && paymentParts.month === lastMonth) {
        lastMonthAmount += convertToHKD(payment.amount, payment.currency || sub.currency, rates);
      }
    });
  });

  let trend = 0;
  let trendDirection = 'flat';
  if (lastMonthAmount > 0) {
    trend = Math.round(((amount - lastMonthAmount) / lastMonthAmount) * 100);
    if (trend > 0) trendDirection = 'up';
    else if (trend < 0) trendDirection = 'down';
  } else if (amount > 0) {
    trend = 100;
    trendDirection = 'up';
  }
  return { amount, trend: Math.abs(trend), trendDirection };
}

function calculateYearlyExpense(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  let amount = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        amount += convertToHKD(payment.amount, payment.currency || sub.currency, rates);
      }
    });
  });

  const monthlyAverage = amount / parts.month;
  return { amount, monthlyAverage };
}

function getRecentPayments(subscriptions, timezone) {
  const now = getCurrentTimeInTimezone(timezone);
  const sevenDaysAgo = new Date(now.getTime() - 7 * MS_PER_DAY);
  const recentPayments = [];
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      if (paymentDate >= sevenDaysAgo && paymentDate <= now) {
        recentPayments.push({
          name: sub.name,
          amount: payment.amount,
          currency: payment.currency || sub.currency || 'HKD',
          customType: sub.customType,
          paymentDate: payment.date,
          note: payment.note
        });
      }
    });
  });
  return recentPayments.sort((a, b) => new Date(b.paymentDate) - new Date(a.paymentDate));
}

function getUpcomingRenewals(subscriptions, timezone) {
  const now = getCurrentTimeInTimezone(timezone);
  return subscriptions
    .filter(sub => {
      if (!sub || !sub.isActive || !sub.expiryDate) return false;
      const renewalDate = new Date(sub.expiryDate);
      if (Number.isNaN(renewalDate.getTime())) return false;
      const days = getDaysBetween(now, renewalDate, timezone);
      return days >= 0 && days <= 7;
    })
    .map(sub => {
      const renewalDate = new Date(sub.expiryDate);
      const daysUntilRenewal = getDaysBetween(now, renewalDate, timezone);
      return {
        name: sub.name,
        amount: sub.amount || 0,
        currency: sub.currency || 'HKD',
        customType: sub.customType,
        renewalDate: sub.expiryDate,
        daysUntilRenewal
      };
    })
    .sort((a, b) => a.daysUntilRenewal - b.daysUntilRenewal);
}

function getExpenseByType(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;
  const typeMap = {};
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const type = sub.customType || '未分類';
        const amountHKD = convertToHKD(payment.amount, payment.currency || sub.currency, rates);
        typeMap[type] = (typeMap[type] || 0) + amountHKD;
        total += amountHKD;
      }
    });
  });

  return Object.entries(typeMap)
    .map(([type, amount]) => ({
      type,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

function getExpenseByCategory(subscriptions, timezone, rates) {
  const now = getCurrentTimeInTimezone(timezone);
  const parts = getTimezoneDateParts(now, timezone);
  const currentYear = parts.year;

  const categoryMap = {};
  let total = 0;
  subscriptions.forEach(sub => {
    const paymentHistory = sub.paymentHistory || [];
    paymentHistory.forEach(payment => {
      if (!payment || !payment.amount || payment.amount <= 0) return;
      const paymentDate = new Date(payment.date);
      if (Number.isNaN(paymentDate.getTime())) return;
      const paymentParts = getTimezoneDateParts(paymentDate, timezone);
      if (paymentParts.year === currentYear) {
        const split = sub.category
          ? String(sub.category).split(CATEGORY_SEPARATOR_REGEX).map(c => c.trim()).filter(Boolean)
          : [];
        const categories = split.length > 0 ? split : ['未分類'];
        const amountHKD = convertToHKD(payment.amount, payment.currency || sub.currency, rates);

        categories.forEach(category => {
          categoryMap[category] = (categoryMap[category] || 0) + amountHKD / categories.length;
        });
        total += amountHKD;
      }
    });
  });

  return Object.entries(categoryMap)
    .map(([category, amount]) => ({
      category,
      amount,
      percentage: total > 0 ? Math.round((amount / total) * 100) : 0
    }))
    .sort((a, b) => b.amount - a.amount);
}

export {
  FALLBACK_RATES,
  getDynamicRates,
  convertToHKD,
  calculateMonthlyExpense,
  calculateYearlyExpense,
  getRecentPayments,
  getUpcomingRenewals,
  getExpenseByType,
  getExpenseByCategory
};
