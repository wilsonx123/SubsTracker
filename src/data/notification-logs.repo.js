// @ts-check
/**
 * 通知日誌倉庫
 *
 * 用途：每次發送通知（成功 / 失敗）都記錄一條；用於"通知歷史"頁和
 * "為什麼沒收到通知"自助排查。
 *
 * Key 規則：
 *   notify_log:{ymdh}:{subId}:{ruleId}:{channel}
 *     ymdh    = "YYYYMMDDHH"（UTC，方便按時間區間 list）
 *     subId   = 訂閲 ID
 *     ruleId  = 觸發的規則 ID（手動觸發可填 'manual'，第三方 API 可填 'thirdparty'）
 *     channel = 通知渠道（telegram, bark, ...）
 *
 *   一條 KV 同時還存儲進 metadata 裏 ymdhmsRand，避免同小時內重複 key 覆蓋。
 *
 * 默認 TTL：30 天，過期自動清理。失敗日誌可單獨配置更長 TTL（這裏統一 30 天即可，
 * 後續如需可改 writeLog 接受 ttl 參數）。
 *
 */

const PREFIX = 'notify_log:';
const DEFAULT_TTL_SEC = 30 * 24 * 3600;

/**
 * @typedef {Object} NotifyLogEntry
 * @property {string} key 完整 KV key
 * @property {string} timestamp ISO 時間
 * @property {string} subId
 * @property {string|null} ruleId 觸發規則；手動 / 第三方為佔位字符串
 * @property {string} channel
 * @property {'success'|'failed'} status
 * @property {string} [title]
 * @property {string} [content]
 * @property {string} [error] 失敗原因
 * @property {any} [raw] 三方原始返回，便於排查
 */

/**
 * 把 Date 轉成 'YYYYMMDDHH' UTC 字符串。
 *
 * @param {Date | string | number} date
 * @returns {string}
 */
export function ymdhUtc(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) {
    return ymdhUtc(new Date());
  }
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  return `${yyyy}${mm}${dd}${hh}`;
}

/**
 * 寫入一條通知日誌。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{
 *   subId: string,
 *   ruleId?: string|null,
 *   channel: string,
 *   status: 'success'|'failed',
 *   title?: string,
 *   content?: string,
 *   error?: string,
 *   raw?: any,
 *   timestamp?: string|Date|number,
 *   ttlSec?: number
 * }} entry
 * @returns {Promise<NotifyLogEntry>}
 */
export async function writeLog(env, entry) {
  const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
  // 使用隨機 UUID 片段避免同毫秒併發寫入相互覆蓋
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  const ruleId = entry.ruleId || 'none';
  const key = `${PREFIX}${ymdhUtc(ts)}:${entry.subId}:${ruleId}:${entry.channel}:${rand}`;

  const stored = {
    timestamp: ts.toISOString(),
    subId: entry.subId,
    ruleId,
    channel: entry.channel,
    status: entry.status,
    title: entry.title,
    content: entry.content,
    error: entry.error,
    raw: entry.raw
  };

  await env.SUBSCRIPTIONS_KV.put(key, JSON.stringify(stored), {
    expirationTtl: Math.max(60, entry.ttlSec || DEFAULT_TTL_SEC)
  });

  return { key, ...stored };
}

/**
 * 查詢通知日誌。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {{
 *   subId?: string,
 *   channel?: string,
 *   status?: 'success'|'failed',
 *   since?: string|Date|number,
 *   until?: string|Date|number,
 *   limit?: number
 * }} [filter]
 * @returns {Promise<NotifyLogEntry[]>}
 */
export async function query(env, filter = {}) {
  const limit = Math.min(500, Math.max(1, filter.limit || 100));

  // KV.list 僅支持前綴，無法按多字段過濾，全部拉到內存再過濾
  const all = [];
  let cursor;
  do {
    const res = await env.SUBSCRIPTIONS_KV.list({
      prefix: PREFIX,
      cursor,
      limit: 1000
    });
    for (const k of res.keys) all.push(k.name);
    cursor = res.list_complete ? undefined : res.cursor;
  } while (cursor && all.length < 5000);

  // 按 key 字典序倒序 = 時間倒序（因為 ymdh 在前綴後）
  all.sort((a, b) => b.localeCompare(a));

  const rawSince = filter.since ? new Date(filter.since).getTime() : NaN;
  const rawUntil = filter.until ? new Date(filter.until).getTime() : NaN;
  const sinceTs = Number.isFinite(rawSince) ? rawSince : 0;
  const untilTs = Number.isFinite(rawUntil) ? rawUntil : Number.POSITIVE_INFINITY;
  const sinceYmdh = Number.isFinite(rawSince) ? ymdhUtc(rawSince) : null;
  const untilYmdh = Number.isFinite(rawUntil) ? ymdhUtc(rawUntil) : null;

  // 在讀取 KV 值前按 key 結構預過濾，顯著降低 KV.get 次數
  // key 形如：notify_log:{ymdh}:{subId}:{ruleId(可能含冒號)}:{channel}:{rand}
  const filteredKeys = all.filter((key) => {
    const parts = key.split(':');
    if (parts.length < 6) return true;
    const keyYmdh = parts[1];
    const keySubId = parts[2];
    const keyChannel = parts[parts.length - 2];
    if (sinceYmdh && keyYmdh < sinceYmdh) return false;
    if (untilYmdh && keyYmdh > untilYmdh) return false;
    if (filter.channel && keyChannel !== filter.channel) return false;
    if (filter.subId && !filter.subId.includes(':') && keySubId !== filter.subId) return false;
    return true;
  });

  // 按批並行讀取 KV，兼顧延遲與請求上限
  const BATCH_SIZE = 20;
  const out = [];
  for (let i = 0; i < filteredKeys.length && out.length < limit; i += BATCH_SIZE) {
    const batch = filteredKeys.slice(i, i + BATCH_SIZE);
    const raws = await Promise.all(batch.map((k) => env.SUBSCRIPTIONS_KV.get(k)));
    for (let j = 0; j < batch.length; j++) {
      if (out.length >= limit) break;
      const raw = raws[j];
      if (!raw) continue;
      try {
        const obj = JSON.parse(raw);
        if (filter.subId && obj.subId !== filter.subId) continue;
        if (filter.channel && obj.channel !== filter.channel) continue;
        if (filter.status && obj.status !== filter.status) continue;
        const tsMs = new Date(obj.timestamp).getTime();
        if (Number.isFinite(tsMs) && (tsMs < sinceTs || tsMs > untilTs)) continue;
        out.push({ key: batch[j], ...obj });
      } catch {
        /* skip */
      }
    }
  }

  // 同小時內因隨機後綴導致 key 序不嚴格等於時間序，按實際 timestamp 倒序排列
  out.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

  return out;
}

/**
 * 取某訂閲最近 N 條日誌（儀表盤 / 詳情頁用）。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @param {number} [limit=20]
 */
export async function recentForSubscription(env, subId, limit = 20) {
  return query(env, { subId, limit });
}
