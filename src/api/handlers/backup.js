// @ts-check
/**
 * 配置與數據備份 / 恢復
 *
 * GET  /api/backup?includeSecrets=0|1
 * POST /api/restore  body: { backup, mode: 'merge'|'replace', includeSecrets?: boolean }
 *
 * 設計約束：
 * - 默認導出不含密鑰/密碼，避免備份文件泄露
 * - JWT_SECRET 永不導出、導入時也不覆蓋（避免會話被意外作廢；換環境請重新登錄）
 * - 訂閲 + reminder_rules 一併導出，保證多規則提醒可無損遷移
 */
import { DEFAULT_CONFIG, getConfig, setConfig } from '../../data/config.js';
import { isValidTimezone } from '../../core/time.js';
import { sanitizeNotificationHours } from '../utils.js';
import * as subRepo from '../../data/subscriptions.repo.js';
import * as remindersRepo from '../../data/reminders.repo.js';
import { getCategories } from '../../data/categories.js';
import { putKVJson } from '../../data/kv.js';
import { SECRET_FIELDS } from './config.js';
import { VERSION } from './extras.js';

const BACKUP_FORMAT = 'substracker-backup';
const BACKUP_VERSION = 1;

/** 永不導出/覆蓋的字段 */
const NEVER_EXPORT_FIELDS = ['JWT_SECRET', 'ADMIN_PASSWORD'];

/**
 * @param {any} data
 * @param {number} [status]
 */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * @param {any} config
 * @param {boolean} includeSecrets
 */
function buildExportConfig(config, includeSecrets) {
  /** @type {Record<string, any>} */
  const out = { ...config };
  // JWT_SECRET 與 ADMIN_PASSWORD 永不導出（恢復端也不會覆蓋）
  for (const field of NEVER_EXPORT_FIELDS) {
    delete out[field];
  }

  if (!includeSecrets) {
    for (const key of SECRET_FIELDS) {
      if (key in out) out[key] = '';
    }
    // 剝離 BARK_SERVER 中可能內嵌的 Basic Auth 憑證或自定義路徑 key
    if (typeof out.BARK_SERVER === 'string' && out.BARK_SERVER.trim()) {
      try {
        const parsed = new URL(out.BARK_SERVER.trim());
        if (parsed.username || parsed.password || (parsed.pathname && parsed.pathname !== '/')) {
          parsed.username = '';
          parsed.password = '';
          parsed.pathname = '/';
          out.BARK_SERVER = parsed.origin;
        }
      } catch {
        out.BARK_SERVER = '';
      }
    }
  }

  return out;
}

/**
 * GET /api/backup
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
export async function handleExportBackup(request, env) {
  try {
    const url = new URL(request.url);
    const includeSecrets =
      url.searchParams.get('includeSecrets') === '1' ||
      url.searchParams.get('includeSecrets') === 'true';

    const config = await getConfig(env);
    const categories = await getCategories(env);
    const subscriptions = await subRepo.listAll(env);

    /** @type {Record<string, any[]>} */
    const reminderRules = {};
    for (const sub of subscriptions) {
      if (!sub || !sub.id) continue;
      let rules = await remindersRepo.listForSubscription(env, sub.id);
      if (rules.length === 0) {
        rules = [remindersRepo.legacyFieldToRule(sub)];
      }
      reminderRules[sub.id] = rules;
    }

    // 導出體不附帶運行時附加字段
    const cleanSubs = subscriptions.map((sub) => {
      const { reminderRules: _rr, reminderRulesSummary: _rs, ...rest } = sub || {};
      return rest;
    });

    const backup = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      appVersion: VERSION,
      exportedAt: new Date().toISOString(),
      includeSecrets,
      config: buildExportConfig(config, includeSecrets),
      categories,
      subscriptions: cleanSubs,
      reminderRules
    };

    return new Response(JSON.stringify(backup, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="substracker-backup-${new Date()
          .toISOString()
          .slice(0, 10)}.json"`
      }
    });
  } catch (error) {
    console.error('[backup] 導出失敗:', error);
    return json(
      { success: false, message: '導出失敗: ' + (error && error.message ? error.message : String(error)) },
      500
    );
  }
}

