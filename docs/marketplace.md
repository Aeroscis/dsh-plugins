# 集市条目格式

条目在 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的 `data/plugins/`，一个插件一个 YAML 文件，文件名由仓库和子路径推导。

## 普通条目（一个插件一个仓库）

```yaml
url: https://github.com/Aeroscis/dsh-workspace-manager
name: Aeroscis/dsh-workspace-manager
category: ui
description:
  en: 'One line, ends with a period.'
  zh: '一句话描述，以句号结尾。'
icon: https://raw.githubusercontent.com/Aeroscis/dsh-workspace-manager/main/assets/icon-180.png
```

文件名：`Aeroscis__dsh-workspace-manager.yml`。

## 两处「图标」不是同一件事

容易混，先分清：

| 看哪里 | 数据从哪来 | 缺了会怎样 |
| --- | --- | --- |
| 插件管理器的**插件行** | 宿主读包的 `exports` 导出：`./icon`（SVG/PNG/JPEG/WebP，≤256 KiB）与 `./locale/*.json` 里的 `meta.title` / `meta.description` | 显示默认图案，标题回落到包名 |
| 集市的**卡片** | 条目 yml 里的 `icon:` 字段，只能是 GitHub 托管**位图** | 回退到作者头像 |

所以一个插件可能「插件行有图标、集市卡片没有」——run-deck 与 temptask 长期就是这种状态：前者的 `icon.svg` 与 `locale/` 一直都在，只是条目里没写 `icon`；后者三样全缺。

写 `icon:` 时：

- 只收 `raw.githubusercontent.com` / `user-images.githubusercontent.com` / `camo.githubusercontent.com` / `github.com` 上的 `.png` `.jpg` `.jpeg` `.webp`，SVG 会被拒；
- 卡片约 96px 显示，方形图最清楚；
- 图放仓库里（`assets/icon-180.png`）、用 `/main/` 直链，别写会被下一次发版搞成 404 的 `latest/download/`；
- 这个文件不进 npm 包：`files` 白名单里不写 `assets`，市场从仓库默认分支读。

`assets/icon-180.png` 由 `icon.svg` 出图（180px、圆角外透明）。没有 cairo 时可以用无头浏览器截：

```powershell
# 把同一形状的 SVG 写成 180×180 的 HTML，再截透明底
msedge --headless=new --hide-scrollbars --default-background-color=00000000 `
  --force-device-scale-factor=5 --screenshot=tile.png --window-size=180,180 file:///.../tile.html
