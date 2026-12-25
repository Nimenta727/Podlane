# Podlane

在 VS Code 里并行管理多个编程 Agent，并用 VS Code 审阅它们改的代码。

> 开发中，还没有发布。基于 MIT 开源项目 [Orca](https://github.com/stablyai/orca) 1.4.320 的源码，与 Orca 官方无关。

做到哪了见 [PROGRESS.md](PROGRESS.md)，每一步的做法见 [PLAN.md](PLAN.md)。

## 目录

| 位置 | 内容 |
|---|---|
| `orca/` | Orca 的源码，去掉了手机端和大部分云端代码。我们的改动用 `Podlane:` 注释标出 |
| `extension/` | VS Code 插件：面板、后台服务、红绿对比 |
| `scripts/build.mjs` | 从 `orca/` 构建前端和后端，放到 `extension/runtime/` |
| `local/` | 只留在本机的资料：安装包、源码包、测试工具、旧记录。不进 GitHub |

## 约定

- 代码每次更新后，提交并推送到 GitHub，本地和云端保持一致。
- 不进 GitHub 的东西都放 `local/`，不散落在别处。

## 构建

需要 Node.js 24、pnpm 和 Git。Windows 还需要带 C++ 的 Visual Studio 和 Rust。

```bash
cd orca && pnpm install --frozen-lockfile --ignore-scripts && cd ..
node scripts/build.mjs          # 全部；只构建一部分用 web 或 server
cd extension && npm test
```

在 VS Code 里试用：打开 `extension/` 文件夹，按 F5。

## 许可证

本项目用 [MIT 许可证](LICENSE)。Orca 的版权归 Lovecast Inc.，许可证见 [orca/LICENSE](orca/LICENSE)。
