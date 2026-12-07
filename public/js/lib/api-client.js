/**
 * 簡易 API 客户端
 *
 * 用法（瀏覽器全局）：
 *   <script src="/js/lib/api-client.js"></script>
 *   const r = await ApiClient.get('/api/notification-logs');
 *
 * 所有方法都返回解析後的 JSON；HTTP 非 2xx 會拋出含 status / body 的 Error。
 * 自動帶 Cookie（憑着站內 SameSite=Strict 的 token）。
 */
(function (root) {
  'use strict';

  let redirecting401 = false;

  async function request(method, url, body) {
    /** @type {RequestInit} */
    const init = {
      method,
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(url, init);
    let data = null;
    let parseFailed = false;
    if (res.status !== 204) {
      try {
        data = await res.json();
      } catch {
        parseFailed = true;
      }
    }
    if (res.status === 401) {
      try {
        if (
          !redirecting401 &&
          typeof window !== 'undefined' &&
          window.location &&
          !String(window.location.pathname || '').match(/^\/?$/)
        ) {
          redirecting401 = true;
          window.location.href = '/';
        }
      } catch (_) { /* ignore */ }
      const err = new Error((data && data.message) || '未授權訪問');
      // @ts-ignore
      err.status = 401;
      // @ts-ignore
      err.body = data;
      throw err;
    }
    if (!res.ok) {
      const err = new Error((data && data.message) || ('HTTP ' + res.status));
      // @ts-ignore
      err.status = res.status;
      // @ts-ignore
      err.body = data;
      throw err;
    }
    if (parseFailed) {
      const err = new Error('服務返回了非 JSON 響應');
      // @ts-ignore
      err.status = res.status;
      // @ts-ignore
      err.body = null;
      throw err;
    }
    return data;
  }

  /**
   * 簡易查詢字符串構造（null / undefined / 空字符串字段過濾掉）。
   *
   * @param {Record<string, any>} params
   * @returns {string}
   */
  function qs(params) {
    if (!params) return '';
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      usp.append(k, String(v));
    }
    const s = usp.toString();
    return s ? '?' + s : '';
  }

  function appendQs(url, params) {
    const q = qs(params);
    if (!q) return url;
    return url + (url.includes('?') ? '&' + q.slice(1) : q);
  }

  root.ApiClient = {
    get: (url, params) => request('GET', appendQs(url, params)),
    post: (url, body) => request('POST', url, body),
    put: (url, body) => request('PUT', url, body),
    delete: (url) => request('DELETE', url),
    qs
  };
})(typeof window !== 'undefined' ? window : globalThis);
