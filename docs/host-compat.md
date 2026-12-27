# 宿主升级时怎么过一遍

宿主（DSH）升级后，几个插件要判断「接口有没有变、版本范围还收不收得下」。只跑一条命令，只看退出码。

```sh
node scripts/compat-all.mjs
```

- `--json`：机器可读
- `--quiet`：只在有问题时输出（给定时任务用）
- `--also <路径>`：补一个没挂成子模块的仓库，例如 `--also ..\某个插件仓库`

## 退出码即结论

| 退出码 | 含义 | 处理 |
|---|---|---|
| 0 | 全部 UNCHANGED | 什么都不用做；只在宿主版本号变了时回一句「宿主已升级到 X，接口未变」 |
| 10 | DRIFT：接口表面变了 | 逐仓库看差异行，判断是改名、挪服务，还是只是版本号变化；改代码或只推进参照 |
| 20 | OUT-OF-RANGE：宿主会拒载 | 最高优先级。改 `engines.dsh` 与 `@deepseek-ai/*` 的 peer 范围 |
| 30 | 无法判定 | 宿主路径不对、产物不完整或缺解析器，不要当成通过 |

## 改完一个仓库要做的验证

在**那个插件仓库里**：

```sh
node scripts/compat-probe.mjs
node test/compat-rules.test.mjs
node scripts/compat-probe.mjs --write-baseline   # 确认无误后再推进参照记录
```

然后按两段式提交：插件仓库 commit + push，再回主仓库提交指针。

## 已知误报与语义

- 宿主把客户端产物压成单行、字符串改用反引号时，旧探针会齐报 DRIFT；接口其实没变，先看是不是这个原因。
- 判定走 `includePrerelease: true`。按默认 semver 语义读 `^0.2.1-0` 会不会收下 `0.2.2-rc.x`，结论正好相反。
- 只改包版本号、接口未变的差异不计入 DRIFT，输出里会单独说明。

当前每个仓库的参照记录在它自己的 `dsh-baseline.json`，不在这个仓库里。

## DSH 0.4 桌面端的产物位置

- 0.4 桌面版把运行时放在 `app.asar` 内的 `dsh/` 目录（`dsh/node_modules/@deepseek-ai/<包>`）。探针按 `dsh-app-boot/package.json` 的实际位置确定运行时根目录，旧版把运行时放在归档根目录的布局仍可读。
- 探针优先使用 `DSH_NODE_EXECUTABLE` 所指向桌面端的 `resources/app.asar`，其次 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar`。如果旧安装还在 `C:/Program Files/DSH NEXT`，未更新的旧探针会先读到旧运行时。

## DSH 0.4 工作区存储 v3 的改动与插件处理

- 宿主侧 `Workspace` 不再有 `.path` 和 `.status()`。读取主目录改用 `ctx.workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`；只有旧宿主的回退分支读取 `workspace.path`。客户端收到的 `WorkspaceView` 仍带 `path`，它表示默认环境的主目录。
- 会话归属改为工作区显式记录会话 id，创建会话时的目录不再决定归属。`sessionController.create` 的 `workspaceId` 与 `cwd` 互斥：传 `workspaceId` 会在该工作区默认环境的主目录创建会话并加入工作区；只传 `cwd` 创建未分组会话，之后可调用 `workspace.attachSession(sessionId)`。已被其他工作区记录的会话再次挂载会以 `WorkspaceSessionOwnedError` 被拒绝。
- 归档仍有活动的会话时，`workspaceRegistry.archiveSession(sessionId)` 默认拒绝；调用方需要传 `{ stopActivity: true }`，或者先停止该会话的活动。
- `agents.create()` 只接受空会话，带 `seed`、`inheritedEventCount` 或 `meta.isSeeded` 会抛 `AGENT_INVALID_OPTIONS`。带历史的会话先用 `sessionData.create(sessionId, meta, { seed, inheritedEventCount })` 创建可写数据，再交给 `agents.createFromData(data, options)`；已有 `ReadonlySessionData` 时也可用 `data.fork(childId, { at, meta })`。
- 客户端工作区右键菜单的贡献项必须带 `id`；官方目录选择器的关联服务键名是 `remote:directoryPicker`，旧宿主仍是 `remote.directoryPicker`。
