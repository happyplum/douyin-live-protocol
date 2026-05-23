# douyin-live-protocol

抖音开播协议研究 — 基于 Electron 复现直播伴侣的开播请求流程，包括双层签名、前序依赖链和 RTMP 推流参数获取。

> **免责声明**
>
> 本项目仅供学习与协议研究之用，旨在帮助开发者理解直播类客户端的开播 API 链路设计与请求安全机制。不鼓励也不支持任何违反相关平台服务条款或法律法规的行为。使用者需自行承担因使用本项目而产生的一切法律责任。

## 研究对象

抖音直播伴侣（webcast_mate）是一款基于 Electron 的桌面直播推流软件，其开播流程涉及以下关键技术点：

**开播 API 链路**

```
create_info → create → 获取 RTMP 推流地址
     │             │
     │             └─ 携带 preschedule_key、cover_uri 等动态参数
     └─ 返回 preview_stream.preschedule_key（有效期短，不可复用）
```

- `/webcast/room/create_info/` — 获取开播预览流信息和动态凭证
- `/webcast/room/create/` — 创建直播间，返回 RTMP 推流地址和推流码

**双层请求签名**

| 签名层 | 技术 | 作用 |
|---|---|---|
| Guard Headers | `@byted/bdticket-pc` 原生模块 | 基于 session 凭证计算 `bd-ticket-guard-*` 安全头 |
| Anti-Bot 参数 | `bdms.js` SDK | 基于浏览器环境指纹生成 `a_bogus` 反自动化参数 |

**其他值得关注的接口**

- `/webcast/room/get_latest_room/` — 获取最近直播间状态
- `/webcast/room/push_stream/speed_test/` — 推流测速
- `/passport/token/beat/web/` — Token 心跳保活
- `/passport/token/change/` — Token 刷新

## 功能特性

| 功能 | 说明 |
|---|---|
| cURL 导入 | 粘贴浏览器抓包的 cURL 命令，自动解析参数、Cookie、Headers |
| 双层签名 | Guard Headers + a_bogus 参数签名，复现完整的请求安全链 |
| 自动前序链 | 自动执行 `create_info → create`，提取动态凭证并回填 |
| 请求发送 | 通过 Chromium 网络栈发送签名请求，展示响应 |
| RTMP 信息提取 | 自动解析 create 响应中的推流地址和推流码 |
| cURL 导出 | 将签名后的请求导出为可执行的 cURL 命令 |

## 技术架构

```
┌─────────────────────────────────────────────────┐
│                  Electron App                    │
│                                                  │
│   Main Process              Renderer Process     │
│  ┌────────────────┐        ┌────────────────┐    │
│  │  bdticket-pc   │        │   bdms.js SDK  │    │
│  │ (Native Addon) │        │  (Anti-Bot)    │    │
│  │                │        │                │    │
│  │ Guard Headers  │        │  a_bogus Sign  │    │
│  │ handleRequest  │        │  Hook fetch/XHR│    │
│  └───────┬────────┘        └───────┬────────┘    │
│          │                         │             │
│          └───────────┬─────────────┘             │
│                      ▼                           │
│           Chromium Network Stack                 │
│         (session.defaultSession.fetch)           │
└─────────────────────────────────────────────────┘
```

**签名与发送流程：**

1. **Guard Headers**：主进程加载 webcast_mate 的 `@byted/bdticket-pc` 原生模块，通过 `handleRequest()` 基于 session 凭证生成安全头
2. **Anti-Bot**：渲染进程注入 `bdms.js` SDK，SDK hook `fetch`/`XHR` 自动追加 `a_bogus`；主进程通过 `webRequest.onBeforeSendHeaders` 捕获签名后的 URL
3. **发送**：组装双层签名结果，通过 `session.defaultSession.fetch()` 走 Chromium 网络栈发送

## 项目结构

```
douyin-live-protocol/
├── main.js              # 主进程：原生模块加载、IPC、请求拦截与发送
├── preload.js           # Context Bridge
├── package.json         # 依赖与构建配置
├── icon.ico             # 应用图标
├── scripts/
│   └── obfuscate.js     # 构建时代码混淆
└── public/
    ├── index.html       # 主界面（暗色主题）
    └── bdms.js          # bdms SDK 本地副本
```

## 快速开始

### 环境要求

- Node.js >= 18
- pnpm
- Windows
- 本机已安装抖音直播伴侣（webcast_mate），且至少运行过一次

### 安装与运行

```bash
pnpm install
pnpm start              # 启动 GUI
pnpm start -- --bdms-test   # 自动化测试模式
```

### 生产构建

```bash
pnpm run prebuild       # 代码混淆
pnpm run build          # 打包为 Windows 可执行文件
```

## 实现细节

### 原生模块加载

工具自动在 webcast_mate 安装目录中查找最新版本的 `@byted/bdticket-pc` 原生模块。模块 ABI 版本需要与 Electron 版本匹配（当前 Electron 36.4.0）。

### 设备信息读取

从 `%APPDATA%/webcast_mate/WBStore/appStore.json` 读取 `DEVICE_ID`、`INSTALL_ID` 等设备标识，用于签名和 API 参数。

### webRequest 拦截

利用 Electron 的 `session.webRequest` API：
- 捕获渲染进程中 bdms SDK 签名后的请求（获取 `a_bogus`）
- 为正式请求注入 Guard Headers

### 自动前序链

当目标为 `/webcast/room/create/` 时，自动先调用 `/webcast/room/create_info/`，从响应中提取：
- `preview_stream.preschedule_key` — 写入 create body 的 `pre_schedule_key` 字段
- `cover.uri` — 写入 `cover_uri` 字段

这些参数有效期短，不可跨会话复用。

### RTMP 推流信息

create 成功后自动从响应中提取 `stream_url.rtmp_push_url`，展示推流地址和推流码。

## 技术栈

- **Electron** 36.4.0
- **Node.js** — 主进程
- **Vanilla HTML/CSS/JS** — 渲染进程
- **javascript-obfuscator** — 构建时代码混淆
- **electron-builder** — 打包

## 关键配置参数

| 参数 | 值 | 说明 |
|---|---|---|
| aid | 2079 | 直播伴侣应用 ID |
| pageId | 40236 | SDK 页面标识 |
| webcast_sdk_version | 1520 | Webcast SDK 版本号 |
| bdms 版本 | 1.0.1.20 | 反自动化 SDK 版本 |

## License

MIT

**⚠️ 本项目仅供学习与协议研究，严禁用于任何商业或非法用途。**
