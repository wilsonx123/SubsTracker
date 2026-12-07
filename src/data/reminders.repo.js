// @ts-check
/**
 * 提醒規則倉庫
 *
 * 數據結構：reminder_rules:{subId} = JSON 數組，每條規則形如：
 * {
 *   id: string,                                 // UUID
 *   type: 'before_expiry' | 'on_expiry' | 'after_expiry',
 *   value: number,                              // 數值（如 7）
 *   unit: 'days' | 'hours',
 *   repeatInterval: number | null,              // 單位：小時；僅 after_expiry 用
 *   repeatUntil: 'renewed' | 'acknowledged' | 'never',
 *   isEnabled: boolean,
 *   createdAt: string                           // ISO
 * }
 *
 * 智能預設（新訂閲默認 4 條）：到期前 7/3/1 天 + 到期當天。
 *
 */

const KEY_PREFIX = 'reminder_rules:';

/**
 * @typedef {Object} ReminderRule
 * @property {string} id
 * @property {'before_expiry'|'on_expiry'|'after_expiry'} type
 * @property {number} value
 * @property {'days'|'hours'} unit
 * @property {number|null} [repeatInterval]
 * @property {'renewed'|'acknowledged'|'never'} [repeatUntil]
 * @property {boolean} isEnabled
 * @property {string} createdAt
 */

/**
 * 生成新 rule 的默認 id（UUID）。
 *
 * @returns {string}
 */
export function makeRuleId() {
  return crypto.randomUUID();
}

/**
 * 智能預設：4 條 — 到期前 7/3/1 天 + 當天。
 *
 * @returns {ReminderRule[]}
 */
export function defaultPresetRules() {
  const now = new Date().toISOString();
  return [
    { id: makeRuleId(), type: 'before_expiry', value: 7, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true, createdAt: now },
    { id: makeRuleId(), type: 'before_expiry', value: 3, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true, createdAt: now },
    { id: makeRuleId(), type: 'before_expiry', value: 1, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true, createdAt: now },
    { id: makeRuleId(), type: 'on_expiry', value: 0, unit: 'days', repeatInterval: null, repeatUntil: 'renewed', isEnabled: true, createdAt: now }
  ];
}

/**
 * 把舊的 reminderUnit/reminderValue 單點提醒轉換為 1 條等價規則。
 *
 * @param {{ reminderUnit?: string, reminderValue?: number, reminderDays?: number, reminderHours?: number }} sub
 * @returns {ReminderRule}
 */
export function legacyFieldToRule(sub) {
  const unitRaw = String(sub.reminderUnit || 'day').toLowerCase();
  const unit = unitRaw === 'hour' || unitRaw === 'hours' ? 'hours' : 'days';
  const fallback = unit === 'hours' ? sub.reminderHours : sub.reminderDays;
  const value = Number(
    sub.reminderValue !== undefined && sub.reminderValue !== null ? sub.reminderValue : fallback
  );
  // value 為非數字時回退 7；value=0 視為"到期當天"，保留
  const safeValue = Number.isFinite(value) && value >= 0 ? value : 7;
  return {
    id: makeRuleId(),
    type: safeValue === 0 ? 'on_expiry' : 'before_expiry',
    value: safeValue,
    unit,
    repeatInterval: null,
    repeatUntil: 'renewed',
    isEnabled: true,
    createdAt: new Date().toISOString()
  };
}

/**
 * 校驗並歸一化一條規則（修正非法字段，回退默認值）。
 *
 * @param {any} raw
 * @returns {ReminderRule}
 */
export function normalizeRule(raw) {
  const r = raw || {};
  const type = ['before_expiry', 'on_expiry', 'after_expiry'].includes(r.type)
    ? r.type
    : 'before_expiry';
  const unit = r.unit === 'hours' ? 'hours' : 'days';
  const rawVal = r.value === '' || r.value === null || r.value === undefined ? NaN : Number(r.value);
  const value = type === 'on_expiry' ? 0 : Number.isFinite(rawVal) && rawVal >= 0 ? Math.floor(rawVal) : 0;
  const rawInterval =
    r.repeatInterval === '' || r.repeatInterval === null || r.repeatInterval === undefined
      ? NaN
      : Number(r.repeatInterval);
  const repeatInterval =
    type === 'after_expiry' && Number.isFinite(rawInterval) && rawInterval > 0
      ? Math.floor(rawInterval)
      : null;
  const repeatUntil = ['renewed', 'acknowledged', 'never'].includes(r.repeatUntil)
    ? r.repeatUntil
    : 'renewed';
  return {
    id: typeof r.id === 'string' && r.id !== '' ? r.id : makeRuleId(),
    type,
    value,
    unit,
    repeatInterval,
    repeatUntil,
    isEnabled: r.isEnabled !== false,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : new Date().toISOString()
  };
}

/**
 * 讀取訂閲提醒規則原始狀態：
 * - key 不存在（舊版遷移前訂閲）返回 null，調用方可回退 legacyFieldToRule；
 * - key 存在但為空數組 []（用户主動清空/靜音所有規則）返回 []。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @returns {Promise<ReminderRule[] | null>}
 */
export async function listForSubscriptionRaw(env, subId) {
  const raw = await env.SUBSCRIPTIONS_KV.get(KEY_PREFIX + subId);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.map(normalizeRule);
  } catch {
    return null;
  }
}