python -c "from PIL import Image; Image.open('tile.png').convert('RGBA').resize((180,180), Image.LANCZOS).save('assets/icon-180.png')"
```

5 倍超采样再降采样，圆角与 2px 描边的边缘才干净。

## monorepo 子包条目（多个插件一个仓库）

```yaml
url: https://github.com/Aeroscis/dsh-plugins/tree/main/plugins/dsh-workspace-manager
name: Aeroscis/dsh-plugins#dsh-workspace-manager
category: ui
```

文件名：`Aeroscis__dsh-plugins--plugins-dsh-workspace-manager.yml`（子路径的 `/` 换成 `-`）。

硬约束：

- 子包目录只能是 `plugins/`、`packages/`、`apps/` 之一——集市校验从这三处读 `dsh.bundle`。
- `screenshots.json` 放在子包目录里（`package.json` 旁边），路径相对该文件，不能以 `/` 开头、不能含 `..`。
- `icon` 若是绝对 URL，必须是 GitHub 托管（`raw.githubusercontent.com` 等），并指向子目录里的文件。
- 新仓库创建要满 1 天（CI 自动检查）。**没有提交数门槛**——贡献指南原话：历史长短反映开发习惯而非质量。
- 一个 PR 最多 3 条；同一个仓库的多个子包要拆成两个 PR。
- 定期扫描会标记「仓库消失 / 已归档 / 长期停更」的条目并移除，所以老仓库不能靠归档保住条目。
- 已发布 npm 包的 `repository` 必须指回条目里的仓库（monorepo 时 `repository.url` 指仓库、`directory` 指子包），映射自动采集，条目里不要手写 `npm:` 字段。
- 更新自己条目时只改自己那一条，README 由脚本生成，不要手改。

## 当前状态

三个插件各有独立仓库条目，均已合并进 `main`：

| 插件 | category | 条目 | 卡片 `icon` |
| --- | --- | --- | --- |
| workspace-manager | `ui` | `data/plugins/Aeroscis__dsh-workspace-manager.yml` | 有 |
| temptask | `session` | `data/plugins/Aeroscis__dsh-temptask.yml` | 有（PR [#19794](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/19794) 起） |
| run-deck | `dev` | `data/plugins/Aeroscis__dsh-run-deck.yml` | 有（同上） |

run-deck 那条经 PR [#16670](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/16670)
于 2026-11-18 16:53 UTC **直接合并，没有任何修改要求**（0 评论 / 0 评审 / 0 标签，`category` 与
中英描述均按提交原样保留）。时间线：14:36 UTC 提交 → 约 22 分钟 CI 全绿 → 约 2 小时 17 分后合并。

2026-11-29 补 `icon` 的 PR #19794 只动了 temptask 与 run-deck 两个文件，各加一行 `icon:`——
workspace-manager 那条本来就有，没有碰。

是否重指到主仓库子目录，等主仓库定型后再决定，重指本身不改 npm 版本。

## 详情页截图

截图声明放在插件自己的仓库里，不用提集市 PR：`package.json` 旁边一个 `screenshots.json`，
列出 1–8 个相对路径（相对该文件，不能以 `/` 开头、不能含 `..`），图片放 `assets/screenshots/`。

```json
[
  "assets/screenshots/sidebar.png"
]
```

- 市场从仓库的默认分支读（三个插件都是 `main`），所以改完要合并进 `main` 才生效，不必等发版；
  下一次站点构建自动带上。
- 这两个文件不进 npm 包：`files` 白名单里不要写 `assets` 与 `screenshots.json`，市场从 GitHub 取图。
- 不声明也能收录，市场会从 README 抽图；声明只控制展示哪几张、什么顺序。
- 现有：workspace-manager `assets/screenshots/panel.png`、temptask `assets/screenshots/sidebar.png`
  （侧边栏顶部「临时任务」那一行）、run-deck `assets/screenshots/bar.png`（输入框上方的启动条）。

## 合并后怎么验证条目真的上线了

三处都要看，不是只看 PR 变绿：

1. **条目文件在 main**：`raw.githubusercontent.com/.../main/data/plugins/<file>.yml`，内容与提交一致；
2. **生成的 README 有那一行**：`README.md`（英文）与 `README.zh.md`（中文）各一条，由他们的脚本生成；
3. **市场站点目录**：<https://awesome-dsh-plugin.github.io/awesome-dsh-plugin/catalog.json>
   的 `items[]` 里有该条目，字段含 `cat` / `added` / `npm: 1` / `cmd` / `href`。
   详情页形如 `/p/<owner>/<repo>/`。`npm: 1` 表示市场认到 npm 包，安装走预构建、免 `allowBuilds`。

`data/added-dates.json` 只有 600 多条、按 URL 索引，**不是全集**，查不到条目不代表没收录——
真正的权威是 `catalog.json`。

## 验证插件行图标真的生效

这条不经过集市，也不经过发版：宿主读的是装进来的包，所以改完只要有新代码被加载就能看到。
本地 link 安装的插件直接读源码目录，**不用发版**（见 `docs/` 里 [[live-plugin-checkouts]] 那类说明：
run-deck 直接指向本工作区子模块，temptask 与 workspace-manager 指向仓库外的旧克隆，改完要记得
把那份克隆也拉到新提交，否则加载的还是老的）。

离线复算宿主那套取数逻辑，不必开界面（在 profile 目录里跑，模块才能解析到 link 过来的包）：

```powershell
node -e "for (const s of ['@aeroscis/dsh-temptask','@aeroscis/dsh-run-deck']) {
  let f=null; try { f = import.meta.resolve(s + '/icon'); } catch { console.log(s, 'icon NOT EXPORTED'); continue }
  console.log(s, f)
}"
```

`ERR_PACKAGE_PATH_NOT_EXPORTED` 就是「`exports` 里没写」，不是文件不存在——这两种情况在源码目录里
看起来一模一样，所以 `scripts/check-pack.mjs` 里专门有一条检查核对 `exports` 与 locale 字段。

## 条目与代码要一致

市场评审会拿条目里的描述逐句核对代码，**夸大是打回的主要原因**。写 run-deck 那条时就踩到一次：
初稿写了「run / stop / rerun」，但 `rerun` 只存在于 `/run-deck` 命令与 tool 里，按钮条上点不了，
于是改成「点一下跑、再点停」。写条目时每个动词都要能在界面上按出来，别把宿主 API 的能力算进条目。
