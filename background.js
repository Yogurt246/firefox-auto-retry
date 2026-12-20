"use strict";

/*
 * 自动重试下载 — Firefox 扩展后台脚本
 *
 * 逻辑：
 *   1. 监听 downloads.onChanged，发现 interrupted 时安排重试。
 *   2. 优先 downloads.resume()（服务器支持断点续传时最省事）。
 *   3. resume 不可用或失败后，删除旧记录/文件，用原 URL 重新 download。
 *   4. 每个任务独立退避：baseDelay * 2^(attempts-1)，上限 maxDelay。
 *   5. 用 alarms 持久化计划，浏览器重启/后台页休眠后仍会继续。
 */

const STATE_KEY = "retryStateV1";
const SETTINGS_KEY = "settingsV1";
const ALARM_PREFIX = "retry:";
const WATCHDOG_ALARM = "retry-watchdog";
const MAX_ITEMS = 200;

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  maxAttempts: 5,
  firstDelaySec: 60,
  resumeGraceSec: 60,
  baseDelaySec: 60,
  maxDelaySec: 900,
  scanOnStartup: true,
  notifyOnGiveUp: true,
  skipUserCanceled: true
});

const SKIP_ERRORS = new Set(["USER_CANCELED", "FILE_CANCELED"]);

let settings = { ...DEFAULT_SETTINGS };
let state = emptyState();
let ready = null;
let mutationChain = Promise.resolve();