/**
 * 校驗備份結構
 * @param {any} raw
 * @returns {{ ok: true, backup: any } | { ok: false, message: string }}
 */
/**
 * @param {any} sub
 * @param {number} index
 * @returns {string|null} 錯誤信息
 */
function validateSubscriptionEntry(sub, index) {
  if (!sub || typeof sub !== 'object') {
    return `subscriptions[${index}] 不是對象`;
  }
  if (typeof sub.id !== 'string' || !sub.id.trim() || /[/\\\s]/.test(sub.id)) {
    return `subscriptions[${index}] 缺少有效 id`;
  }
  if (typeof sub.name !== 'string' || !sub.name.trim()) {
    return `subscriptions[${index}] 缺少 name`;
  }
  if (!sub.expiryDate || Number.isNaN(new Date(sub.expiryDate).getTime())) {
    return `subscriptions[${index}] 缺少有效 expiryDate`;
  }
  return null;
}

function validateBackup(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, message: '備份內容不是有效 JSON 對象' };
  }
  if (raw.format && raw.format !== BACKUP_FORMAT) {
    return { ok: false, message: `不支持的備份格式: ${raw.format}` };
  }
  if (raw.version != null && Number(raw.version) > BACKUP_VERSION) {
    return { ok: false, message: `備份版本過高 (${raw.version})，請升級應用後再導入` };
  }
  if (!Array.isArray(raw.subscriptions)) {
    return { ok: false, message: '備份缺少 subscriptions 數組' };
  }
  const seenIds = new Set();
  for (let i = 0; i < raw.subscriptions.length; i++) {
    const err = validateSubscriptionEntry(raw.subscriptions[i], i);
    if (err) return { ok: false, message: err };
    if (seenIds.has(raw.subscriptions[i].id)) {
      return { ok: false, message: `subscriptions[${i}] 存在重複 id: ${raw.subscriptions[i].id}` };
    }
    seenIds.add(raw.subscriptions[i].id);
  }
  if (raw.reminderRules != null && typeof raw.reminderRules !== 'object') {
    return { ok: false, message: 'reminderRules 必須是對象' };
  }
  return { ok: true, backup: raw };
}

const ALLOWED_CONFIG_KEYS = new Set(Object.keys(DEFAULT_CONFIG));

/**
 * 合併配置：僅接受已知配置白名單；默認不覆蓋密鑰空值；includeSecrets 時才寫入非空密鑰
 *
 * @param {any} current
 * @param {any} incoming
 * @param {boolean} includeSecrets
 */
function mergeConfig(current, incoming, includeSecrets) {
  if (!incoming || typeof incoming !== 'object') return current;

  /** @type {Record<string, any>} */
  const next = { ...current };

  for (const [key, value] of Object.entries(incoming)) {
    if (NEVER_EXPORT_FIELDS.includes(key) || !ALLOWED_CONFIG_KEYS.has(key)) continue;

    if (SECRET_FIELDS.includes(key)) {
      if (!includeSecrets) continue;
      if (typeof value === 'string' && value.trim() !== '') {
        next[key] = value;
      }
      continue;
    }

    if (key === 'ADMIN_USERNAME') {
      if (typeof value === 'string' && value.trim()) {
        next.ADMIN_USERNAME = value.trim();
      }
      continue;
    }

    if (key === 'TIMEZONE') {
      if (typeof value === 'string' && isValidTimezone(value.trim())) {
        next.TIMEZONE = value.trim();
      }
      continue;
    }

    if (key === 'NOTIFICATION_HOURS') {
      next.NOTIFICATION_HOURS = sanitizeNotificationHours(value);
      continue;
    }

    if (value !== undefined) {
      next[key] = value;
    }
  }

  // 始終保留現有會話密鑰與管理員密碼
  next.JWT_SECRET = current.JWT_SECRET;
  next.ADMIN_PASSWORD = current.ADMIN_PASSWORD;
  return next;
}

