"use strict";

const api = globalThis.browser;
const $ = (id) => document.getElementById(id);

let refreshTimer = 0;

function setMessage(text, isError) {
  const el = $("message");
  el.textContent = text || "";
  el.classList.toggle("error", Boolean(isError));
}

function formatNext(ts) {
  if (!ts) return "等待中";
  const diff = Number(ts) - Date.now();
  if (!Number.isFinite(diff)) return "等待中";
  if (diff <= 0) return "即将重试";
  if (diff < 60_000) return `${Math.ceil(diff / 1000)} 秒后`;
  if (diff < 3_600_000) return `${Math.ceil(diff / 60_000)} 分钟后`;
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function statusLabel(status) {
  switch (status) {
    case "scheduled": return "等待";
    case "resuming": return "恢复中";
    case "downloading": return "下载中";
    case "paused": return "暂停";
    default: return status || "未知";
  }
}

function makeItem(entry) {
  const item = document.createElement("div");
  item.className = "item";

  const name = document.createElement("div");
  name.className = "item-name";
  name.title = entry.url || "";
  name.textContent = entry.filename || entry.url || "下载任务";
  item.appendChild(name);

  const meta = document.createElement("div");
  meta.className = "item-meta";
  const left = document.createElement("span");
  left.textContent = `${statusLabel(entry.status)} · 已重试 ${entry.attempts || 0} 次`;
  const right = document.createElement("span");
  right.textContent = formatNext(entry.nextAt);
  meta.append(left, right);
  item.appendChild(meta);

  if (entry.lastError) {
    const err = document.createElement("div");
    err.className = "item-error";
    err.textContent = entry.lastError;
    err.title = entry.lastError;
    item.appendChild(err);
  }

  return item;
}

async function render() {
  try {
    const res = await api.runtime.sendMessage({ type: "getStatus" });
    if (!res || !res.ok) throw new Error("后台没有返回状态");

    const dot = $("statusDot");
    dot.classList.toggle("on", Boolean(res.enabled));
    dot.classList.toggle("off", !res.enabled);

    const stats = res.stats || {};
    $("statScheduled").textContent = String(res.active ? res.active.length : 0);
    $("statRetries").textContent = String(stats.retries || 0);
    $("statSucceeded").textContent = String(stats.succeeded || 0);
    $("statFailed").textContent = String(stats.failed || 0);
    $("activeCount").textContent = String(res.active ? res.active.length : 0);

    const list = $("activeList");
    list.replaceChildren();
    if (!res.active || res.active.length === 0) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = res.enabled ? "暂无失败任务" : "自动重试已关闭";
      list.appendChild(empty);
    } else {
      for (const entry of res.active) list.appendChild(makeItem(entry));
    }

    if (!res.enabled) setMessage("自动重试已关闭，可在设置中开启。", true);
  } catch (err) {
    setMessage(`读取状态失败：${err && err.message ? err.message : err}`, true);
  }
}

async function scanNow() {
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
    await render();
  } catch (err) {
    setMessage(`扫描失败：${err && err.message ? err.message : err}`, true);
  } finally {
    button.disabled = false;
  }
}

async function resetFailed() {
  const button = $("resetFailed");
  button.disabled = true;
  setMessage("正在重置…");
  try {
    const res = await api.runtime.sendMessage({ type: "resetFailed" });
    if (!res || !res.ok) {
      setMessage("重置失败", true);
    } else {
      setMessage(`已重新排队 ${res.count || 0} 个任务。`);
    }
    await render();
  } catch (err) {
    setMessage(`重置失败：${err && err.message ? err.message : err}`, true);
  } finally {
    button.disabled = false;
  }
}

async function retryAll() {
  const button = $("retryAll");
  button.disabled = true;
  setMessage("正在立即重试…");
  try {
    const res = await api.runtime.sendMessage({ type: "retryAll" });
    if (!res || !res.ok) {
      setMessage("立即重试失败", true);
    } else {
      setMessage(`已提前重试 ${res.count || 0} 个任务。`);
    }
    await render();
  } catch (err) {
    setMessage(`立即重试失败：${err && err.message ? err.message : err}`, true);
  } finally {
    button.disabled = false;
  }
}

function openOptions() {
  void api.runtime.openOptionsPage();
}

$("scan").addEventListener("click", () => void scanNow());
$("retryAll").addEventListener("click", () => void retryAll());
$("resetFailed").addEventListener("click", () => void resetFailed());
$("openOptions").addEventListener("click", openOptions);
$("openOptions2").addEventListener("click", openOptions);

void render();
refreshTimer = window.setInterval(() => void render(), 5000);
window.addEventListener("unload", () => window.clearInterval(refreshTimer));