function emptyState() {
  return {
    version: 1,
    layoutVersion: 3,
    items: {},
    stats: {
      scans: 0,
      scheduled: 0,
      retries: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      lastScanAt: 0,
      lastScanCount: 0,
      lastError: ""
    }
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  // 旧版设置没有 firstDelaySec/resumeGraceSec；升级时把旧的 60s 快速重试
  // 一并迁移到新的 5 分钟节奏，避免升级后仍然猛冲。
  const oldLayout = src.firstDelaySec === undefined;
  return {
    enabled: src.enabled !== false,
    maxAttempts: clampInt(src.maxAttempts, 1, 20, DEFAULT_SETTINGS.maxAttempts),
    firstDelaySec: clampInt(src.firstDelaySec, 30, 86400, DEFAULT_SETTINGS.firstDelaySec),
    resumeGraceSec: clampInt(src.resumeGraceSec, 30, 86400, DEFAULT_SETTINGS.resumeGraceSec),
    baseDelaySec: oldLayout ? DEFAULT_SETTINGS.baseDelaySec : clampInt(src.baseDelaySec, 30, 3600, DEFAULT_SETTINGS.baseDelaySec),
    maxDelaySec: oldLayout ? DEFAULT_SETTINGS.maxDelaySec : clampInt(src.maxDelaySec, 120, 86400, DEFAULT_SETTINGS.maxDelaySec),
    scanOnStartup: src.scanOnStartup !== false,
    notifyOnGiveUp: src.notifyOnGiveUp !== false,
    skipUserCanceled: src.skipUserCanceled !== false
  };
}

function basename(path) {
  if (!path) return "";
  const parts = String(path).split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

function safeFilename(name) {
  return basename(name);
}

// Firefox 的 downloads.erase 接受 downloadId（整数）；
// 部分 Chromium 兼容实现接受 DownloadQuery 对象。两种都兼容。
async function eraseDownload(id) {
  try {
    await browser.downloads.erase(id);
  } catch (err) {
    try {
      await browser.downloads.erase({ id });
    } catch (err2) {
      /* 记录可能已被 Firefox 清理 */
    }
  }
}

function keyFor(url, filename, referrer) {
  const raw = `${url || ""}\n${filename || ""}\n${referrer || ""}`;
  let h = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function delayMs(attempts) {
  const base = Math.max(60, settings.baseDelaySec);
  const max = Math.max(base, settings.maxDelaySec);
  // attempts 是“已经尝试过几次”：第一次失败后等 5 分钟，之后 10/20/40/60。
  const factor = Math.pow(2, Math.max(0, Math.min(10, (Number(attempts) || 0) - 1)));
  // ±20% 抖动，避免一批任务在同一秒一起冲击站点。
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(Math.min(max, base * factor) * 1000 * jitter);
}

function firstDelayMs() {
  const base = Math.max(60, settings.firstDelaySec);
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(base * 1000 * jitter);
}

async function loadSettings() {
  try {
    const got = await browser.storage.local.get(SETTINGS_KEY);
    settings = normalizeSettings(got && got[SETTINGS_KEY]);
  } catch (err) {
    console.error("[auto-retry] load settings failed", err);
    settings = { ...DEFAULT_SETTINGS };
  }
}

async function loadState() {
  try {
    const got = await browser.storage.local.get(STATE_KEY);
    const saved = got && got[STATE_KEY];
    if (saved && typeof saved === "object" && saved.items && typeof saved.items === "object") {
      state = {
        version: 1,
        layoutVersion: Number(saved.layoutVersion) || 0,
        items: {},
        stats: { ...emptyState().stats, ...(saved.stats || {}) }
      };
      for (const [key, item] of Object.entries(saved.items)) {
        if (!item || typeof item !== "object") continue;
        if (!item.url || typeof item.downloadId !== "number") continue;
        state.items[key] = {
          key,
          url: String(item.url),
          filename: String(item.filename || ""),
          downloadId: item.downloadId,
          attempts: clampInt(item.attempts, 0, 100, 0),
          resumeTried: Boolean(item.resumeTried),
          status: String(item.status || "scheduled"),
          nextAt: Number(item.nextAt) || 0,
          lastError: String(item.lastError || ""),
          lastAttemptAt: Number(item.lastAttemptAt) || 0,
          createdAt: Number(item.createdAt) || Date.now(),
          updatedAt: Number(item.updatedAt) || Date.now(),
          completedAt: Number(item.completedAt) || 0,
          notified: Boolean(item.notified),
          source: String(item.source || "")
        };
      }
    }
  } catch (err) {
    console.error("[auto-retry] load state failed", err);
    state = emptyState();
  }
}

async function persistState() {
  try {
    await browser.storage.local.set({ [STATE_KEY]: state });
  } catch (err) {
    console.error("[auto-retry] persist state failed", err);
  }
}

function mutate(fn) {
  const run = mutationChain.then(fn, fn);
  mutationChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function setAlarm(name, when) {
  try {
    const result = browser.alarms.create(name, { when: Math.max(Number(when) || 0, Date.now() + 1000) });
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch (err) {
    console.error("[auto-retry] alarm create failed", name, err);
  }
}

async function clearAlarm(name) {
  try {
    await browser.alarms.clear(name);
  } catch (err) {
    /* ignore */
  }
}

function setRetryAlarm(st, when) {
  setAlarm(ALARM_PREFIX + st.key, when);
}

function findByDownloadId(id) {
  for (const st of Object.values(state.items)) {
    if (st.downloadId === id) return st;
  }
  return null;
}

function pruneLocked() {
  const entries = Object.values(state.items);
  if (entries.length <= MAX_ITEMS) return;
  entries.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
  for (const st of entries) {
    if (entries.length <= MAX_ITEMS) break;
    if (!["done", "gaveUp", "canceled"].includes(st.status)) continue;
    delete state.items[st.key];
  }
}

function markGaveUpLocked(st) {
  st.status = "gaveUp";
  st.nextAt = 0;
  st.updatedAt = Date.now();
  state.stats.failed += 1;
  void clearAlarm(ALARM_PREFIX + st.key);
  void notifyGiveUp(st);
}

async function markSuccessLocked(st) {
  if (st.status === "done") return;
  st.status = "done";
  st.completedAt = Date.now();
  st.nextAt = 0;
  st.updatedAt = Date.now();
  state.stats.succeeded += 1;
  await clearAlarm(ALARM_PREFIX + st.key);
  await persistState();
}

function shouldSkipItem(item) {
  return Boolean(settings.skipUserCanceled && item && SKIP_ERRORS.has(item.error));
}

function scheduleFailedLocked(st, item) {
  if (!st) return false;
  if (item) st.lastError = String(item.error || st.lastError || "");
  st.updatedAt = Date.now();
  if (st.attempts >= settings.maxAttempts) {
    markGaveUpLocked(st);
    return false;
  }
  st.status = "scheduled";
  const wait = st.attempts > 0 ? delayMs(st.attempts) : firstDelayMs();
  st.nextAt = Date.now() + wait;
  setRetryAlarm(st, st.nextAt);
  return true;
}

function enqueueLocked(item, source) {
  if (!settings.enabled || !item || typeof item.id !== "number") return false;

  const filename = basename(item.filename);
  const key = keyFor(item.url, filename, item.referrer);
  let st = state.items[key];

  if (shouldSkipItem(item)) {
    if (st) {
      st.status = "canceled";
      st.nextAt = 0;
      st.updatedAt = Date.now();
      void clearAlarm(ALARM_PREFIX + st.key);
    }
    state.stats.skipped += 1;
    return false;
  }

  if (st) {
    if (["gaveUp", "done", "canceled"].includes(st.status)) return false;
    // 同一条下载刚刚失败：进入下一次退避，不能当成“已在队列”直接忽略，
    // 也不能让 drainDue 把它当僵尸立刻重试。
    if (["downloading", "resuming"].includes(st.status)) {
      st.downloadId = item.id;
      return scheduleFailedLocked(st, item);
    }
    if (st.status === "scheduled") {
      st.downloadId = item.id;
      st.lastError = String(item.error || st.lastError || "");
      return false;
    }
  }

  if (!st || ["done", "canceled", "gaveUp"].includes(st.status)) {
    st = {
      key,
      url: String(item.url || ""),
      filename,
      referrer: String(item.referrer || ""),
      downloadId: item.id,
      attempts: 0,
      resumeTried: false,
      status: "scheduled",
      nextAt: 0,
      lastError: "",
      lastAttemptAt: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: 0,
      notified: false,
      source: source || "event"
    };
  } else {
    st.url = String(item.url || st.url);
    st.filename = filename || st.filename;
    st.referrer = String(item.referrer || st.referrer || "");
    st.downloadId = item.id;
  }

  st.lastError = String(item.error || st.lastError || "");
  st.source = source || st.source || "event";
  st.updatedAt = Date.now();

  if (st.attempts >= settings.maxAttempts) {
    state.items[key] = st;
    markGaveUpLocked(st);
    return false;
  }

  st.status = "scheduled";
  // 首次发现失败任务先等一段时间再试；后续失败按指数退避。
  st.nextAt = Date.now() + (st.attempts > 0 ? delayMs(st.attempts) : firstDelayMs());
  state.items[key] = st;
  state.stats.scheduled += 1;
  pruneLocked();
  setRetryAlarm(st, st.nextAt);
  return true;
}

async function scheduleNextLocked(st) {
  if (st.attempts >= settings.maxAttempts) {
    markGaveUpLocked(st);
    await persistState();
    return;
  }
  st.status = "scheduled";
  st.nextAt = Date.now() + delayMs(st.attempts);
  st.updatedAt = Date.now();
  await persistState();
  setRetryAlarm(st, st.nextAt);
}

async function redownloadLocked(st, item) {
  if (!st.url) {
    st.lastError = "没有可重试的 URL";
    await scheduleNextLocked(st);
    return;
  }

  const filename = safeFilename(st.filename || (item ? item.filename : ""));
  const oldId = item ? item.id : st.downloadId;

  // 不要先删除旧记录/旧文件：先启动新下载，成功后再清理旧记录。
  // 这样旧任务不会在失败后从列表里消失，也避免 partial 文件被提前删掉。
  const options = {
    url: st.url,
    saveAs: false,
    conflictAction: "overwrite"
  };
  if (filename) options.filename = filename;
  // 很多图站/视频站有防盗链：没有 Referer 会直接 TLS/网络失败，
  // 原始下载项里保存了 referrer，重下时必须带上。
  if (st.referrer && /^https?:/i.test(st.referrer)) {
    options.headers = [{ name: "Referer", value: st.referrer }];
  }

  try {
    const newId = await browser.downloads.download(options);
    if (typeof newId !== "number") throw new Error("downloads.download 没有返回 id");
    st.downloadId = newId;
    st.status = "downloading";
    st.nextAt = 0;
    st.resumeTried = false;
    st.updatedAt = Date.now();
    await clearAlarm(ALARM_PREFIX + st.key);
    await persistState();
    if (oldId !== undefined && oldId !== null && oldId !== newId) {
      // 不能在新下载启动后 removeFile(oldId)：重试通常沿用同一个文件名，
      // 旧记录的路径就是新下载正在写的路径，删旧文件会把新文件一起删掉。
      // 只清掉旧下载记录，让新下载继续覆盖旧文件。
      try {
        await eraseDownload(oldId);
      } catch (err) {
        /* 旧记录可能已经不存在 */
      }
    }
  } catch (err) {
    st.lastError = String((err && err.message) || err);
    st.updatedAt = Date.now();
    await scheduleNextLocked(st);
  }
}


// 查找同一 URL / 同一文件名的已完成或正在下载记录，避免重复下载。
// 只把 complete / in_progress 视为“已有”，旧 interrupted 记录不算。
async function findDuplicateLocked(st) {
  if (!st || !st.url) return null;
  let all = [];
  try {
    all = await browser.downloads.search({});
  } catch (err) {
    return null;
  }
  const name = basename(st.filename || "").toLowerCase();
  const referrer = String(st.referrer || "");
  for (const item of all) {
    if (!item || item.id === st.downloadId) continue;
    if (!["complete", "in_progress"].includes(item.state)) continue;
    const sameUrl = Boolean(st.url && item.url && item.url === st.url);
    // 只按文件名判重太危险：不同站点都叫 video.mp4。必须同站点才认。
    const sameName = Boolean(
      name &&
      referrer &&
      item.referrer &&
      item.referrer === referrer &&
      basename(item.filename || "").toLowerCase() === name
    );
    if (sameUrl || sameName) return item;
  }
  return null;
}

async function handleRetryLocked(key) {
  const st = state.items[key];
  if (!st) return { ok: false, reason: "missing" };
  if (!settings.enabled) {
    st.status = "paused";
    await persistState();
    return { ok: false, reason: "disabled" };
  }
  if (["gaveUp", "done", "canceled"].includes(st.status)) {
    return { ok: false, reason: st.status };
  }
  // 已经有同一 URL/文件名的完成或进行中记录时，直接复用/结束，绝不重复下载。
  const duplicate = await findDuplicateLocked(st);
  if (duplicate) {
    if (duplicate.state === "complete") {
      st.downloadId = duplicate.id;
      await markSuccessLocked(st);
      return { ok: true, action: "duplicate-complete" };
    }
    st.downloadId = duplicate.id;
    st.status = "downloading";
    st.nextAt = 0;
    st.updatedAt = Date.now();
    await persistState();
    return { ok: true, action: "duplicate-active" };
  }

  if (st.attempts >= settings.maxAttempts) {
    markGaveUpLocked(st);
    await persistState();
    return { ok: false, reason: "max-attempts" };
  }

  let item = null;
  try {
    const found = await browser.downloads.search({ id: st.downloadId });
    item = found && found[0] ? found[0] : null;
  } catch (err) {
    st.lastError = String((err && err.message) || err);
  }

  if (item && item.state === "complete") {
    await markSuccessLocked(st);
    return { ok: true, action: "already-complete" };
  }
  if (item && item.state === "in_progress") {
    st.status = "downloading";
    st.nextAt = 0;
    st.updatedAt = Date.now();
    await persistState();
    return { ok: true, action: "already-running" };
  }
  // paused 也可能是“用户暂停”或“失败后暂停”，不要直接放弃：
  // 支持续传就 resume，否则走重新下载。
  if (item && item.state !== "interrupted" && item.state !== "paused") {
    st.lastError = String(item.error || st.lastError || "");
    await scheduleNextLocked(st);
    return { ok: false, reason: "unexpected-state" };
  }

  st.attempts += 1;
  st.lastAttemptAt = Date.now();
  st.lastError = String((item && item.error) || st.lastError || "");
  st.updatedAt = Date.now();
  state.stats.retries += 1;

  if (item && shouldSkipItem(item)) {
    st.status = "canceled";
    st.nextAt = 0;
    state.stats.skipped += 1;
    await clearAlarm(ALARM_PREFIX + st.key);
    await persistState();
    return { ok: false, reason: "user-canceled" };
  }

  // 第一次优先尝试断点续传；失败/无进展则下一轮重新下载。
  if (item && item.canResume === true && !st.resumeTried && /^https?:/i.test(st.url)) {
    st.resumeTried = true;
    st.status = "resuming";
    st.nextAt = Date.now() + settings.resumeGraceSec * 1000;
    await persistState();
    try {
      await browser.downloads.resume(item.id);
      setRetryAlarm(st, st.nextAt);
      return { ok: true, action: "resume" };
    } catch (err) {
      st.lastError = String((err && err.message) || err);
      st.updatedAt = Date.now();
      // fall through to redownload
    }
  }

  await redownloadLocked(st, item);
  return { ok: true, action: "redownload" };
}

async function scanInterrupted(source) {
  if (!settings.enabled) return { ok: false, reason: "disabled", count: 0, scheduled: 0 };

  let items = [];
  try {
    // Firefox 对 state:"interrupted" 的过滤在部分版本/旧记录上会返回 0；
    // 先取全部，再本地过滤，避免“明明有失败任务却扫描不到”。
    const all = await browser.downloads.search({});
    items = all.filter((item) => item && item.state === "interrupted");
  } catch (err) {
    state.stats.lastError = String((err && err.message) || err);
    await persistState();
    return { ok: false, reason: "search-failed", count: 0, scheduled: 0 };
  }

  return mutate(async () => {
    let scheduled = 0;
    for (const item of items) {
      if (shouldSkipItem(item)) {
        const key = keyFor(item.url, basename(item.filename), item.referrer);
        const st = state.items[key];
        if (st) {
          st.status = "canceled";
          st.nextAt = 0;
          st.updatedAt = Date.now();
          void clearAlarm(ALARM_PREFIX + st.key);
        }
        state.stats.skipped += 1;
        continue;
      }
      if (enqueueLocked(item, source)) scheduled += 1;
    }
    state.stats.scans += 1;
    state.stats.lastScanAt = Date.now();
    state.stats.lastScanCount = items.length;
    await persistState();
    return { ok: true, count: items.length, scheduled };
  });
}

async function drainDue() {
  // 浏览器重启/记录被清理后，状态可能停在 downloading/resuming，但对应
  // downloads 记录已经不存在；这种僵尸状态必须重新排队，否则永远不会重试。
  let changed = false;
  for (const st of Object.values(state.items)) {
    if (!["downloading", "resuming"].includes(st.status)) continue;
    try {
      const found = await browser.downloads.search({ id: st.downloadId });
      if (!found.length) {
        st.status = "scheduled";
        st.nextAt = Date.now();
        st.lastError = st.lastError || "下载记录已失效，重新排队";
        st.updatedAt = Date.now();
        setRetryAlarm(st, st.nextAt);
        changed = true;
      } else if (found[0].state === "interrupted") {
        // 记录还在但已中断：这是刚失败，不是僵尸；必须走退避。
        st.status = "scheduled";
        st.nextAt = Date.now() + (st.attempts > 0 ? delayMs(st.attempts) : firstDelayMs());
        st.lastError = String(found[0].error || st.lastError || "");
        st.updatedAt = Date.now();
        setRetryAlarm(st, st.nextAt);
        changed = true;
      } else if (found[0].state === "complete") {
        await markSuccessLocked(st);
      } else if (found[0].state === "paused") {
        // 用户主动暂停的任务不要自动续传，也不要卡在 downloading 僵尸状态。
        st.status = "paused";
        st.nextAt = 0;
        st.updatedAt = Date.now();
        void clearAlarm(ALARM_PREFIX + st.key);
        changed = true;
      }
    } catch (err) {
      st.status = "scheduled";
      st.nextAt = Date.now();
      st.updatedAt = Date.now();
      setRetryAlarm(st, st.nextAt);
      changed = true;
    }
  }
  if (changed) await persistState();

  const now = Date.now();
  const due = Object.values(state.items)
    .filter((st) => ["scheduled", "resuming"].includes(st.status) && (st.nextAt || 0) <= now + 1500)
    .sort((a, b) => (a.nextAt || 0) - (b.nextAt || 0))
    .slice(0, 1);
  for (const st of due) {
    try {
      await mutate(() => handleRetryLocked(st.key));
    } catch (err) {
      console.error("[auto-retry] drain failed", st.key, err);
    }
  }
}

async function resetFailedLocked() {
  let count = 0;
  const now = Date.now();
  for (const st of Object.values(state.items)) {
    if (!["gaveUp", "paused"].includes(st.status)) continue;
    st.attempts = 0;
    st.resumeTried = false;
    st.notified = false;
    st.status = "scheduled";
    st.nextAt = now + firstDelayMs();
    st.lastError = "";
    st.updatedAt = now;
    setRetryAlarm(st, st.nextAt);
    count += 1;
  }
  if (count) await persistState();
  return { ok: true, count };
}

// 用户手动“立即重试”：把等待中/已放弃/暂停的任务全部提前到现在。
// 仍然走同一条 handleRetryLocked 流程，只是不再等退避时间。
async function retryAllLocked() {
  let count = 0;
  const now = Date.now();
  for (const st of Object.values(state.items)) {
    if (!["scheduled", "gaveUp", "paused"].includes(st.status)) continue;
    st.attempts = 0;
    st.resumeTried = false;
    st.notified = false;
    st.status = "scheduled";
    st.nextAt = now;
    st.lastError = "";
    st.updatedAt = now;
    setRetryAlarm(st, now + 1000);
    count += 1;
  }
  if (count) await persistState();
  if (count) setTimeout(() => void drainDue().catch(() => {}), 1200);
  return { ok: true, count };
}

async function retryNowLocked(key) {
  const st = state.items[key];
  if (!st) return { ok: false, reason: "missing" };
  if (["downloading", "resuming"].includes(st.status)) {
    return { ok: false, reason: "in-progress" };
  }
  st.attempts = 0;
  st.resumeTried = false;
  st.notified = false;
  st.status = "scheduled";
  st.nextAt = Date.now();
  st.updatedAt = Date.now();
  await persistState();
  setRetryAlarm(st, Date.now() + 1000);
  return { ok: true };
}

function getStatus() {
  const active = Object.values(state.items)
    .filter((st) => ["scheduled", "resuming", "downloading", "paused"].includes(st.status))
    .sort((a, b) => (a.nextAt || Number.MAX_SAFE_INTEGER) - (b.nextAt || Number.MAX_SAFE_INTEGER))
    .slice(0, 25)
    .map((st) => ({
      key: st.key,
      url: st.url,
      filename: st.filename,
      status: st.status,
      attempts: st.attempts,
      nextAt: st.nextAt,
      lastError: st.lastError
    }));

  return {
    ok: true,
    enabled: settings.enabled,
    stats: { ...state.stats },
    active,
    settings: { ...settings }
  };
}

async function notifyGiveUp(st) {
  if (!settings.notifyOnGiveUp || st.notified) return;
  st.notified = true;
  try {
    await browser.notifications.create(`auto-retry-giveup:${st.key}`, {
      type: "basic",
      title: "下载重试失败",
      message: `${st.filename || "下载任务"} 已重试 ${st.attempts} 次，仍未成功。`,
      iconUrl: browser.runtime.getURL("icons/icon-96.png")
    });
  } catch (err) {
    console.error("[auto-retry] notification failed", err);
  }
}

async function rescheduleAll() {
  const now = Date.now();
  for (const st of Object.values(state.items)) {
    if (!["scheduled", "resuming"].includes(st.status)) continue;
    let minDelay;
    if (st.status === "resuming") {
      minDelay = settings.resumeGraceSec * 1000;
    } else if (!st.attempts) {
      minDelay = firstDelayMs();
    } else {
      minDelay = delayMs(st.attempts);
    }
    // 旧版本可能把 nextAt 排得很近；升级后统一推到新的等待窗口。
    if (!st.nextAt || st.nextAt < now + minDelay) st.nextAt = now + minDelay;
    setRetryAlarm(st, st.nextAt);
  }
  await persistState();
}

async function ensureAlarms() {
  // 浏览器重启后 alarms 不保证还在；layoutVersion=2 时 boot 不会 rescheduleAll，
  // 必须按已有 nextAt 把每个等待中的任务重新挂上 alarm。
  const now = Date.now();
  let changed = false;
  for (const st of Object.values(state.items)) {
    if (!["scheduled", "resuming"].includes(st.status)) continue;
    if (!st.nextAt) {
      st.nextAt = now + (st.attempts > 0 ? delayMs(st.attempts) : firstDelayMs());
      changed = true;
    }
    setRetryAlarm(st, st.nextAt);
  }
  if (changed) await persistState();
}

function boot() {
  if (ready) return ready;
  ready = (async () => {
    try {
      await Promise.all([loadSettings(), loadState()]);
      // 周期唤醒 watchdog：后台页被休眠后，一次性 alarm 可能不再唤醒它。
      try {
        await browser.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 1 });
      } catch (err) {
        console.error("[auto-retry] watchdog alarm failed", err);
      }
      // 只在首次升级时迁移一次等待窗口；不能在每次后台唤醒/启动时都调用，
      // 否则会把已经到期的任务不断推到未来，看起来永远不重试。
      if (state.layoutVersion < 3) {
        const now = Date.now();
        let revived = 0;
        for (const st of Object.values(state.items)) {
          if (st.status !== "gaveUp") continue;
          st.attempts = 0;
          st.resumeTried = false;
          st.notified = false;
          st.status = "scheduled";
          st.nextAt = now + firstDelayMs();
          st.lastError = "";
          st.updatedAt = now;
          revived += 1;
        }
        if (revived) console.info("[auto-retry] revived abandoned tasks", revived);
        await rescheduleAll();
        state.layoutVersion = 3;
        await persistState();
      }
      await ensureAlarms();
      if (settings.scanOnStartup) await scanInterrupted("startup");
      // 不依赖 alarms 也能推进：启动时立即处理已到期任务。
      await drainDue();
      // alarms 偶尔不触发时，后台存活期间用轮询兜底。
      if (!boot._poll && typeof setInterval === "function") {
        boot._poll = setInterval(() => {
          void boot().then(drainDue).catch(() => {});
        }, 15_000);
      }
    } catch (err) {
      console.error("[auto-retry] boot failed", err);
      state.stats.lastError = String((err && err.message) || err);
    }
  })();
  return ready;
}

void boot();

browser.downloads.onChanged.addListener((delta) => {
  void boot().then(async () => {
    if (!delta || typeof delta.id !== "number") return;
    const stateName = delta.state && delta.state.current;
    const errorName = delta.error && delta.error.current;

    if (stateName === "complete") {
      await mutate(async () => {
        const st = findByDownloadId(delta.id);
        if (st) await markSuccessLocked(st);
      });
      return;
    }

    if (stateName === "in_progress") {
      await mutate(async () => {
        const st = findByDownloadId(delta.id);
        if (st && st.status !== "done") {
          st.status = "downloading";
          st.nextAt = 0;
          st.updatedAt = Date.now();
          await clearAlarm(ALARM_PREFIX + st.key);
          await persistState();
        }
      });
      return;
    }

    if (stateName === "interrupted" || errorName) {
      try {
        const found = await browser.downloads.search({ id: delta.id });
        const item = found && found[0] ? found[0] : null;
        if (!item) return;
        await mutate(async () => {
          enqueueLocked(item, "onChanged");
          await persistState();
        });
      } catch (err) {
        console.error("[auto-retry] handle change failed", err);
      }
    }
  });
});

browser.alarms.onAlarm.addListener((alarm) => {
  if (!alarm || typeof alarm.name !== "string") return;
  if (alarm.name === WATCHDOG_ALARM) {
    // 除了推进已到期任务，还要周期性全量扫描一次；
    // 否则启动扫描之后才存在的旧失败任务永远不会再被发现。
    void boot()
      .then(async () => {
        await scanInterrupted("watchdog");
        await drainDue();
      })
      .catch((err) => console.error("[auto-retry] watchdog failed", err));
    return;
  }
  if (!alarm.name.startsWith(ALARM_PREFIX)) return;
  const key = alarm.name.slice(ALARM_PREFIX.length);
  void boot()
    .then(() => mutate(() => handleRetryLocked(key)))
    .catch((err) => console.error("[auto-retry] alarm retry failed", err));
});

browser.runtime.onMessage.addListener((message) => {
  if (!message || typeof message.type !== "string") return undefined;
  if (message.type === "getStatus") return boot().then(getStatus);
  if (message.type === "scan") {
    return boot()
      .then(() => scanInterrupted("popup"))
      .then(async (result) => {
        await drainDue();
        return result;
      });
  }
  if (message.type === "retryNow") {
    return boot().then(() => mutate(() => retryNowLocked(String(message.key || ""))));
  }
  if (message.type === "resetFailed") {
    return boot().then(() => mutate(resetFailedLocked));
  }
  if (message.type === "retryAll") {
    return boot().then(() => mutate(retryAllLocked));
  }
  if (message.type === "openOptions") {
    return browser.runtime.openOptionsPage().then(() => ({ ok: true }));
  }
  return undefined;
});

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[SETTINGS_KEY]) return;
  settings = normalizeSettings(changes[SETTINGS_KEY].newValue);
  if (ready) void rescheduleAll();
});

browser.notifications.onClicked.addListener((notificationId) => {
  if (typeof notificationId === "string" && notificationId.startsWith("auto-retry-giveup:")) {
    void browser.tabs.create({ url: "about:downloads" });
  }
});
