# MemoFlow for SiYuan（思源笔记渐进学习工作台）

> 以开源**思源笔记（SiYuan Note）**为全平台文档、PDF 标注与同步底座，融合 **[Foliole](https://github.com/campfirium/foliole)** 的现代渐进阅读统一流引擎、确定性 **FSRS-6** 间隔重复、**公式局部挖空 / 图片与 PDF 遮挡**、**洛谷 `04:00` 打卡热力图**，以及 **Antigravity 免截图 AI 伴读 MCP 桥**。

[![CI](https://github.com/Lingfengalg/MemoFlow-SiYuan/actions/workflows/ci.yml/badge.svg)](https://github.com/Lingfengalg/MemoFlow-SiYuan/actions/workflows/ci.yml)

---

## 为什么选择「思源底座 + MemoFlow 插件」？

- **全平台客户端与多端同步天然就绪**：直接使用思源官方 Windows / Linux / macOS / Android / iOS / Docker 客户端。插件状态存在思源块自定义属性（`custom-mf-*`）与 `/data/storage/petal/memoflow-siyuan/`，自动随思源同步到所有设备。
- **Foliole 级渐进阅读统一流**：
  - `0~9` 优先级体系（`P0` 绝对置顶，`P1~P9` 沿父链自动继承），阅读间隔增长倍率按优先级线性映射（`1.1x ~ 1.5x`）。
  - 统一推送流支持 **推荐混合（1 阅读 : 5 闪卡）**、**先清闪卡**、**纯渐进阅读** 三种会话模式。
  - 相对逾期压力排序 + **层次路径穿插打散（Dispersion）**，避免同一本书/同一章节的摘录扎堆刷屏。
  - **原地摘录（Extract）**自动在思源中插入带 `((block-id))` 双向回链的子块，不脱离原文上下文；支持 **Dismiss（消化退出队列但保留原文）**、**整支文档休眠（Inactive Branch）** 与 **防崩盘温柔顺延（含一键撤销）**。
  - **Dive 专题深潜**：不挪动原笔记，把多个笔记本/文档/块组合为虚拟专题，一键进入不受日上限约束的集中攻坚流。
- **理工科原生制卡**：支持问答卡、文本挖空（`{{c1::...::提示}}`）、**LaTeX 公式点击式局部挖空（Formula Cloze）**、**图片/PDF 框选区域遮挡（Image Cloze）**，统一由锁定版 `ts-fsrs@6.0.1` FSRS-6 调度。
- **全自动化大部头学习流（v0.3.0）**：
  - **大 PDF 物理切分 + 自动拆章 + 首页摘要提取**：支持本地上传或直接读取思源 `assets/` 中已有 PDF，自动解析 PDF 目录书签（无目录自动按页切片），使用内置纯 JS 引擎将每一章**物理切分为独立小 PDF**（可选择不上传几百 MB 完整巨型原文件，跨端同步与翻页秒开），批量生成思源各小节文档并提取每章首页文本摘要、自动建立专属 `Dive` 专题，并按梯度优先级（`P2→P7`）与错峰天数平滑入队。
  - **AI 伴读零点击自动跟随（Auto-Track）**：在思源内切换段落、划选文字或贴入 PDF 截图时自动防抖同步给 Antigravity，不用再手动点捕获或按快捷键。
  - **自动监控入队 & 每日自动防崩盘**：指定笔记本/教材为自动监控区，新写笔记自动入队；断签低优先级积压达到阈值时每日自动温柔顺延（`P0~P2` 严格保护且可一键撤销）。
- **Antigravity 免截图 AI 伴读（MCP Bridge）**：一键捕获思源当前段落、上下文及 `assets/*.png` 插图/PDF 裁图，Antigravity 直接通过 MCP 读取图文并讲解，生成的闪卡/公式挖空草稿进入待审收件箱，经人工确认后写入思源与 FSRS 队列。
- **洛谷式 `04:00` 每日打卡热力图 + 专注计时**：内嵌在思源侧栏 Dock（桌面端与安卓思源均可用）。

---

## 快速安装

### 1. 安装思源插件

- **从源码一键安装到本机思源**：
  ```bash
  npm install
  npm run build
  npm run install:siyuan
  ```
  打开思源笔记 → **设置 → 集市 → 已下载 → 启用「MemoFlow 渐进学习工作台」**。
- **手动导入发布包**：在 GitHub Releases 下载 `package.zip`，解压到你的思源工作空间 `data/plugins/memoflow-siyuan/` 目录后重启思源启用。

### 2. 配置 Antigravity 免截图 AI 伴读（MCP）

1. 在思源笔记打开 **设置 → 关于**，复制你的 **API Token**（默认服务地址 `http://127.0.0.1:6806`）。
2. 在 Antigravity 中加载 `packages/mcp-bridge/dist-plugin/`（或设置环境变量 `SIYUAN_API_TOKEN`、`SIYUAN_API_URL=http://127.0.0.1:6806` 启动 `mcp-server.mjs`）。
3. 在思源中按 `Alt+Shift+A`（或在侧栏 Dock 点「捕获当前块发给 Antigravity」），然后直接在 Antigravity 对话里提问即可，无需任何手工截图。

---

## 本地开发与验证

```bash
# 全量构建（core / 思源插件 package.zip / Antigravity MCP 插件）
npm run build

# 运行核心引擎与 MCP 桥单元测试
npm test

# 针对本机安装的真实 SiYuan-Kernel 运行完整端到端真机测试
npm run verify:siyuan
```

---

## License

[MIT](LICENSE)
