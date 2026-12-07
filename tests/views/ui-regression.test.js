// @ts-check
/**
 * 頁面模板、交互腳本與 ApiClient 迴歸測試
 *
 * - 校驗全部視圖內聯 <script> 語法合法（防止模板編輯引入語法錯誤）
 * - 迴歸校驗配置頁 ntfy 測試/狀態/防 XSS/暗黑模式/默認密碼警告
 * - 迴歸校驗通知歷史頁渠道選項/轉義/競態保護
 * - 迴歸校驗 ApiClient 查詢串拼接與非 JSON 響應錯誤處理
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  loginPage,
  adminPage,
  configPage,
  dashboardPage,
  notifyLogsPage
} from '../../src/views/pages.js';
import apiClientSource from '../../public/js/lib/api-client.js?raw';

/**
 * 提取 HTML 中所有無 src 的內聯 <script> 代碼塊
 * @param {string} html
 * @returns {string[]}
 */
function extractInlineScripts(html) {
  const scripts = [];
  const regex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = regex.exec(html)) !== null) {
    const code = m[1].trim();
    if (code) scripts.push(code);
  }
  return scripts;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('全部視圖內聯腳本語法校驗', () => {
  const pages = [
    ['loginPage', loginPage],
    ['adminPage', adminPage],
    ['configPage', configPage],
    ['dashboardPage', dashboardPage()],
    ['notifyLogsPage', notifyLogsPage]
  ];

  pages.forEach(([name, html]) => {
    it(`${name} 的所有內聯 <script> 可通過 JS 語法解析`, () => {
      const scripts = extractInlineScripts(html);
      expect(scripts.length).toBeGreaterThan(0);
      for (const code of scripts) {
        expect(() => new Function(code)).not.toThrow();
      }
    });

    it(`${name} 已注入主題資源且未殘留 \${themeResources} 佔位符`, () => {
      expect(html).not.toContain('${themeResources}');
      expect(html).toContain('html.dark body.bg-gray-100');
    });
  });
});

describe('configPage 迴歸檢查', () => {
  it('支持 ntfy 測試與 NTFY_TOKEN 狀態展示', () => {
    expect(configPage).toContain("else if (type === 'ntfy')");
    expect(configPage).toContain("setSecretStatus('NTFY_TOKEN'");
    expect(configPage).toContain("document.getElementById('ntfyToken').value = ''");
  });

  it('使用 IS_DEFAULT_PASSWORD 判斷默認密碼提示且不使用 Tailwind v3 amber-* 類', () => {
    expect(configPage).toContain('config.IS_DEFAULT_PASSWORD !== true');
    expect(configPage).not.toMatch(/\b(?:bg|text|border)-amber-\d+/);
    expect(configPage).toContain('escapeHtml(hours.join');
  });

  it('已移除 30 秒輪詢 /api/config 的死代碼', () => {
    expect(configPage).not.toContain('timezoneCheckTimer');
  });
});

describe('notifyLogsPage 迴歸檢查', () => {
  it('渠道篩選器包含全部 11 個渠道（含 ntfy 與 wpush）', () => {
    expect(notifyLogsPage).toContain('<option value="ntfy">ntfy</option>');
    expect(notifyLogsPage).toContain('<option value="wpush">WPUSH</option>');
  });

  it('包含 XSS 轉義、請求競態保護與截斷提示', () => {
    expect(notifyLogsPage).toContain('escapeHtml(str.slice(0, 8))');
    expect(notifyLogsPage).toContain('escapeHtml(s ||');
    expect(notifyLogsPage).toContain('latestLogReqId');
    expect(notifyLogsPage).toContain('truncationHint');
  });
});

describe('loginPage 迴歸檢查', () => {
  it('包含 autocomplete 屬性且不使用 Tailwind v3 amber-* 類', () => {
    expect(loginPage).toContain('autocomplete="username"');
    expect(loginPage).toContain('autocomplete="current-password"');
    expect(loginPage).not.toMatch(/\b(?:bg|text|border)-amber-\d+/);
  });
});

describe('ApiClient 迴歸測試', () => {
  /** @returns {any} */
  function loadApiClient() {
    const sandbox = {};
    const fn = new Function('window', apiClientSource);
    fn(sandbox);
    return sandbox.ApiClient;
  }

  it('帶已有查詢參數的 URL 使用 & 拼接後續參數', async () => {
    const captured = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      captured(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const ApiClient = loadApiClient();
    await ApiClient.get('/api/notification-logs?foo=1', { channel: 'ntfy', limit: 50 });
    expect(captured.mock.calls[0][0]).toBe('/api/notification-logs?foo=1&channel=ntfy&limit=50');
  });

  it('200 返回非 JSON HTML 時拋出明確錯誤而非靜默返回 null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>bad gateway</html>', { status: 200 })
    );
    const ApiClient = loadApiClient();
    await expect(ApiClient.get('/api/config')).rejects.toThrow(/非 JSON/);
  });

  it('204 No Content 正常返回 null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    const ApiClient = loadApiClient();
    const res = await ApiClient.delete('/api/subscriptions/1');
    expect(res).toBeNull();
  });
});

describe('adminPage 迴歸檢查', () => {
  it('已修復存儲型 XSS（移除內聯支付記錄 onclick，自定義下拉改用 textContent）', () => {
    expect(adminPage).not.toContain('onclick="editPaymentRecord(');
    expect(adminPage).not.toContain('onclick="deletePaymentRecord(');
    expect(adminPage).toContain('data-action="edit-payment"');
    expect(adminPage).toContain('data-action="delete-payment"');
    expect(adminPage).toContain('item.textContent = String(opt)');
  });

  it('已移除脆弱的 MutationObserver/500ms 提醒規則輪詢與 2s 時區輪詢，改用直拉與 storage 事件', () => {
    expect(adminPage).not.toContain('new MutationObserver');
    expect(adminPage).not.toContain('setInterval(checkTimezoneUpdate');
    expect(adminPage).toContain('editModalReqSeq');
    expect(adminPage).toContain("window.addEventListener('storage'");
  });

  it('已修復 startDate 監聽互斥、endOfMonth 禁用復位、全局 scroll 泄漏、colspan=7 與 Tailwind v2 兼容', () => {
    expect(adminPage).toContain('dataset.lunarBound');
    expect(adminPage).toContain('dataset.calcBound');
    expect(adminPage).toContain('syncEndOfMonthState');
    expect(adminPage).toContain('window.__tooltipScrollBound');
    expect(adminPage).not.toContain('colspan="6"');
    expect(adminPage).not.toMatch(/(?<![-\w])(?:min-w-\[|h-\[|text-orange-|shrink-0)\b/);
    expect(adminPage).not.toContain('// 美元');
  });
});
