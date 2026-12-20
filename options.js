"use strict";

const api = globalThis.browser;
const SETTINGS_KEY = "settingsV1";

const DEFAULTS = Object.freeze({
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

const $ = (id) => document.getElementById(id);

function setMessage(text, isError) {
  const el = $("message");
  el.textContent = text || "";
  el.classList.toggle("error", Boolean(isError));
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function normalize(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const maxAttempts = clampInt(src.maxAttempts, 1, 20, DEFAULTS.maxAttempts);
  const oldLayout = src.firstDelaySec === undefined;
  const firstDelaySec = clampInt(src.firstDelaySec, 30, 86400, DEFAULTS.firstDelaySec);
  const resumeGraceSec = clampInt(src.resumeGraceSec, 30, 86400, DEFAULTS.resumeGraceSec);
  const baseDelaySec = oldLayout ? DEFAULTS.baseDelaySec : clampInt(src.baseDelaySec, 30, 3600, DEFAULTS.baseDelaySec);
  const maxDelaySec = oldLayout ? DEFAULTS.maxDelaySec : Math.max(baseDelaySec, clampInt(src.maxDelaySec, 120, 86400, DEFAULTS.maxDelaySec));
  return {
    enabled: src.enabled !== false,
    maxAttempts,
    firstDelaySec,
    resumeGraceSec,
    baseDelaySec,
    maxDelaySec,
    scanOnStartup: src.scanOnStartup !== false,
    notifyOnGiveUp: src.notifyOnGiveUp !== false,
    skipUserCanceled: src.skipUserCanceled !== false
  };
}

function fillForm(settings) {
  $("enabled").checked = settings.enabled;
  $("scanOnStartup").checked = settings.scanOnStartup;
  $("skipUserCanceled").checked = settings.skipUserCanceled;
  $("notifyOnGiveUp").checked = settings.notifyOnGiveUp;
  $("maxAttempts").value = String(settings.maxAttempts);
  $("firstDelaySec").value = String(settings.firstDelaySec);
  $("resumeGraceSec").value = String(settings.resumeGraceSec);
  $("baseDelaySec").value = String(settings.baseDelaySec);
  $("maxDelaySec").value = String(settings.maxDelaySec);
  $("enabledBadge").textContent = settings.enabled ? "已启用" : "已关闭";
  $("enabledBadge").classList.toggle("off", !settings.enabled);
}

function readForm() {
  return normalize({
    enabled: $("enabled").checked,
    scanOnStartup: $("scanOnStartup").checked,
    skipUserCanceled: $("skipUserCanceled").checked,
    notifyOnGiveUp: $("notifyOnGiveUp").checked,
    maxAttempts: $("maxAttempts").value,
    firstDelaySec: $("firstDelaySec").value,
    resumeGraceSec: $("resumeGraceSec").value,
    baseDelaySec: $("baseDelaySec").value,
    maxDelaySec: $("maxDelaySec").value
  });
}

async function load() {
  try {
    const got = await api.storage.local.get(SETTINGS_KEY);
    fillForm(normalize(got && got[SETTINGS_KEY]));
  } catch (err) {
    setMessage(`读取设置失败：${err && err.message ? err.message : err}`, true);
  }
}

async function save(event) {
  event.preventDefault();
  const settings = readForm();
  const button = $("save");
  button.disabled = true;
  try {
    await api.storage.local.set({ [SETTINGS_KEY]: settings });
    fillForm(settings);
    setMessage("已保存。新的设置会从下一次重试开始生效。");
  } catch (err) {
    setMessage(`保存失败：${err && err.message ? err.message : err}`, true);
  } finally {
    button.disabled = false;
  }
}

async function reset() {
  fillForm({ ...DEFAULTS });
  await api.storage.local.set({ [SETTINGS_KEY]: { ...DEFAULTS } });
  setMessage("已恢复默认设置。");
}

async function scan() {
  const button = $("scan");
  button.disabled = true;
  setMessage("正在扫描…");
  try {
    const res = await api.runtime.sendMessage({ type: "scan" });
    if (!res || !res.ok) {
      setMessage(res && res.reason ? `扫描失败：${res.reason}` : "扫描失败", true);
    } else {
      setMessage(`发现 ${res.count} 个中断任务，新安排 ${res.scheduled} 个。`);
    }
  } catch (err) {
    setMessage(`扫描失败：${err && err.message ? err.message : err}`, true);
  } finally {
    button.disabled = false;
  }
}

$("settingsForm").addEventListener("submit", (event) => void save(event));
$("reset").addEventListener("click", () => void reset());
$("scan").addEventListener("click", () => void scan());
$("enabled").addEventListener("change", () => {
  $("enabledBadge").textContent = $("enabled").checked ? "已启用" : "已关闭";
  $("enabledBadge").classList.toggle("off", !$("enabled").checked);
});

void load();
