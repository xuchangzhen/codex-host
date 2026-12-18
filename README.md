<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-lockup-dark.png" />
    <img src="docs/imgs/readme-lockup-light.png" alt="CodexHost" width="360" />
  </picture>
  <p><strong>个人维护版 · 项目群聊与跨主机协作</strong></p>
  <p>简体中文 · <a href="docs/project/README.en.md">English</a> · <a href="docs/project/README.ko.md">한국어</a></p>
</div>

# CodexHost 日常版

在一台电脑上打开项目，让不同机器上的 Agent 分工协作。比如在 Mac 上用 Codex 审查代码，让 Linux 主机上的 Antigravity 执行构建，再从同一个项目群聊打开各自的会话查看结果。

由 [xuchangzhen](https://github.com/xuchangzhen) 独立维护，开发分支为 [`custom/daily`](https://github.com/xuchangzhen/codex-host/tree/custom/daily)。[查看提交记录](https://github.com/xuchangzhen/codex-host/commits/custom/daily/) · [文档目录](docs/index.md) · [贡献指南](CONTRIBUTING.md)

## 从项目开始协作

| 要做什么 | 在哪里操作 |
| --- | --- |
| 管理多台机器上的项目 | 在侧栏按主机查看工作区，置顶、重命名、复制目录或选择默认 Harness。相同路径在不同主机上分别管理。 |
| 为项目建群 | 从工作区菜单新建群聊。展开项目下的群聊，查看成员会话和委派的子会话。 |
| 让另一台机器接任务 | 在群内添加成员时选择目标主机和工作目录，填写任务。群消息公开可见，只有本次新增的席位会收到定向唤醒。 |
| 继续成员的工作 | 从群聊新建会话，发送首条消息后自动入群。失败时可在会话内重试，完成后用顶部入口返回群聊。 |
| 在不同 Harness 间交接 | 普通打开已交接的会话会进入后续会话。点「查看原会话」可回看源会话，重新启动时保留上次选中的会话。 |

跨主机协作前，先[配对主机](docs/product/multi-remote-peers.md)，并在执行任务的机器上安装、登录对应的 Harness。两台机器上的仓库路径可以不同。目录映射用于定位工作区，代码同步仍需通过 Git 等方式完成。

## 从源码运行

使用 Node.js 22.19 及以上的 22.x 或 24.x、npm 11.8.0 和 [仓库指定的 Rust 工具链](rust-toolchain.toml)。在新的开发目录中执行以下命令。

```sh
git clone --branch custom/daily https://github.com/xuchangzhen/codex-host.git
cd codex-host
npm ci
npm run build:web
```

构建完成后，按需选择一个入口。**启动命令可能重启共享 Host，打断正在进行的会话。** 先保存工作，避免在同一份数据目录上交替运行新旧版本。

| 命令 | 用途 |
| --- | --- |
| `npm run start:web` | 启动开发版 Web 界面 |
| `npm run start:app` | 启动独立桌面应用 |
| `npm start` | 启动增强模式，需要已安装 Codex Desktop |

## 更新与版本识别

在本地 `custom/daily` 分支确认工作区干净后执行 `git pull --ff-only origin custom/daily`。依赖有变更时重新运行 `npm ci`。用 `git rev-parse --short HEAD` 记录源码版本，排查问题时再附上实际运行的 Host 和 Web 版本。

本仓库按需引入上游修复。上游安装包、npm 包和应用内更新可能不含本分支的定制功能。拉取代码不会替换已安装的应用。

## 进一步阅读

- [群聊成员、消息与唤醒规则](docs/architecture/multi-harness-group-chat.md)
- [独立 Web 服务](docs/product/standalone-web.md) · [远程访问](docs/product/web-remote-access.md)
- [隐私与本地数据](docs/PRIVACY.md) · [开发约定](AGENTS.md)

## 来源与许可

本项目基于 [BytePioneer-AI/codex-host](https://github.com/BytePioneer-AI/codex-host)，感谢原作者及所有贡献者。定制版本由本仓库独立维护，沿用 [GNU LGPL v3.0](LICENSE)。
