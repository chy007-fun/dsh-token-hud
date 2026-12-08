# dsh-token-hud

[![npm](https://img.shields.io/npm/v/dsh-token-hud?label=npm)](https://www.npmjs.com/package/dsh-token-hud)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![dsh](https://img.shields.io/badge/DeepSeek%20Harness-dsh--plugin-4176E6)](https://github.com/deepseek-ai/deepseek-harness)

**DSH Web 全局实时 Token HUD**：一个可拖拽、可折叠的悬浮窗，实时显示整个 DSH（所有会话）的模型输出速度、累计输出 token 与运行状态。

```text
● Token 实时              ← 拖头部移动；– 折叠成小胶囊；□ 展开
  31.4 tok/s              ← 全 DSH 所有活跃会话速度之和
  输出 12.3K tok · 运行中 2
  ● DSH · minimal          deepseek-v4-pro   28.1    ← 每个活跃会话一行：工作区 · 预设
  ● stock-skill · ops-ptc  (重试等待)
  ─────────────────────
  模型用量（重启清零）
  deepseek-v4-pro  ↑12.3K  ⚡58.2
  glm-5.3          ↑4.5K   ⚡31.0
```

状态点：🟢 绿=出字中（脉动）· 🟡 黄=等模型 · 🟠 橙=重试等待（脉动）· 🔵 蓝=工具调用 · ⚪ 灰=空闲/离线。
模型聚合：`↑` 为该模型进程级累计输出，`⚡` 为滚动窗口 tps 的历史峰值；两者均为 host 纯内存，重启自然清零，无需额外配置。
会话标签：每行显示 `工作区目录名 · agent 预设`，一眼看出是哪个任务；最多显示 12 个活跃会话，超出可纵向滚动。

## 为什么需要它

DSH 内置的统计行只在**提供方上报 usage 且步骤结束后**才显示 tok/s。免费网关模型经常不报 usage，或者中途挂起——这时你无从判断"模型是在慢慢生成，还是已经死了"。本插件从**流式 chunk 直接估算**（中文 ≈1 tok/字，英文 ≈4 字符/tok），不依赖提供方上报，出字即跳动；provider 上报 usage 时自动校正为精确值。配合 `retryPolicy: always`（`@deepseek-ai/dsh-llm-retry`）使用，重试期间橙点闪烁，成功出字转绿，一眼可见。

## 安装

```sh
dsh plugin --profile web add dsh-token-hud
```

重启 `dsh web` 后，页面右下角出现悬浮窗。位置与折叠状态自动记忆（localStorage）。

本地开发安装：

```sh
dsh plugin --profile web add link:<无空格路径>/dsh-token-hud
```

> Windows 下路径含空格会被 dsh 的参数解析拆坏；可用 junction 提供无空格入口：
> `New-Item -ItemType Junction -Path C:\Users\Public\dsh-token-hud -Target <真实目录>`

## 配置（cordis.patch.yml，可选）

```yaml
- insert:
    - id: token-hud
      name: dsh-token-hud
      inject: [webServer]
      config:
        apiPath: /token-hud/v1     # 只读 HTTP 端点前缀
        charsPerToken: 4           # 非 CJK 每 token 字符数
        cjkTokensPerChar: 1        # 每个 CJK 字符的 token 数
        windowMs: 5000             # 速度滚动窗口
        idleTtlMs: 180000          # 空闲会话多久的清理
```

## 工作原理

- **Host 半边**：实时速度走双通道自适应——新版宿主（0.1.5-rc.2+，format v2）逐 chunk 广播 `agent/assistant-stream` 帧（含子代理），旧宿主走 `session/event` 的 `assistant/chunk`；两通道互斥，见到帧后自动停用旧通道防双计。字符估算（中文 ≈1 tok/字，英文 ≈4 字符/tok）进滚动窗口聚合 tok/s；`assistant/message` 携带 usage 时校正估算误差；同时按模型归集累计输出 token 与滚动窗口 tps 历史峰值（`request/header` 时提前锁定模型名，`assistant/message` 兜底回填），均为 host 纯内存，重启自然清零；状态机跟踪 运行/出字/工具/重试/空闲。经 `webServer` 暴露只读端点 `GET /token-hud/v1/stats`。零持久化，不写会话日志。
- **会话标签**：优先从宿主会话/agent 对象提取 `cwd` 与 `agentPreset`（有界深度优先遍历，兼容子代理的深层结构）；宿主未给出时**异步回退读会话库首行**（`~/.dsh/sessions/<工作区>/<session-id>/session.v4.jsonl.zstd`，只读 64KB 前缀并流式解压到首个换行，不解压整文件），每个 session 只读一次并随会话淘汰清缓存；失败一律返回空值，不阻断计数主链路。
- **长期运行治理**：样本在**写入侧**即按窗口裁剪（并设硬上限），清理与峰值采样由自驱定时器（10s）驱动，**不依赖 HTTP 轮询**——HUD 关闭或标签页隐藏时内存也不会只增不减。
- **Client 半边**：注册进 `shell.overlay`（官方全局悬浮层），每秒轮询渲染（带 in-flight 保护，慢请求不堆叠）；页面隐藏自动暂停；API 失联 5 次显示灰色"离线"胶囊；会话行渲染 `工作区 · 预设` 标签（取不到时回退短 id），`stats.models` 逐行渲染 `↑累计输出` 与 `⚡峰值速度`。

## 已知限制

- 速度为**估算值**（~10% 级误差），usage 上报后逐步校正；缓存读写 token 不参与速度。
- Host 重启后累计值清零（无持久化）。
- 悬浮窗显示的是**全 DSH 聚合**，当前打开哪个会话不影响显示内容。
- 会话标签依赖工作区目录名与 agent 预设：既无宿主元数据、又未落盘的纯内存临时 agent 会回退显示会话短 id。
- 标签回退读取本地会话库（`~/.dsh/sessions`），仅在本机部署下可用；无该目录时标签为空但计数不受影响。

## 测试

```sh
node test.mjs          # host 逻辑（估算/校正/状态机/HTTP）
node test.client.mjs   # 客户端 jsdom 冒烟（渲染/折叠/持久化/离线降级）
```

## License

MIT
