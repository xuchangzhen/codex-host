# 参与 CodexHost 日常版

请从 [xuchangzhen/codex-host](https://github.com/xuchangzhen/codex-host) 的 `custom/daily` 创建工作分支。保留 `main` 的既有历史。上游修复按需引入，提交时说明来源和对定制功能的影响。

欢迎报告实际遇到的问题，也欢迎提交小而完整的修复。较大的新能力建议先讨论方向，避免重复实现或引入不必要的长期维护成本。

## Issue

如果本仓库已启用 Issues，可使用 Bug、Feature 或 Question 表单。否则请在相关 PR 中附上复现信息。请选择主要影响领域；无法确定时选 `Other / Unknown`，不要把 Harness、Model、Provider 和 Account 混为一谈。

Bug 尽可能包含：

- codexhost 版本、安装方式，Codex Desktop 完整版本 / build；
- OS / 架构、Harness 名称与原生 CLI 版本，本地 / SSH / Remote Control；
- 预期行为、实际行为、最小复现步骤或偶发问题的观察条件；
- 相关的脱敏错误、日志或截图。

暂时未知、不适用或无法复现的部分可以明确说明。这些是便于沟通的建议，不会由自动化对历史内容机械检查或催补。请不要上传 Token、Cookie、认证文件、完整账号目录或未脱敏的私有项目内容；安全漏洞请避免公开披露尚未修复的攻击细节。

## Pull Request

- 提交前确认目标为 `xuchangzhen/codex-host:custom/daily`。标题建议采用 `fix(scope): ...`、`feat(scope): ...`、`docs: ...` 等格式。
- 描述目的、关联 Issue（没有可写 `N/A`）、实现范围和实际执行的验证。不要仅写“测试通过”。
- 遵循 [AGENTS.md](AGENTS.md)、[DESIGN.md](DESIGN.md)（涉及界面改动时）和[领域术语表](docs/project/领域术语表.md)：保留 Harness 原生语义，遵守 Rust / TypeScript 所有权和包边界。
- 根据风险克制地选择定向测试：每条测试都会增加维护与 CI 耗时。**可见 UI 改动（如 `apps/web-ui`、桌面壳、Renderer 样式/交互）只需在 `UI Demo` 附脱敏截图，不要编写浏览器、E2E 或 UI 组件测试**；低风险改动、文档或注释修改不需要新增测试；核心后端/协议修复只补少量“修前必挂、修后必过”的关键回归用例，优先复用现有用例或 `test.each`，避免堆砌大量重复测试代码。
- 涉及 Desktop、Renderer 或真实 Harness 的变化，分别记录自动测试和实机结果，并说明版本、平台和未验证部分。
- 涉及可见 UI 变化的 PR，必须在 PR 描述的 `UI Demo` 区块附带脱敏演示图（截图、GIF 或短录屏），展示关键界面状态或改动前后对比；仅修改 UI 目录下的纯逻辑重构且无视觉变化时，注明 `No visual changes: <原因>` 即可。
- 作者负责理解改动、回应反馈、补充验证和维护自己的分支。维护者不默认接管整个修复工作。

## 跨主机改动如何验证

记录两端的提交号、系统、工作区归属和 Harness。区分同机双实例与真实跨机验证。优先检查同名目录的路由、隐藏成员、重连后的状态同步，以及失败重试是否重复添加成员。使用隔离数据，避免重启正在承载会话的 Host。
