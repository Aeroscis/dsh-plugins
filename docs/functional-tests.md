# 真实宿主功能测试

`scripts/functional-test.mjs` 启动一个隔离的真实 DSH 实例，验证四个已发布插件的宿主接口、持久化与真实浏览器界面，并在末尾重启宿主检查持久化结果。

## 运行方式

```sh
node scripts/functional-test.mjs
node scripts/functional-test.mjs --keep
node scripts/functional-test.mjs --report .dsh/functional-lab/report.json
node scripts/functional-test.mjs --no-ui
```

- 浏览器用例需要先在主仓库执行 `npm install` 安装 `playwright-core`。还需要本机有 Chromium：脚本优先使用 `playwright-core` 默认路径与 `ms-playwright` 缓存中已有的 Chromium，其次回退到系统 Edge 或 Chrome；也可以用 `DSH_FUNC_BROWSER` 指定浏览器可执行文件。缓存里没有可用浏览器时执行 `npx playwright-core install chromium`。
- 需要本机已安装 DSH Desktop。脚本优先读取 `DSH_NODE_EXECUTABLE` 与 `DSH_INSTALL_DIR`，未设置时按 Windows 默认安装目录查找。
- `pnpm` 需要在 `PATH` 上，真实 `dsh plugin --profile web add` 会用它安装本地 `link:` 依赖。
- 每次运行在系统临时目录创建新的 `DSH_HOME`，用真实 CLI 生成 `web` profile，安装本工作区的四个本地插件，以 `--port 0` 启动 `dsh web --no-open`。不读取、不修改用户的 `~/.dsh/profiles/desktop`。
- 通过带 token 的访问地址换取 cookie 后调用各插件的真实 HTTP 接口；断言依据包括接口返回值、隔离 `DSH_HOME` 下的 `workspace.json`、`tasks.json`、`machines.json`、run-deck 原始 PTY 日志以及重启后的读回结果。
- 界面用例启动无头 Chromium，用真实访问地址打开页面，按可见文字与插件自己的 class 名定位控件并点击。每个界面用例使用独立的浏览器上下文；`--no-ui` 可跳过这部分。
- 失败时默认保留隔离目录并打印路径；全部通过后按文件类型递归清理，遇到 pnpm 的目录联接只删除联接本身。

## 覆盖的用例

| 插件 | 用例 | 验证的真实行为 |
|---|---|---|
| 公共 | 准备隔离宿主 | 真实 CLI 生成 profile，四个插件以 `link:` 安装并启用，真实 Web 首页返回 200，四组 HTTP 接口可用 |
| machine-context | 检测与保存 | `/detect` 读到真实主机名；`/save`、`/service/save` 写入机器与服务，`/state` 与 `machines.json` 都能读回 |
| temptask | 新建与重新打开 | `/create` 在真实宿主创建目录、v3 工作区记录、默认环境与主目录；新会话在线并自动出现在工作区账目；`tasks.json` 记录任务；`/open` 复用同一条会话 |
| run-deck | 项目发现 | 在 temptask 创建的真实工作区写入清单后，`/refresh` 通过真实 `workspaceRegistry.environments` 发现项目与条目 |
| run-deck | 真实运行 | `/run` 在 PTY 中运行 `node -e`，状态变为 `exited`、退出码 0，原始 PTY 日志包含完整输出标记 |
| workspace-manager | 读取与原地重绑 | `/probe` 读到 v3 主目录；`moveDir:false` 的 `/relocate` 保留工作区 id、默认环境与排序，更新真实环境主目录，归档旧空会话并创建新的占位会话 |
| workspace-manager | 连同目录搬移 | `moveDir:true` 的 `/relocate` 实际重命名目录并保留文件内容，同样保留工作区 id 与默认环境，替换占位会话，`/probe` 返回新路径 |
| temptask | 无历史转正 | `/promote`（`carry:false`）搬走临时目录，删除旧临时工作区记录，建立正式工作区与环境，新会话自动计入正式工作区账目，旧临时会话进入归档 |
| 重启后 | 持久化读回 | 停止并重新启动同一隔离 `DSH_HOME` 的真实宿主：machine-context 读回机器与服务；temptask 读回任务记录；workspace-manager 看到迁移后的路径仍生效；run-deck 再次扫描到清单 |
| 浏览器界面 | 四个插件入口 | 无头 Chromium 打开真实页面，machine-context、temptask、workspace-manager、run-deck 的客户端入口都已渲染，浏览器控制台无报错 |
| 浏览器界面 | machine-context 面板 | 点击侧栏“机器上下文”，真实面板显示先前由后端保存的机器名、主机名、服务名与端口 |
| 浏览器界面 | temptask 新建 | 点击“新建临时任务”，后端出现新任务及其真实工作区记录、在线会话，侧栏出现对应任务行 |
| 浏览器界面 | workspace-manager 置顶 | 点开“工作区管理”面板，列出真实工作区；点击 `moved-task` 的置顶按钮后按钮变为“取消置顶”，管理面板与侧栏都把它排到第一位 |
| 浏览器界面 | run-deck 按钮运行 | 打开带清单的任务工作区新会话，“E2E echo” 按钮出现；点击后在目标工作区新会话名下产生真实 run，退出码 0，原始 PTY 日志包含输出标记，按钮恢复为可运行状态 |

## 没有覆盖的部分

以下功能仍未覆盖，不能把本脚本的全绿当作完整验收：

- 不调用任何模型：machine-context 的首步上下文注入与 `machine_context` 工具实际调用、temptask 带已完成对话历史的转正复刻（真实宿主的 `sessionData.create` 与 `agents.createFromData` 组合）以及孤儿会话修复都没有真实运行。
- 浏览器自动化目前覆盖四个插件的入口渲染与各一条真实交互；右键菜单、拖拽排序、设置页、目录选择器、弹窗里的全部按钮和移动端布局没有覆盖。
- 不覆盖旧版 DSH 宿主上的回退路径；旧宿主行为仍由各仓库的桩测试保证。
- 只在当前 Windows 机器与 DSH `0.4.0-rc.1` 上运行过；界面定位使用了该版本客户端的部分 class 名与中文文案，其他平台、语言与后续宿主版本需要重跑并调整定位器。