/**
 * 讀取一個訂閲的所有提醒規則。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @returns {Promise<ReminderRule[]>}
 */
export async function listForSubscription(env, subId) {
  const list = await listForSubscriptionRaw(env, subId);
  return list || [];
}

/**
 * 整體替換某訂閲的提醒規則（CRUD 都基於此）。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @param {ReminderRule[]} rules
 */
export async function replaceForSubscription(env, subId, rules) {
  const safe = Array.isArray(rules) ? rules.map(normalizeRule) : [];
  await env.SUBSCRIPTIONS_KV.put(KEY_PREFIX + subId, JSON.stringify(safe));
}

/**
 * 添加單條規則。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @param {Partial<ReminderRule>} rule
 * @returns {Promise<ReminderRule>}
 */
export async function addRule(env, subId, rule) {
  const list = await listForSubscription(env, subId);
  const normalized = normalizeRule({ ...rule, id: rule.id || makeRuleId() });
  list.push(normalized);
  await replaceForSubscription(env, subId, list);
  return normalized;
}

/**
 * 更新單條規則。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @param {string} ruleId
 * @param {Partial<ReminderRule>} patch
 * @returns {Promise<ReminderRule|null>}
 */
export async function updateRule(env, subId, ruleId, patch) {
  const list = await listForSubscription(env, subId);
  const idx = list.findIndex((r) => r.id === ruleId);
  if (idx === -1) return null;
  list[idx] = normalizeRule({ ...list[idx], ...patch, id: ruleId });
  await replaceForSubscription(env, subId, list);
  return list[idx];
}

/**
 * 刪除單條規則。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 * @param {string} ruleId
 * @returns {Promise<boolean>}
 */
export async function deleteRule(env, subId, ruleId) {
  const list = await listForSubscription(env, subId);
  const next = list.filter((r) => r.id !== ruleId);
  if (next.length === list.length) return false;
  await replaceForSubscription(env, subId, next);
  return true;
}

/**
 * 刪除某訂閲的所有規則（訂閲被刪除時聯動清理）。
 *
 * @param {{ SUBSCRIPTIONS_KV: KVNamespace }} env
 * @param {string} subId
 */
export async function clearForSubscription(env, subId) {
  await env.SUBSCRIPTIONS_KV.delete(KEY_PREFIX + subId);
}

/**
 * 從多規則推導列表展示用的 legacy 單點字段（兼容舊 UI / 通知正文）。
 * 優先取已啓用的 before_expiry 中 value 最大的一條；否則 on_expiry；否則首條啓用規則。
 *
 * @param {ReminderRule[]} rules
 * @returns {{ unit: 'day'|'hour', value: number }}
 */
export function deriveLegacyFromRules(rules) {
  const list = Array.isArray(rules) ? rules.filter((r) => r && r.isEnabled !== false) : [];
  if (list.length === 0) return { unit: 'day', value: 7 };

  const befores = list.filter((r) => r.type === 'before_expiry');
  if (befores.length > 0) {
    const toHours = (r) => Number(r.value) * (r.unit === 'hours' ? 1 : 24);
    const sorted = [...befores].sort((a, b) => toHours(b) - toHours(a));
    const top = sorted[0];
    const unit = top.unit === 'hours' ? 'hour' : 'day';
    return { unit, value: Number.isFinite(top.value) ? top.value : 7 };
  }

  const on = list.find((r) => r.type === 'on_expiry');
  if (on) return { unit: 'day', value: 0 };

  const first = list[0];
  const unit = first.unit === 'hours' ? 'hour' : 'day';
  return { unit, value: Number.isFinite(first.value) ? first.value : 7 };
}

/**
 * 生成列表「提醒」列摘要文案（多規則）。
 *
 * @param {ReminderRule[]} rules
 * @returns {string}
 */
export function formatRulesSummary(rules) {
  const list = Array.isArray(rules) ? rules.filter((r) => r && r.isEnabled !== false) : [];
  if (list.length === 0) return '未設置提醒';

  /** @type {string[]} */
  const parts = [];
  const beforeDays = Array.from(
    new Set(
      list
        .filter((r) => r.type === 'before_expiry' && r.unit !== 'hours')
        .map((r) => r.value)
        .filter((v) => Number.isFinite(v) && v > 0)
    )
  ).sort((a, b) => b - a);
  const beforeHours = Array.from(
    new Set(
      list
        .filter((r) => r.type === 'before_expiry' && r.unit === 'hours')
        .map((r) => r.value)
        .filter((v) => Number.isFinite(v) && v > 0)
    )
  ).sort((a, b) => b - a);

  if (beforeDays.length > 0) {
    parts.push(`提前 ${beforeDays.join('/')} 天`);
  }
  if (beforeHours.length > 0) {
    parts.push(`提前 ${beforeHours.join('/')} 小時`);
  }
  if (list.some((r) => r.type === 'on_expiry' || (r.type === 'before_expiry' && r.value === 0))) {
    parts.push('到期當天');
  }
  const after = list.find((r) => r.type === 'after_expiry');
  if (after) {
    const interval = after.repeatInterval && after.repeatInterval > 0 ? after.repeatInterval : 24;
    parts.push(`到期後每 ${interval} 小時`);
  }

  return parts.length > 0 ? parts.join(' · ') : '未設置提醒';
}
