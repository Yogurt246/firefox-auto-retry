"use strict";

/*
 * 用 Node 的 vm 模拟 Firefox WebExtension API，验证 background.js：
 *   - 启动扫描中断任务
 *   - 无断点续传时删除旧记录并重新下载
 *   - 下载中/完成事件清理状态
 *   - 断点续传一次后回退到重新下载
 *   - 用户取消不重试
 *   - 达到最大次数后通知
 *
 * 运行：node tests/mock_test.js
 */

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const code = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

const storageData = {};
const items = new Map();
const alarms = new Map();
const calls = {
  download: [],
  removeFile: [],
  erase: [],
  resume: [],
  notifications: [],
  tabs: [],
  alarms: []
};

let nextId = 100;
const listeners = {
  downloadChanged: null,
  alarm: null,
  message: null,
  storageChanged: null,
  notificationClicked: null
};

function makeItem(overrides) {
  return {
    id: 0,
    url: "https://example.test/file.bin",
    filename: "C:\\Users\\test\\Downloads\\file.bin",
    referrer: "",
    state: "interrupted",
    error: "NETWORK_FAILED",
    canResume: false,
    ...overrides
  };
}

const browser = {
  downloads: {
    onChanged: {
      addListener(fn) { listeners.downloadChanged = fn; }
    },
    async search(query) {
      if (!query) return [...items.values()];
      if (Object.prototype.hasOwnProperty.call(query, "id")) {
        const item = items.get(query.id);
        return item ? [item] : [];
      }
      if (query.state) return [...items.values()].filter((item) => item.state === query.state);
      return [...items.values()];
    },
    async download(options) {
      calls.download.push({ ...options });
      if (options.url.includes("fail.test")) throw new Error("mock download rejected");
      const id = nextId++;
      const filename = options.filename
        ? `C:\\Users\\test\\Downloads\\${options.filename}`
        : `C:\\Users\\test\\Downloads\\file-${id}.bin`;
      items.set(id, makeItem({
        id,
        url: options.url,
        filename,
        state: "in_progress",
        error: undefined,
        canResume: true
      }));
      return id;
    },
    async removeFile(id) {
      calls.removeFile.push(id);
    },
    async erase(arg) {
      const id = typeof arg === "object" ? arg.id : arg;
      calls.erase.push(id);
      items.delete(id);
    },
    async resume(id) {
      calls.resume.push(id);
    }
  },
  storage: {
    local: {
      async get(key) {
        if (typeof key === "string") return { [key]: storageData[key] };
        return { ...storageData };
      },
      async set(values) {
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
          changes[key] = { oldValue: storageData[key], newValue: value };
          storageData[key] = value;
        }
        if (listeners.storageChanged) listeners.storageChanged(changes, "local");
      }
    },
    onChanged: {
      addListener(fn) { listeners.storageChanged = fn; }
    }
  },
  alarms: {
    create(name, info) {
      calls.alarms.push({ name, when: info && info.when });
      alarms.set(name, info && info.when);
    },
    async clear(name) {
      alarms.delete(name);
      return true;
    },
    onAlarm: {
      addListener(fn) { listeners.alarm = fn; }
    }
  },
  notifications: {
    async create(id, options) {
      calls.notifications.push({ id, ...options });
      return id;
    },
    onClicked: {
      addListener(fn) { listeners.notificationClicked = fn; }
    }
  },
  runtime: {
    onMessage: {
      addListener(fn) { listeners.message = fn; }
    },
    async getURL(p) { return `moz-extension://test/${p}`; },
    async openOptionsPage() {}
  },
  tabs: {
    async create(options) { calls.tabs.push(options); }
  }
};

const context = {
  browser,
  console: {
    log() {},
    warn() {},
    error(...args) { console.error("[background]", ...args); }
  },
  setTimeout,
  clearTimeout,
  Date,
  Math,
  Promise,
  Object,
  Array,
  String,
  Number,
  Boolean,
  Set,
  JSON,
  RegExp,
  Error
};

vm.runInNewContext(code, context, { filename: "background.js" });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeout = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return;
    await sleep(20);
  }
  throw new Error("waitFor timeout");
}