/**
 * POST /api/restore
 *
 * @param {Request} request
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 */
export async function handleImportBackup(request, env) {
  try {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ success: false, message: '請求體不是合法 JSON' }, 400);
    }

    // 兼容：body 直接是備份，或 { backup, mode, includeSecrets }
    const rawBackup = body && body.backup ? body.backup : body;
    const mode = body && body.mode === 'replace' ? 'replace' : 'merge';
    const includeSecrets = !!(body && body.includeSecrets);

    const validated = validateBackup(rawBackup);
    if (!validated.ok) {
      return json({ success: false, message: /** @type {any} */ (validated).message }, 400);
    }
    const backup = /** @type {any} */ (validated).backup;

    // 先寫訂閲/規則，再寫配置：避免配置已改但數據半殘
    const incomingSubs = backup.subscriptions.filter((s) => s && typeof s.id === 'string' && s.id);
    if (mode === 'replace' && incomingSubs.length === 0) {
      return json(
        { success: false, message: '覆蓋模式拒絕空訂閲列表（請確認備份完整或改用合併模式）' },
        400
      );
    }

    const rulesMap =
      backup.reminderRules && typeof backup.reminderRules === 'object' ? backup.reminderRules : {};

    let importedRules = 0;
    /** @type {Array<{ subId: string, rules: any[] }>} */
    const rulesToWrite = [];

    // 先在內存中規範化提醒規則並同步 legacy 提醒字段，避免逐條回寫引發大量 KV 子請求
    const subsToWrite = incomingSubs.map((sub) => {
      const { reminderRules: inlineRules, reminderRulesSummary: _rs, ...rest } = sub;
      let rules = Array.isArray(rulesMap[sub.id]) ? rulesMap[sub.id] : null;
      if (!rules && Array.isArray(inlineRules)) rules = inlineRules;
      if (rules !== null) {
        const normalized = rules.map((r) => remindersRepo.normalizeRule(r));
        rulesToWrite.push({ subId: sub.id, rules: normalized });
        importedRules += normalized.length;
        const legacy = remindersRepo.deriveLegacyFromRules(normalized);
        return {
          ...rest,
          reminderUnit: legacy.unit,
          reminderValue: legacy.value,
          reminderDays: legacy.unit === 'day' ? legacy.value : undefined,
          reminderHours: legacy.unit === 'hour' ? legacy.value : undefined
        };
      }
      return rest;
    });

    const oldIdsBeforeReplace = mode === 'replace' ? await subRepo.listIds(env) : [];
    const incomingIdSet = new Set(subsToWrite.map((s) => s.id));

    if (mode === 'replace') {
      await subRepo.replaceAll(env, subsToWrite);
    } else {
      await subRepo.saveMany(env, subsToWrite);
    }
    const importedSubs = subsToWrite.length;

    await Promise.all(
      rulesToWrite.map(({ subId, rules }) => remindersRepo.replaceForSubscription(env, subId, rules))
    );

    // 覆蓋模式在寫入新數據完成後，再清理已被移除的舊訂閲提醒規則
    if (mode === 'replace') {
      const removedIds = oldIdsBeforeReplace.filter((id) => !incomingIdSet.has(id));
      await Promise.all(removedIds.map((id) => remindersRepo.clearForSubscription(env, id)));
    }

    // 分類
    let importedCategories = 0;
    if (Array.isArray(backup.categories)) {
      const cats = [
        ...new Set(
          backup.categories
            .filter((c) => typeof c === 'string' && c.trim())
            .map((c) => c.trim())
        )
      ];
      importedCategories = cats.length;
      if (mode === 'replace') {
        await putKVJson(env, 'categories', cats.sort());
      } else {
        const existing = await getCategories(env);
        const set = new Set([...existing, ...cats]);
        await putKVJson(env, 'categories', [...set].sort());
      }
    }

    // 配置放最後
    const currentConfig = await getConfig(env);
    if (backup.config && typeof backup.config === 'object') {
      const merged = mergeConfig(currentConfig, backup.config, includeSecrets);
      await setConfig(env, merged);
    }

    return json({
      success: true,
      message: `恢復完成（模式: ${mode === 'replace' ? '覆蓋' : '合併'}）`,
      stats: {
        subscriptions: importedSubs,
        reminderRules: importedRules,
        categories: importedCategories,
        configRestored: !!backup.config,
        secretsApplied: includeSecrets
      }
    });
  } catch (error) {
    console.error('[backup] 導入失敗:', error);
    return json(
      { success: false, message: '導入失敗: ' + (error && error.message ? error.message : String(error)) },
      500
    );
  }
}
