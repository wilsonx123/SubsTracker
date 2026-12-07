// @ts-check
/**
 * 調試頁（僅登錄後可見）
 *
 * 用途：
 * - 檢查 KV 綁定、配置完整性、JWT 密鑰狀態
 * - 新增"時區診斷"區塊，直觀展示 UTC vs 用户 TZ 的當前小時差異
 *   這是 #91 / #52 / #166 類問題的自助排查入口
 *
 */
import { getConfig } from '../data/config.js';
import {
  getNowInTimezone,
  formatTimezoneDisplay,
  getTimezoneOffset
} from '../core/time.js';
import * as schedLogs from '../data/scheduler-logs.repo.js';
import { sanitizeNotificationHours } from './utils.js';

/** 簡單 HTML 轉義，防止配置中的字符串污染頁面 */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
async function handleDebug(request, env) {
  try {
    const url = new URL(request.url);

    // 子路由：導出最近 N 條調度日誌（JSON）
    if (url.searchParams.get('export') === 'sched_logs') {
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const logs = await schedLogs.getRecent(env, limit);
      return new Response(JSON.stringify(logs, null, 2), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="scheduler-logs-${Date.now()}.json"`
        }
      });
    }

    const config = await getConfig(env);
    const tz = config.TIMEZONE || 'UTC';
    const now = getNowInTimezone(tz);

    const notificationHours = sanitizeNotificationHours(config.NOTIFICATION_HOURS);
    const inWindow =
      notificationHours.length === 0 ||
      notificationHours.includes('*') ||
      notificationHours.includes('ALL') ||
      notificationHours.includes(now.hourString);

    const debugInfo = {
      timestamp: now.utc.toISOString(),
      pathname: url.pathname,
      kvBinding: !!env.SUBSCRIPTIONS_KV,
      configExists: !!config,
      adminUsername: config.ADMIN_USERNAME,
      hasJwtSecret: !!config.JWT_SECRET,
      jwtSecretLength: config.JWT_SECRET ? config.JWT_SECRET.length : 0,
      timezone: tz,
      timezoneDisplay: formatTimezoneDisplay(tz),
      timezoneOffsetHours: getTimezoneOffset(tz),
      utcIso: now.utc.toISOString(),
      localIso: now.isoLocal,
      currentHour: now.hourString,
      configuredHours: notificationHours,
      inNotificationWindow: inWindow
    };

    return new Response(
      `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>調試信息 - SubsTracker</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", monospace; padding: 20px; background: #f5f5f5; color: #333; }
    h1 { font-size: 22px; }
    .info { background: white; padding: 15px 20px; margin: 12px 0; border-radius: 6px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); }
    .info h3 { margin-top: 0; font-size: 16px; color: #555; border-bottom: 1px solid #eee; padding-bottom: 8px; }
    .row { display: flex; justify-content: space-between; padding: 4px 0; font-size: 13px; }
    .row .k { color: #666; }
    .row .v { font-weight: 600; color: #1a1a1a; }
    .success { color: #16a34a; }
    .error { color: #dc2626; }
    .warn { color: #ca8a04; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 3px; font-size: 12px; }
  </style>
</head>
<body>
  <h1>系統調試信息</h1>

  <div class="info">
    <h3>基本</h3>
    <div class="row"><span class="k">UTC 時間</span><span class="v">${esc(debugInfo.timestamp)}</span></div>
    <div class="row"><span class="k">訪問路徑</span><span class="v">${esc(debugInfo.pathname)}</span></div>
    <div class="row"><span class="k">KV 綁定</span><span class="v ${debugInfo.kvBinding ? 'success' : 'error'}">${debugInfo.kvBinding ? '✓ 已綁定' : '✗ 未綁定'}</span></div>
    <div class="row"><span class="k">配置可讀</span><span class="v ${debugInfo.configExists ? 'success' : 'error'}">${debugInfo.configExists ? '✓' : '✗'}</span></div>
    <div class="row"><span class="k">管理員用户名</span><span class="v">${esc(debugInfo.adminUsername || '(未設置)')}</span></div>
    <div class="row"><span class="k">JWT 密鑰</span><span class="v ${debugInfo.hasJwtSecret ? 'success' : 'error'}">${debugInfo.hasJwtSecret ? `✓ 已設置 (${debugInfo.jwtSecretLength} 字符)` : '✗ 缺失'}</span></div>
  </div>

  <div class="info">
    <h3>時區診斷</h3>
    <div class="row"><span class="k">配置的時區</span><span class="v">${esc(debugInfo.timezoneDisplay)}</span></div>
    <div class="row"><span class="k">時區偏移</span><span class="v">UTC${debugInfo.timezoneOffsetHours >= 0 ? '+' : ''}${debugInfo.timezoneOffsetHours} 小時</span></div>
    <div class="row"><span class="k">當前 UTC</span><span class="v">${esc(debugInfo.utcIso)}</span></div>
    <div class="row"><span class="k">當前用户本地時間</span><span class="v">${esc(debugInfo.localIso)}</span></div>
    <div class="row"><span class="k">用於通知時段判斷的小時</span><span class="v">${esc(debugInfo.currentHour)}</span></div>
    <div class="row"><span class="k">配置的通知小時（用户 TZ）</span><span class="v">${notificationHours.length === 0 ? '<em class="warn">空（默認全天發送）</em>' : `<code>${esc(notificationHours.join(', '))}</code>`}</span></div>
    <div class="row"><span class="k">現在是否允許發送</span><span class="v ${debugInfo.inNotificationWindow ? 'success' : 'warn'}">${debugInfo.inNotificationWindow ? '✓ 在窗口內' : '✗ 不在窗口內'}</span></div>
  </div>

  <div class="info">
    <h3>提示</h3>
    <p>1. 如果時區診斷中"當前小時"與你預期不符，請檢查配置中的 <code>TIMEZONE</code> 是否與你所在地匹配。</p>
    <p>2. 本版本 <code>NOTIFICATION_HOURS</code> <strong>按你配置的時區</strong>解釋（不再是 UTC）。例如想讓北京時間 8 點收到通知，<code>TIMEZONE=Asia/Shanghai</code> 時填 <code>08</code>。</p>
    <p>3. 詳細發送記錄請前往後台 <a href="/admin/notify-logs">通知歷史</a> 頁面查看。</p>
    <p>4. <a href="/admin">返回管理後台</a></p>
    <p>5. <a href="/debug?export=sched_logs&limit=50">📥 導出最近 50 條調度執行日誌（JSON）</a></p>
  </div>
</body>
</html>`,
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  } catch (error) {
    return new Response(`調試頁面錯誤: ${error && error.message ? error.message : error}`, {
      status: 500,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

export { handleDebug };