async function status() {
  assert.ok(listeners.message, "onMessage listener registered");
  return listeners.message({ type: "getStatus" });
}

async function emitChanged(delta) {
  assert.ok(listeners.downloadChanged, "downloads.onChanged listener registered");
  listeners.downloadChanged(delta);
  await sleep(80);
}

async function fireAlarm(name) {
  assert.ok(listeners.alarm, "alarms.onAlarm listener registered");
  listeners.alarm({ name });
  await sleep(80);
}

async function main() {
  // 初始有一个失败任务，启动扫描应安排重试。
  items.set(1, makeItem({
    id: 1,
    url: "https://example.test/a.bin",
    filename: "C:\\Users\\test\\Downloads\\a.bin",
    referrer: "https://example.test/page"
  }));
  await waitFor(() => calls.alarms.length > 0 && Object.keys(storageData).length > 0);
  let s = await status();
  assert.equal(s.ok, true);
  assert.equal(s.stats.lastScanCount, 1);
  assert.equal(s.active.length, 1);
  assert.equal(s.active[0].filename, "a.bin");

  const firstAlarm = [...alarms.keys()].find((name) => name.startsWith("retry:"));
  assert.ok(firstAlarm, "first retry alarm exists");
  await fireAlarm(firstAlarm);

  assert.equal(calls.removeFile.length, 0, "never deletes the file path the new download is writing");
  assert.equal(calls.erase.length, 1, "erases old download record");
  assert.equal(calls.download.length, 1, "re-downloads");
  assert.equal(calls.download[0].url, "https://example.test/a.bin");
  assert.equal(calls.download[0].filename, "a.bin");
  assert.deepEqual(calls.download[0].headers, [{ name: "Referer", value: "https://example.test/page" }], "re-download sends original Referer");

  const newId = calls.download.length && [...items.keys()].find((id) => id >= 100);
  assert.ok(newId, "new download id");

  await emitChanged({ id: newId, state: { current: "in_progress" } });
  s = await status();
  assert.equal(s.active[0].status, "downloading");

  items.get(newId).state = "complete";
  await emitChanged({ id: newId, state: { current: "complete" } });
  s = await status();
  assert.equal(s.stats.succeeded, 1);
  assert.equal(s.active.length, 0);

  // 断点续传路径：第一次 resume，第二次仍失败则重新下载。
  items.set(2, makeItem({
    id: 2,
    url: "https://example.test/b.bin",
    filename: "C:\\Users\\test\\Downloads\\b.bin",
    canResume: true
  }));
  await emitChanged({ id: 2, state: { current: "interrupted" } });
  const resumeAlarm = [...alarms.keys()].find((name) => name.startsWith("retry:"));
  await fireAlarm(resumeAlarm);
  assert.equal(calls.resume.length, 1, "first retry uses resume");
  assert.equal(calls.removeFile.length, 0, "resume does not remove file");

  await fireAlarm(resumeAlarm);
  assert.equal(calls.resume.length, 1, "second retry does not resume again");
  assert.equal(calls.removeFile.length, 0, "re-download never deletes the shared output file");
  assert.equal(calls.download.length, 2, "second retry re-downloads");

  // 用户取消不重试。
  items.set(3, makeItem({
    id: 3,
    url: "https://example.test/c.bin",
    filename: "C:\\Users\\test\\Downloads\\c.bin",
    error: "USER_CANCELED"
  }));
  const beforeDownload = calls.download.length;
  await emitChanged({ id: 3, state: { current: "interrupted" } });
  assert.equal(calls.download.length, beforeDownload, "user-canceled is skipped");

  // 重试失败后必须进入退避，不能被 drainDue 当僵尸立即重试。
  const beforeFail = calls.download.length;
  items.set(6, makeItem({
    id: 6,
    url: "https://example.test/e.bin",
    filename: "C:\\Users\\test\\Downloads\\e.bin",
    canResume: false
  }));
  await emitChanged({ id: 6, state: { current: "interrupted" } });
  const failRetryAlarm = [...alarms.keys()].find((name) => name.startsWith("retry:"));
  assert.ok(failRetryAlarm, "fail-retry alarm exists");
  await fireAlarm(failRetryAlarm);
  assert.equal(calls.download.length, beforeFail + 1, "first retry starts download");

  const retryId = [...items.keys()].find((id) => id >= 100 && items.get(id).url.endsWith("/e.bin"));
  assert.ok(retryId, "retry download id");
  items.get(retryId).state = "interrupted";
  await emitChanged({ id: retryId, state: { current: "interrupted" } });
  s = await status();
  const failedState = s.active.find((x) => x.url.endsWith("/e.bin"));
  assert.ok(failedState, "failed retry remains tracked");
  assert.equal(failedState.status, "scheduled", "failed retry schedules next attempt");
  assert.ok(failedState.nextAt > Date.now() + 40 * 1000, "failed retry uses backoff, not immediate");

  const afterFailureActions = calls.download.length + calls.resume.length;
  await fireAlarm(failRetryAlarm);
  assert.ok(
    calls.download.length + calls.resume.length > afterFailureActions,
    "alarm performs next retry (resume or download) after backoff"
  );

  const latestId = [...items.keys()].find((id) => id >= 100 && items.get(id).url.endsWith("/e.bin"));
  items.get(latestId).state = "complete";
  await emitChanged({ id: latestId, state: { current: "complete" } });

  // 最大次数 1：下载失败后放弃并通知。
  storageData.settingsV1 = {
    enabled: true,
    maxAttempts: 1,
    baseDelaySec: 10,
    maxDelaySec: 60,
    scanOnStartup: true,
    notifyOnGiveUp: true,
    skipUserCanceled: true
  };
  if (listeners.storageChanged) listeners.storageChanged({ settingsV1: { newValue: storageData.settingsV1 } }, "local");
  items.set(4, makeItem({
    id: 4,
    url: "https://fail.test/x.bin",
    filename: "C:\\Users\\test\\Downloads\\x.bin",
    canResume: false
  }));
  await emitChanged({ id: 4, state: { current: "interrupted" } });
  const failAlarm = [...alarms.keys()].find((name) => name.startsWith("retry:"));
  await fireAlarm(failAlarm);

  s = await status();
  assert.equal(s.stats.failed, 1, "give up counted");
  assert.equal(calls.notifications.length, 1, "give-up notification sent");
  assert.match(calls.notifications[0].title, /下载重试失败/);

  const beforeScanDownloads = calls.download.length;
  const scan = await listeners.message({ type: "scan" });
  assert.equal(scan.ok, true);
  assert.ok(scan.count >= 0);
  assert.equal(calls.download.length, beforeScanDownloads, "gave-up tasks are not reset by scan");

  // 重复检测：同一 URL 已有 completed 记录时，只标记成功，不再下载一次。
  const beforeDup = calls.download.length;
  const beforeDupAlarms = new Set(alarms.keys());
  items.set(5, makeItem({
    id: 5,
    url: "https://example.test/dup.bin",
    filename: "C:\\Users\\test\\Downloads\\dup.bin"
  }));
  items.set(55, makeItem({
    id: 55,
    url: "https://example.test/dup.bin",
    filename: "C:\\Users\\test\\Downloads\\dup.bin",
    state: "complete",
    error: undefined
  }));
  await emitChanged({ id: 5, state: { current: "interrupted" } });
  const dupAlarm = [...alarms.keys()].find((name) => name.startsWith("retry:") && !beforeDupAlarms.has(name));
  assert.ok(dupAlarm, "duplicate retry alarm exists");
  await fireAlarm(dupAlarm);
  assert.equal(calls.download.length, beforeDup, "completed duplicate is not re-downloaded");
  s = await status();
  assert.ok(s.stats.succeeded >= 2, "completed duplicate counted as success");

  console.log("mock tests passed");
  console.log(JSON.stringify({
    downloads: calls.download.length,
    removed: calls.removeFile.length,
    resumed: calls.resume.length,
    notifications: calls.notifications.length,
    stats: s.stats
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
