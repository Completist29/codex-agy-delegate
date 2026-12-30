# AGY Delegate for Codex

**简体中文** · [English](README.en.md)

在 Codex 里向 Google Antigravity 征求第二意见。你可以先讨论一个公开问题，也可以授权它查阅指定文件、核对设计约束或给出改动提案。

**v0.2.1 · Windows 11 · [MIT 许可证](LICENSE)**

默认需要你主动点名。安装不会自动登记项目、提交咨询或改写项目文件。设置面板和插件运行提示支持简体中文与英语，默认简体中文。

## 一次咨询会读什么？

| 你希望 AGY 做什么 | 默认材料 | 你需要批准什么 |
| --- | --- | --- |
| 为一个新项目想名字 | 公开摘要 | 无需项目权限 |
| 比较现有架构的两种改法 | 摘要和关键原文 | 指定文件或行段，截图单独批准 |
| 通读方案，找出前后矛盾 | 完整原文 | 逐份列出允许通读的文档 |

自动选材在本机完成。你可以明确说“只用摘要”“结合关键原文”或“通读全文”。选材不会打开自动发送，也不会扩大授权。全文模式会跳过已返回的行段，并核对每页末尾的标记。回执能帮助发现漏页，结论仍需结合引用复核。

## 安装

准备好 Node.js 24 或更新版本、PowerShell 7、支持本地插件市场的 Codex，以及已登录的原版 Windows Antigravity CLI **1.6.4**。插件只接受通过 SHA-512 校验的构建。安装包不含 CLI、账户或登录凭据。

**1. 找到 CLI。** 将 ZIP 解压到一个你信任且会长期保留的普通目录。进入含有 `.agents` 和 `plugins` 的根目录，打开 PowerShell 7。下列命令都从这里运行，无需 Git 或 `npm install`。

```powershell
node --version
codex --version
node .\plugins\agy-delegate\server\options.mjs find
```

**2. 确认路径并自检。** `find` 只列出 PATH 中的候选项。输入你核实过的 `agy.exe` 完整路径，不带引号。检查设置后亲自输入 `SAVE`。已有的 `AGY_CLI_PATH` 环境变量优先于保存的路径。

```powershell
$agy = Read-Host 'Full path to agy.exe (without quotes)'
node .\plugins\agy-delegate\server\options.mjs cli "$agy"
node .\plugins\agy-delegate\server\cli-runtime.mjs --doctor
```

确认 `cliDigest` 为 `verified`，且 `observer`、`temporaryRoot` 都为 `available`。离线自检不会验证登录或模型额度。若出现 `BINARY_CHANGED`，请停止安装并查看[兼容性说明](docs/runtime.md)，保留校验。

**3. 安装到 Codex。** 保留解压目录，它是本地插件市场的来源。

```powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add agy-delegate@agy-community
```

## 试用与授权

新开 Codex 会话。先试一句“检查 AGY Delegate 设置，不发送问题”。确认正常后，可以用这条公开问题体验咨询。

> 请向 AGY 咨询创意，只用公开摘要，为社区花园想三个名字。

真实咨询会把问题和获准的材料发送给 Google Antigravity，可能消耗你的订阅额度。只登记自己有权分享的普通、未受保护的目录。用户在本机终端确认项目和任务。长期角色规则仍需每次签发任务。完整阅读必须用 `documents` 列出文件，目录授权或行段授权无法代替。

0.2.1 可检索资料、设计测试并返回供审查的修改提案。它不会应用补丁或运行项目命令。不要把密钥、令牌或授权凭据放进问题、截图或反馈。详见[项目登记与撤销](docs/workspaces.md)、[全文阅读回执](docs/workspaces.md#document-reviews)和[安全边界](SECURITY.md)。

若读取返回 `EVIDENCE_DENIED`，先检查[项目目录限制](docs/workspaces.md#directory-limits)。例如，路径中任一级目录名为 `Build` 时，即使已登记项目，读取也会被拒绝。

## 可选设置

```powershell
node .\plugins\agy-delegate\server\options.mjs list
node .\plugins\agy-delegate\server\settings-ui.mjs --open
```

在面板右上角选择 **简体中文** 或 **English**，界面会立即切换。点击“保存”后重新连接插件，工具说明与新启动的命令行提示会使用已保存的语言。点击“取消”会放弃更改。恢复默认并保存会切回简体中文。

切换语言不会改变授权范围、错误码、命令参数或需要本人输入的确认口令。模型回答仍跟随提问语言。插件市场的静态简介不随设置切换。

在面板中为不同角色选择模型和推理强度。功能开关与模型选择分别生效。以下两条命令择一运行，确认保存后重新连接插件。

```powershell
node .\plugins\agy-delegate\server\options.mjs enable images
node .\plugins\agy-delegate\server\options.mjs disable images
```

- `images` 允许另行授权截图。图片需本人逐张复核。
- `auto` 允许配置自动分流。先在面板选择角色和策略。自动咨询依赖 Codex 选择插件技能，安装不会添加全局钩子。
- `quota` 提供额度观测，`background` 需要先开启 `quota`。Codex 额度读取依赖可识别的桌面端安装。动态分流缺少有效读数时会停止自动转交。
- `history` 可在本机保留最长 45 天的质量与返工记录。默认关闭，授权和任务防重记录另行保存。

## 更新、回退与卸载

先领取未完成的结果并确认旧任务退出。保留原安装包及设置备份。若不再使用，先[撤销项目授权](docs/workspaces.md#registration-and-task-approval)。以下命令同时移除本插件和本地市场。

```powershell
codex plugin remove agy-delegate@agy-community
codex plugin marketplace remove agy-community
```

换版时从另一个独立目录重新安装。卸载会保留用户目录下的 `.codex/agy-delegate`，无法撤回已发送的资料。

## 验证与许可

从根目录运行离线测试。测试使用合成资料，无需模型调用。

```powershell
node --test --test-concurrency=1 "tests/*.test.mjs"
```

[版本说明](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [MIT 许可证](LICENSE)

本项目由社区独立开发，与 OpenAI 和 Google 没有官方隶属关系。通过[官方 ACP 接口](https://antigravity.google/docs/ide/extensions/acp/)调用未经修改的 CLI。请使用自己的账号并遵守 [Antigravity 服务条款](https://antigravity.google/terms/)。

项目标识为 `Completist29/codex-agy-delegate`。插件代码采用 MIT 许可证，外部工具和服务遵循各自的许可与条款。
