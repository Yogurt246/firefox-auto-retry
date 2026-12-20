# 自动重试下载（Firefox 扩展）

监控 Firefox 下载管理器中 **失败 / 中断** 的任务，自动恢复或重新下载。
纯 WebExtension，不依赖 Python、aria2 或本地服务。

![扩展图标](icons/icon-128.png)

## 功能

- 监听 `downloads.onChanged`，发现 `interrupted` 后自动安排重试。
- 优先 `downloads.resume()` 断点续传；服务端不支持续传或等待宽限期后仍未恢复时，删除旧记录并用原 URL 重新下载。
- 重新下载时带上原下载记录的 `Referer`，解决图站 / 视频站防盗链导致的 `NETWORK_FAILED`。
- 每个任务独立退避：首次失败后等待 1 分钟，之后按 1/2/4/8/15 分钟递增；默认最多尝试 5 次。
- 重试改用 `browser.alarms` 持久化计划，Firefox 重启或后台页休眠后仍会继续。
- 工具栏弹窗：查看等待中的任务、重试次数、下次时间，手动扫描、立即重试、重试已放弃任务。
- 设置页：启用/关闭、最大次数、首次延迟、续传宽限、初始退避、最大退避、启动扫描、放弃通知、忽略用户取消。
- 达到最大次数时发 Firefox 通知，点击打开 `about:downloads`。

## 安装

### 临时安装（开发 / 测试）

1. 打开 `about:debugging#/runtime/this-firefox`。
2. 点击“临时加载附加组件…”。
3. 选择本目录的 `manifest.json`（或打包后的 `.xpi`）。
4. 扩展出现在工具栏；关闭 Firefox 后临时扩展会消失。

也可以在 `about:debugging` 中临时加载 `.xpi`。未签名扩展在 Firefox Release 版通常会被拒绝。

### 永久安装

- **推荐**：通过 [addons.mozilla.org](https://addons.mozilla.org/developers/) 签名后安装签名版 `.xpi`。
- **开发测试**：使用 Firefox Developer Edition / Nightly，并将 `xpinstall.signatures.required` 设为 `false`，再通过 `about:addons` 或策略文件安装未签名扩展。
- Firefox Release 版默认只允许安装已签名的扩展；不要通过修改系统策略绕过生产环境的签名限制。

## 使用

安装后无需配置即可工作：

1. 正常在 Firefox 里下载文件。
2. 下载失败 / 中断时，扩展在后台安排重试；工具栏图标弹窗可查看状态。
3. 需要改策略时打开扩展的“设置”。

默认策略：

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| 启用自动重试 | 开 | 关闭后不再安排新重试 |
| 最大尝试次数 | 5 | 1–20 |
| 首次延迟 | 60 秒 | 第一次失败后等待，避免刚失败就撞限流 |
| 续传宽限 | 60 秒 | `resume()` 后等待多久检查进展 |
| 初始退避 | 60 秒 | 第二次及以后失败的基础等待 |
| 最大退避 | 900 秒 | 退避上限 |
| 启动时扫描 | 开 | Firefox 启动后扫描已有中断任务 |
| 放弃时通知 | 开 | 达到最大次数时发通知 |
| 忽略用户取消 | 开 | 手动取消的下载不重试 |

### 重试流程

```text
下载 interrupted
  → 记录 URL / 文件名 / Referer / 错误
  → 等待首次延迟（默认 1 分钟）
  → 若 canResume 且没试过 resume：downloads.resume()
       → 成功：状态恢复，清除计划
       → 宽限期后仍 interrupted：下一轮改为重新下载
  → 否则：erase 旧记录（不删除文件名，避免删掉新下载）
       → downloads.download({ url, filename, conflictAction: "overwrite", headers: [Referer] })
  → 新下载完成：清除状态
  → 新下载再次失败：attempts + 1，延迟翻倍
  → 达到上限：标记放弃 + 通知
```

## 限制

这些是 Firefox `downloads` API 的硬限制，不是扩展 bug：

- **只能保留文件名，不能保留子目录。** `downloads.download()` 的 `filename` 必须是相对默认下载目录的路径，API 不提供默认下载目录的绝对路径，因此重新下载会落到默认下载目录根部。
- **可以带 Referer，但不能带任意自定义请求头。** Firefox 70+ 允许 `downloads.download()` 的 `headers` 里设置 `Referer`，Cookie 由浏览器自动带上；其他鉴权头无法复制。
- **断点续传取决于服务器。** 服务器不支持 Range、文件已变化、或下载记录已被清理时，只能重新下载。
- **429/404 等服务器错误不会因为扩展而消失。** 扩展能做的是降低频率、指数退避、最多重试 5 次；持续 429 仍可能失败。
- **隐私窗口下载**是否可见取决于 Firefox 的扩展隐私模式设置。

## 文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | MV3 manifest；Firefox 使用 `background.scripts`，不是 service worker |
| `background.js` | 监听、状态、退避、alarm、resume / re-download |
| `popup.html/css/js` | 工具栏弹窗 |
| `options.html/css/js` | 设置页 |
| `icons/` | 48/96/128 图标 |
| `tests/mock_test.js` | Node vm 模拟 Firefox API 的单元测试 |
| `pack.py` | 生成 `.xpi` |

## 开发与测试

```powershell
# JS 语法检查
node --check background.js
node --check popup.js
node --check options.js

# mock 测试（无需 Firefox）
node tests/mock_test.js

# manifest / 扩展校验（需要 web-ext）
web-ext lint --source-dir .

# 打包
python pack.py
```

`web-ext lint` 当前结果：**0 errors, 0 warnings, 0 notices**。

## 排错

- **弹窗显示“暂无失败任务”**：Firefox 可能已经清理了失败记录，或错误不是 `interrupted`；在 `about:downloads` 确认状态。
- **一直重试但下不动**：看弹窗里的错误；429/404/防盗链通常需要换源或手动处理。
- **重启后不继续**：确认扩展仍启用；临时加载的扩展在重启后会消失，这是正常的。
- **想看后台日志**：`about:debugging` → 本扩展 → “检查” → Console；或 `web-ext run --devtools`。

## 权限说明

- `downloads`：读取下载状态、恢复、删除/重新下载。核心权限。
- `storage`：保存重试计划和设置，仅本地。
- `alarms`：后台定时重试。
- `notifications`：达到最大次数时通知；可在设置里关闭通知行为，但权限仍会显示。

不收集、不上传任何数据。
