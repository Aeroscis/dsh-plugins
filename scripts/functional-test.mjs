#!/usr/bin/env node
/**
 * 真实宿主功能测试：启动隔离的 `dsh web`，装载本工作区四个已发布插件的本地 link，
 * 通过真实 HTTP 路由、宿主持久化存储与 PTY 验证核心功能，重启宿主检查持久化，
 * 最后用真实无头 Chromium 打开页面，点击按钮验证四个插件的界面。
 *
 * 不读取也不修改当前正在使用的 DSH_HOME：每次在系统临时目录新建 DSH_HOME，
 * 用真实 `dsh plugin --profile web add link:...` 安装本地插件，测试结束清理。
 *
 * 用法：
 *   node scripts/functional-test.mjs                    运行全部用例
 *   node scripts/functional-test.mjs --keep             结束后保留下隔离目录（排查失败）
 *   node scripts/functional-test.mjs --report out.json  把结果另存为 JSON
 *   node scripts/functional-test.mjs --no-ui            跳过浏览器界面用例
 *
 * 需要本机已安装 DSH Desktop，并且 `DSH_NODE_EXECUTABLE` / `DSH_INSTALL_DIR` 指向它，
 * 或者使用桌面端默认安装位置。`pnpm` 需要在 PATH 上，供 `dsh plugin add` 使用。
 *
 * 浏览器用例需要先在主仓库执行 `npm install`（安装 playwright-core），并准备一个 Chromium：
 * 优先使用已安装的 Playwright 浏览器缓存（可用 DSH_FUNC_BROWSER 指定可执行文件），
 * 没有缓存时回退到本机 Edge / Chrome。
 *
 * 不调用模型，因此仍不覆盖需要模型产生回合并调用工具的场景：
 * machine-context 的首步注入与工具真实调用、temptask 带已完成对话历史的转正复刻与孤儿修复。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_DIRS = ['dsh-machine-context', 'dsh-run-deck', 'dsh-temptask', 'dsh-workspace-manager']
const IS_WIN = process.platform === 'win32'
const argv = process.argv.slice(2)
const reportArg = argv.indexOf('--report')
const REPORT_PATH = reportArg >= 0 ? path.resolve(process.cwd(), argv[reportArg + 1] ?? '') : undefined
let keepLab = argv.includes('--keep')
const noUi = argv.includes('--no-ui')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pluginVersion(dir) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugins', dir, 'package.json'), 'utf8')).version
}

class CliError extends Error {
  constructor(message, result) {
    super(message)
    this.name = 'CliError'
    this.result = result
  }
}

/* ─────────────────────────────── 宿主定位 ─────────────────────────────── */

function resolveRuntime() {
  let exe = process.env.DSH_NODE_EXECUTABLE
  if (exe === undefined || !fs.existsSync(exe)) {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')
    const candidates = IS_WIN
      ? [
          path.join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
          path.join(process.env.ProgramFiles ?? 'C:/Program Files', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
        ]
      : []
    exe = candidates.find((candidate) => fs.existsSync(candidate))
  }
  if (exe === undefined || !fs.existsSync(exe)) {
    throw new Error('找不到 DSH Desktop 可执行文件。请设置 DSH_NODE_EXECUTABLE 指向实际的桌面端程序。')
  }
  const installDir =
    process.env.DSH_INSTALL_DIR ??
    path.join(path.dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
  return { exe, installDir, cli: path.join(installDir, 'lib', 'bin.js') }
}

/* ─────────────────────────────── 文件清理（不穿过 junction） ─────────────────────────────── */

function removeTree(target) {
  let stat
  try {
    stat = fs.lstatSync(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink()) {
    // pnpm/Windows 的目录联接：只删除链接本身，绝不递归进目标。
    try {
      fs.unlinkSync(target)
    } catch {
      fs.rmdirSync(target)
    }
    return
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) removeTree(path.join(target, name))
    fs.rmdirSync(target)
    return
  }
  try {
    fs.unlinkSync(target)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      fs.chmodSync(target, 0o666)
      fs.unlinkSync(target)
      return
    }
    throw error
  }
}

function pathKey(value) {
  const normalized = path.resolve(value)
  return IS_WIN ? normalized.toLowerCase() : normalized
}

function samePath(actual, expected) {
  return pathKey(actual) === pathKey(expected)
}

/* ─────────────────────────────── 测试记录 ─────────────────────────────── */

const results = []
let failed = 0

function section(title) {
  console.log(`\n${title}`)
}

async function test(name, fn) {
  const startedAt = Date.now()
  try {
    await fn()
    const durationMs = Date.now() - startedAt
    results.push({ name, status: 'passed', durationMs })
    console.log(`  ✓ ${name} (${durationMs} ms)`)
  } catch (error) {
    failed += 1
    const durationMs = Date.now() - startedAt
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    results.push({ name, status: 'failed', durationMs, error: detail })
    console.log(`  ✗ ${name} (${durationMs} ms)`)
    console.log(`      ${String(error?.message ?? error).split('\n')[0]}`)
  }
}

async function waitFor(check, { timeoutMs = 20_000, intervalMs = 250, label = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`等待超时：${label}${lastError === undefined ? '' : `（最后一次错误：${lastError.message}）`}`)
}

/* ─────────────────────────────── 主流程 ─────────────────────────────── */

const runtime = resolveRuntime()
const labRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-functional-'))
const labHome = path.join(labRoot, 'home')
const workspacesRoot = path.join(labRoot, 'workspaces')
fs.mkdirSync(labHome, { recursive: true })
fs.mkdirSync(workspacesRoot, { recursive: true })

const baseEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: labHome }
for (const key of ['DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_DESKTOP_DEFAULT_PROFILE']) delete baseEnv[key]

function runCli(args, timeout = 180_000) {
  const result = spawnSync(runtime.exe, ['--expose-internals', runtime.cli, ...args], {
    cwd: labHome,
    env: baseEnv,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  })
  if (result.error !== undefined) throw new CliError(`dsh ${args.join(' ')} 无法启动：${result.error.message}`, result)
  if (result.status !== 0) {
    throw new CliError(
      `dsh ${args.join(' ')} 退出码 ${String(result.status)}：\n${(result.stderr || result.stdout || '').slice(-4000)}`,
      result,
    )
  }
  return result.stdout ?? ''
}

function startHost(label) {
  const child = spawn(
    runtime.exe,
    ['--expose-internals', runtime.cli, '--profile', 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
    { cwd: labHome, env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  let exited
  const exitPromise = once(child, 'exit').then(([code, signal]) => {
    exited = { code, signal }
    return exited
  })
  const host = {
    child,
    label,
    get stdout() { return stdout },
    get stderr() { return stderr },
    async dispose() {
      if (exited !== undefined) return
      if (IS_WIN) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' })
      } else {
        child.kill('SIGTERM')
      }
      await Promise.race([exitPromise, sleep(10_000)])
      if (exited === undefined) {
        try { child.kill('SIGKILL') } catch { /* 已退出 */ }
        await Promise.race([exitPromise, sleep(5_000)])
      }
      await sleep(300)
    },
  }
  return { host, exitPromise }
}

async function hostReady(host) {
  const url = await waitFor(
    () => {
      const match = /dsh web: (https?:\/\/\S+)/.exec(host.stdout)
      if (match !== null) return match[1]
      if (host.child.exitCode !== null) {
        throw new Error(`宿主提前退出 code=${String(host.child.exitCode)}：${host.stderr.slice(-2000)}`)
      }
      return undefined
    },
    { timeoutMs: 60_000, intervalMs: 100, label: `${host.label} 打印访问地址` },
  )
  // 带 token 的地址用于换取认证 cookie，本身通常以 303 跳到站点根；Node 的 fetch
  // 不自动保存 cookie，所以先手动拿到 cookie，再带着它请求首页确认是真实 Web 应用。
  const page = await fetch(url, { redirect: 'manual' })
  assert.ok([200, 302, 303].includes(page.status), `${host.label} token 地址返回 ${page.status}，应可换取认证 cookie`)
  const rawCookies = typeof page.headers.getSetCookie === 'function'
    ? page.headers.getSetCookie()
    : [page.headers.get('set-cookie')].filter(Boolean)
  const cookie = rawCookies.map((value) => value.split(';', 1)[0]).join('; ')
  assert.ok(cookie.length > 0, `${host.label} 应返回认证 cookie`)
  const origin = new URL(url).origin
  const home = await fetch(`${origin}/`, { headers: { Cookie: cookie } })
  const html = await home.text()
  assert.equal(home.status, 200, `${host.label} 首页应返回 200`)
  assert.match(html, /__ModuleLoader__/u, `${host.label} 首页应是真实 DSH Web 应用`)
  host.url = url
  host.origin = origin
  host.api = async (route, { method = 'GET', body, timeoutMs = 30_000 } = {}) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`${origin}${route}`, {
        method,
        signal: controller.signal,
        headers: {
          Cookie: cookie,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`${method} ${route} → HTTP ${response.status}：${text.slice(0, 500)}`)
      try {
        return JSON.parse(text)
      } catch {
        throw new Error(`${method} ${route} 返回的不是 JSON：${text.slice(0, 300)}`)
      }
    } finally {
      clearTimeout(timer)
    }
  }
  return host
}

function readWorkspaceStore() {
  return JSON.parse(fs.readFileSync(path.join(labHome, 'storages', 'workspace.json'), 'utf8'))
}

function readTasksFile() {
  return JSON.parse(fs.readFileSync(path.join(labHome, 'plugin-data', 'dsh-temptask', 'tasks.json'), 'utf8'))
}

/* ─────────────────────────────── 真实浏览器 ─────────────────────────────── */

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * 选一个真实 Chromium 可执行文件。playwright-core 自带的版本号对应的下载可能不在本机，
 * 而 Playwright 缓存里常有其他 revision 的 Chromium；先试默认，再扫缓存目录，最后回退系统浏览器。
 */
function findBrowserExecutable(chromium) {
  const explicit = process.env.DSH_FUNC_BROWSER
  if (explicit !== undefined && explicit.length > 0) return isFile(explicit) ? explicit : undefined
  const candidates = []
  try {
    candidates.push(chromium.executablePath())
  } catch {
    /* 没有默认路径时继续找缓存与系统浏览器 */
  }
  const cacheDirs = []
  if (typeof process.env.PLAYWRIGHT_BROWSERS_PATH === 'string' && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    cacheDirs.push(process.env.PLAYWRIGHT_BROWSERS_PATH)
  }
  if (IS_WIN) {
    cacheDirs.push(path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright'))
  } else if (process.platform === 'darwin') {
    cacheDirs.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'))
  } else {
    cacheDirs.push(path.join(os.homedir(), '.cache', 'ms-playwright'))
  }
  const relativeByPlatform = IS_WIN
    ? [['chrome-win64', 'chrome.exe'], ['chrome-win', 'chrome.exe']]
    : process.platform === 'darwin'
      ? [['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'], ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium']]
      : [['chrome-linux', 'chrome'], ['chrome-linux64', 'chrome']]
  for (const dir of cacheDirs) {
    let names = []
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    const revisions = names
      .filter((name) => /^chromium-\d+$/u.test(name))
      .sort((left, right) => Number(right.split('-')[1]) - Number(left.split('-')[1]))
    for (const revision of revisions) {
      for (const relative of relativeByPlatform) candidates.push(path.join(dir, revision, ...relative))
    }
  }
  if (IS_WIN) {
    const roots = [
      process.env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)',
      process.env.ProgramFiles ?? 'C:/Program Files',
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
    ]
    for (const root of roots) {
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge')
  }
  return candidates.find((candidate) => typeof candidate === 'string' && isFile(candidate))
}

/**
 * 新隔离 profile 首次打开会先弹预览版说明，关闭后又会弹登录提示。
 * 它们都不是插件的一部分；按可见文字点掉，让测试进入真正的插件界面。
 */
async function dismissWelcome(page) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const preview = page.getByRole('button', { name: /^(继续|Continue)$/u })
    if (await preview.isVisible().catch(() => false)) {
      await preview.click()
      await page.waitForTimeout(700)
      continue
    }
    const loginClose = page.getByRole('dialog', { name: /开始使用|Get started/u }).getByRole('button', { name: /^(关闭|Close)$/u })
    if (await loginClose.isVisible().catch(() => false)) {
      await loginClose.click()
      await page.waitForTimeout(400)
      continue
    }
    if (attempt === 0) {
      await page.waitForTimeout(500)
      continue
    }
    break
  }
}

async function openUiPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
  const page = await context.newPage()
  const errors = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text().slice(0, 300)}`)
  })
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message.slice(0, 300)}`))
  await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  // 工作区管理按钮由 dsh-workspace-manager 的真实客户端产物注册；它出现说明客户端插件都加载了。
  await page.getByRole('button', { name: '打开工作区管理', exact: true }).waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForTimeout(900)
  await dismissWelcome(page)
  return { context, page, errors }
}

async function withUiPage(browser, fn) {
  const { context, page, errors } = await openUiPage(browser)
  try {
    await fn(page, errors)
  } finally {
    await context.close()
  }
}

let host
let uiBrowser
let reportMeta = {}

try {
  console.log(`隔离目录  ${labRoot}`)
  console.log(`宿主程序  ${runtime.exe}`)

  section('准备隔离的真实宿主')
  await test('用真实 dsh CLI 初始化 web profile 并用 link: 安装四个本地插件', async () => {
    runCli(['web', '--help']) // 第一次调用按内置模板生成 profiles/web
    const specs = PLUGIN_DIRS.map((name) => `link:${path.join(REPO_ROOT, 'plugins', name).replaceAll('\\', '/')}`)
    runCli(['plugin', '--profile', 'web', 'add', ...specs])
    const manifest = JSON.parse(fs.readFileSync(path.join(labHome, 'profiles', 'web', 'package.json'), 'utf8'))
    for (const name of PLUGIN_DIRS) {
      const packageName = {
        'dsh-machine-context': 'dsh-machine-context',
        'dsh-run-deck': 'dsh-run-deck',
        'dsh-temptask': '@aeroscis/dsh-temptask',
        'dsh-workspace-manager': '@aeroscis/dsh-workspace-manager',
      }[name]
      assert.match(String(manifest.dependencies[packageName]), /^link:/u, `${packageName} 应以 link: 安装`)
      assert.ok(manifest.dsh.profile.bundles.includes(packageName), `${packageName} 应已加入启用列表`)
    }
  })

  const started = startHost('第 1 次启动')
  host = started.host
  try {
    await hostReady(host)
    reportMeta = { labHome, firstUrl: host.url.replace(/token=[^&]+/u, 'token=<redacted>') }
  } catch (error) {
    await host.dispose()
    throw new Error(`真实宿主启动失败：${error.message}\n--- stdout ---\n${host.stdout.slice(-3000)}\n--- stderr ---\n${host.stderr.slice(-5000)}`)
  }

  await test('真实宿主页面与四个本地插件的 HTTP 接口都已就绪', async () => {
    const [machine, temptask, runDeck, workspaceManager] = await Promise.all([
      host.api('/dsh-machine-context/api/state'),
      host.api('/dsh-temptask/api/state'),
      host.api('/dsh-run-deck/api/state'),
      host.api('/dsh-workspace-manager/api/capabilities'),
    ])
    assert.equal(machine.ok, true)
    assert.equal(machine.state.machines.length, 0, '新隔离宿主不应带有机器记录')
    assert.equal(temptask.ok, true)
    assert.equal(temptask.pluginVersion, pluginVersion('dsh-temptask'))
    assert.equal(runDeck.ok, true)
    assert.equal(runDeck.pluginVersion, pluginVersion('dsh-run-deck'))
    assert.equal(runDeck.capabilities.subprocess, true, 'run-deck 应看到真实 subprocess 服务')
    assert.equal(workspaceManager.ok, true)
  })

  /* ── machine-context ─────────────────────────────────────────────── */
  let machineId
  section('machine-context：真实检测、写入机器与服务、持久化')
  await test('调用真实 /detect 读取本机事实', async () => {
    const detected = await host.api('/dsh-machine-context/api/detect')
    assert.equal(detected.ok, true)
    assert.equal(typeof detected.facts.hostname, 'string')
    assert.ok(detected.facts.hostname.length > 0, '应识别到当前系统主机名')
  })
  await test('经真实路由保存机器与服务，并写入隔离 DSH_HOME 的 machines.json', async () => {
    const saved = await host.api('/dsh-machine-context/api/save', {
      method: 'POST',
      body: {
        machine: {
          name: 'E2E 测试机', hostname: 'e2e-host', role: 'workstation', os: 'TestOS', arch: 'x64',
          purpose: 'automated functional test', notes: 'E2E marker', tags: ['e2e', 'automation'],
        },
      },
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.machine.name, 'E2E 测试机')
    machineId = saved.machine.id
    const service = await host.api('/dsh-machine-context/api/service/save', {
      method: 'POST',
      body: {
        machineId,
        service: { name: 'e2e-api', kind: 'http', protocol: 'http', port: '18080', endpoint: 'http://127.0.0.1:18080', description: 'E2E service' },
      },
    })
    assert.equal(service.ok, true)
    assert.equal(service.created, true)
    const state = await host.api('/dsh-machine-context/api/state')
    const machine = state.state.machines.find((row) => row.id === machineId)
    assert.ok(machine, '真实 /state 应读回刚保存的机器')
    assert.equal(machine.hostname, 'e2e-host')
    assert.equal(machine.services.length, 1)
    assert.equal(machine.services[0].name, 'e2e-api')
    const disk = JSON.parse(fs.readFileSync(path.join(labHome, 'plugin-data', 'dsh-machine-context', 'machines.json'), 'utf8'))
    const stored = disk.machines.find((row) => row.id === machineId)
    assert.ok(stored, 'machines.json 应写入机器记录')
    assert.equal(stored.services.length, 1)
  })

  /* ── temptask ─────────────────────────────────────────────────────── */
  let taskForDeck
  const createTask = async () => {
    const created = await host.api('/dsh-temptask/api/create', { method: 'POST', body: {} })
    assert.equal(created.ok, true, `新建任务失败：${created.message ?? ''}`)
    return created
  }
  section('temptask：真实工作区 v3、真实会话挂账、任务文件')
  await test('新建任务在真实宿主创建目录、v3 工作区与在线会话并加入账目', async () => {
    taskForDeck = await createTask()
    const { task, sessionId, workspaceId } = taskForDeck
    assert.equal(taskForDeck.workspaceCreated, true)
    assert.ok(typeof sessionId === 'string' && sessionId.length > 0)
    assert.equal(fs.statSync(task.path).isDirectory(), true, '任务目录应真实存在')
    assert.equal(task.live, true, '新建会话应处于在线状态')
    assert.equal(task.running, false)
    assert.ok(task.sessionIds.includes(sessionId), '任务视图应看到新会话在账目里')
    const store = readWorkspaceStore()
    assert.equal(store.unit.name, 'workspace')
    assert.equal(store.unit.version, 3, '真实宿主存储应是工作区 v3')
    const record = store.tables.workspaces[workspaceId]
    assert.ok(record, '真实 workspace.json 应有该工作区记录')
    assert.ok(record.sessionIds.includes(sessionId), '真实工作区记录应包含该会话 id')
    const environment = store.tables.environments[record.defaultEnvironmentId]
    assert.ok(environment, '真实 workspace.json 应有其默认环境')
    assert.equal(environment.resources[0].kind, 'dir')
    assert.ok(samePath(environment.resources[0].path, task.path), '环境主目录应是任务目录')
    const disk = readTasksFile()
    assert.ok(disk.tasks.some((row) => row.id === task.id && row.sessionId === sessionId), 'tasks.json 应写入任务')
  })
  await test('重新打开任务复用同一条在线会话且不产生重复归属', async () => {
    const opened = await host.api('/dsh-temptask/api/open', { method: 'POST', body: { id: taskForDeck.task.id } })
    assert.equal(opened.ok, true, `打开任务失败：${opened.message ?? ''}`)
    assert.equal(opened.reused, true)
    assert.equal(opened.sessionId, taskForDeck.sessionId)
    const state = await host.api('/dsh-temptask/api/state')
    const task = state.tasks.find((row) => row.id === taskForDeck.task.id)
    assert.ok(task)
    assert.equal(task.workspaceId, taskForDeck.workspaceId)
    assert.ok(task.sessionIds.includes(taskForDeck.sessionId))
  })

  /* ── run-deck ─────────────────────────────────────────────────────── */
  let deckProjectRoot
  section('run-deck：真实工作区扫描、真实 PTY 运行与输出')
  await test('在 temptask 创建的真实工作区里写入清单，/refresh 能扫描到条目', async () => {
    const manifestDir = path.join(taskForDeck.task.path, '.dsh', 'run-deck')
    fs.mkdirSync(manifestDir, { recursive: true })
    fs.writeFileSync(
      path.join(manifestDir, 'run.json'),
      `${JSON.stringify({
        version: '2.0.0',
        tasks: [{
          label: 'E2E echo', command: 'node', args: ['-e', "console.log('RUN_DECK_E2E_OK')"],
          options: { cwd: '${workspaceFolder}' },
        }],
      }, null, 2)}\n`,
      'utf8',
    )
    const refreshed = await host.api('/dsh-run-deck/api/refresh', { method: 'POST', body: {} })
    assert.equal(refreshed.ok, true)
    const project = refreshed.projects.find((row) => row.entries.some((entry) => entry.id === 'e2e-echo'))
    assert.ok(project, 'run-deck 应通过真实 workspaceRegistry 发现任务工作区里的清单')
    assert.ok(samePath(project.root, taskForDeck.task.path), '项目根应是真实工作区主目录')
    assert.ok(samePath(project.configFile, path.join(taskForDeck.task.path, '.dsh', 'run-deck', 'run.json')))
    deckProjectRoot = project.root
    const state = await host.api('/dsh-run-deck/api/state')
    assert.ok(state.projects.some((row) => row.root === deckProjectRoot && row.entries.some((entry) => entry.id === 'e2e-echo')))
  })
  await test('经真实 /run 在 PTY 里执行条目，退出码 0 且输出包含标记', async () => {
    const startedRun = await host.api('/dsh-run-deck/api/run', {
      method: 'POST',
      body: { projectRoot: deckProjectRoot, entryId: 'e2e-echo', sessionId: taskForDeck.sessionId },
    })
    assert.equal(startedRun.ok, true, `启动失败：${startedRun.message ?? ''}`)
    assert.ok(typeof startedRun.runId === 'string' && startedRun.runId.length > 0)
    const finalRun = await waitFor(
      async () => {
        const state = await host.api('/dsh-run-deck/api/state')
        const row = state.runs.find((run) => run.runId === startedRun.runId)
        return row !== undefined && row.status !== 'running' ? row : undefined
      },
      { timeoutMs: 30_000, intervalMs: 300, label: 'run-deck 进程退出并写回状态' },
    )
    assert.equal(finalRun.status, 'exited')
    assert.equal(finalRun.exitCode, 0)
    const logText = fs.readFileSync(finalRun.logFile, 'utf8')
    assert.ok(logText.includes('RUN_DECK_E2E_OK'), '真实 PTY 日志应包含命令输出的完整标记')
    // Windows ConPTY 的初始化清屏序列可能覆盖状态尾部里的前几个字符（原始日志仍完整），
    // 所以状态栏只断言末尾独一无二的片段，不要求整行与原始输出逐字相同。
    const tailText = (finalRun.tail ?? []).join('\n')
    assert.ok(tailText.includes('E2E_OK'), `状态里的输出尾部应包含命令输出片段；实际：${JSON.stringify(tailText.slice(-120))}`)
  })

  /* ── workspace-manager ────────────────────────────────────────────── */
  section('workspace-manager：真实 v3 工作区原地重绑、整目录搬移')
  let movedWorkspaceId
  const movedTask = await createTask()
  const originalOrder = readWorkspaceStore().global.workspaceIds
  const rebindTarget = path.join(workspacesRoot, 'rebind-target')
  const moveParent = path.join(workspacesRoot, 'move-parent')
  const movedTarget = path.join(moveParent, 'moved-task')
  fs.mkdirSync(rebindTarget, { recursive: true })
  fs.writeFileSync(path.join(rebindTarget, 'marker.txt'), 'relocated target', 'utf8')
  fs.mkdirSync(moveParent, { recursive: true })
  let envIdBefore
  let plainSessionAfterRebind

  await test('真实 /probe 通过 environments.mainDirectory 读到 v3 工作区主目录', async () => {
    const probe = await host.api(`/dsh-workspace-manager/api/probe?workspaceId=${encodeURIComponent(movedTask.workspaceId)}`)
    assert.equal(probe.ok, true)
    assert.ok(samePath(probe.path, movedTask.task.path))
    assert.equal(probe.dirExists, true)
    assert.equal(probe.isDirectory, true)
    assert.ok(probe.sessionCount >= 1)
    const record = readWorkspaceStore().tables.workspaces[movedTask.workspaceId]
    envIdBefore = record.defaultEnvironmentId
  })
  await test('原地重绑到已存在目录：工作区 id/默认环境不变，环境主目录与真实存储同步更新', async () => {
    const relocated = await host.api('/dsh-workspace-manager/api/relocate', {
      method: 'POST',
      timeoutMs: 60_000,
      body: { workspaceId: movedTask.workspaceId, targetPath: rebindTarget, moveDir: false, carry: true, confirm: true },
    })
    assert.equal(relocated.ok, true, `重绑失败：${relocated.message ?? ''}`)
    assert.equal(relocated.inPlace, true)
    assert.equal(relocated.moved, false)
    assert.equal(relocated.oldWorkspaceId, movedTask.workspaceId)
    assert.equal(relocated.newWorkspaceId, movedTask.workspaceId, 'v3 原地迁移不应更换工作区 id')
    assert.ok(samePath(relocated.from, movedTask.task.path))
    assert.ok(samePath(relocated.to, rebindTarget))
    assert.ok(relocated.archived >= 1, '旧的空会话应被归档')
    assert.ok(relocated.canceled >= 1)
    assert.ok(typeof relocated.createdPlainSessionId === 'string' && relocated.createdPlainSessionId.length > 0, '应为新主目录创建占位会话')
    plainSessionAfterRebind = relocated.createdPlainSessionId
    assert.equal(fs.existsSync(movedTask.task.path), true, '只重绑时旧目录不被删除')
    assert.equal(fs.readFileSync(path.join(rebindTarget, 'marker.txt'), 'utf8'), 'relocated target')

    const store = readWorkspaceStore()
    const record = store.tables.workspaces[movedTask.workspaceId]
    assert.ok(record, '真实存储应保留同一工作区 id')
    assert.equal(record.defaultEnvironmentId, envIdBefore, '默认环境 id 不变')
    assert.equal(record.title, 'rebind-target')
    assert.ok(record.sessionIds.includes(plainSessionAfterRebind), '新占位会话应计入工作区账目')
    assert.ok(!record.sessionIds.includes(movedTask.sessionId), '已归档的旧会话应移出账目')
    const environment = store.tables.environments[envIdBefore]
    assert.ok(samePath(environment.resources[0].path, rebindTarget), '默认环境主目录应更新为落点')
    assert.ok(store.global.archivedSessionIds.includes(movedTask.sessionId))
    assert.deepEqual(store.global.workspaceIds, originalOrder, '工作区排序应保持不变')
  })
  await test('连同目录搬移：真实文件移动到新路径，原地更新环境并替换占位会话', async () => {
    const relocated = await host.api('/dsh-workspace-manager/api/relocate', {
      method: 'POST',
      timeoutMs: 60_000,
      body: { workspaceId: movedWorkspaceId ?? movedTask.workspaceId, targetPath: movedTarget, moveDir: true, carry: true, confirm: true },
    })
    assert.equal(relocated.ok, true, `搬移失败：${relocated.message ?? ''}`)
    assert.equal(relocated.inPlace, true)
    assert.equal(relocated.moved, 'rename')
    assert.equal(relocated.newWorkspaceId, movedTask.workspaceId)
    assert.ok(samePath(relocated.from, rebindTarget))
    assert.ok(samePath(relocated.to, movedTarget))
    assert.ok(relocated.archived >= 1)
    assert.ok(typeof relocated.createdPlainSessionId === 'string' && relocated.createdPlainSessionId.length > 0)
    assert.equal(fs.existsSync(rebindTarget), false, '勾选搬移后旧目录应已不在原处')
    assert.equal(fs.statSync(movedTarget).isDirectory(), true)
    assert.equal(fs.readFileSync(path.join(movedTarget, 'marker.txt'), 'utf8'), 'relocated target', '目录内容应随目录一起移动')

    const store = readWorkspaceStore()
    const record = store.tables.workspaces[movedTask.workspaceId]
    assert.ok(record)
    assert.equal(record.defaultEnvironmentId, envIdBefore)
    assert.equal(record.title, 'moved-task')
    assert.ok(record.sessionIds.includes(relocated.createdPlainSessionId))
    assert.ok(!record.sessionIds.includes(plainSessionAfterRebind), '上一次的占位会话应归档并移出账目')
    assert.ok(samePath(store.tables.environments[envIdBefore].resources[0].path, movedTarget))
    assert.ok(store.global.archivedSessionIds.includes(plainSessionAfterRebind))
    assert.deepEqual(store.global.workspaceIds, originalOrder)
    movedWorkspaceId = movedTask.workspaceId

    const probe = await host.api(`/dsh-workspace-manager/api/probe?workspaceId=${encodeURIComponent(movedWorkspaceId)}`)
    assert.equal(probe.ok, true)
    assert.ok(samePath(probe.path, movedTarget))
    assert.equal(probe.dirExists, true)
    assert.equal(probe.sessionCount, record.sessionIds.length)
  })

  /* ── temptask 转正 ────────────────────────────────────────────────── */
  section('temptask：真实转正（搬目录、建正式工作区、旧会话归档）')
  let promoted
  let promoteTarget
  let promoteParent
  await test('转正无历史的真实任务：目录搬移、新工作区落地、占位会话按 workspaceId 挂账', async () => {
    const task = await createTask()
    promoteParent = path.join(workspacesRoot, 'promoted-parent')
    promoteTarget = path.join(promoteParent, 'formal-e2e')
    fs.mkdirSync(promoteParent, { recursive: true })
    promoted = await host.api('/dsh-temptask/api/promote', {
      method: 'POST',
      timeoutMs: 90_000,
      body: { id: task.task.id, name: 'formal-e2e', parentDir: promoteParent, carry: false, open: false, confirm: true },
    })
    assert.equal(promoted.ok, true, `转正失败：${promoted.message ?? ''}`)
    assert.equal(promoted.historyCarried, false)
    assert.deepEqual(promoted.sessionsCarried, [])
    assert.equal(promoted.moved, 'rename')
    assert.ok(promoted.sessionsArchived >= 1)
    assert.ok(promoted.sessionsCanceled >= 1)
    assert.notEqual(promoted.workspaceId, task.workspaceId)
    assert.ok(typeof promoted.sessionId === 'string' && promoted.sessionId.length > 0)
    assert.ok(samePath(promoted.from, task.task.path))
    assert.ok(samePath(promoted.to, promoteTarget))
    assert.equal(fs.existsSync(task.task.path), false, '转正后临时目录应已搬走')
    assert.equal(fs.statSync(promoteTarget).isDirectory(), true, '正式目录应真实存在')

    const state = await host.api('/dsh-temptask/api/state')
    assert.ok(!state.tasks.some((row) => row.id === task.task.id), '已转正任务应从临时任务列表移除')
    const disk = readTasksFile()
    assert.ok(!disk.tasks.some((row) => row.id === task.task.id), 'tasks.json 应移除已转正任务')
    const store = readWorkspaceStore()
    assert.equal(store.tables.workspaces[task.workspaceId], undefined, '旧临时工作区记录应删除')
    const record = store.tables.workspaces[promoted.workspaceId]
    assert.ok(record, '真实存储应有正式工作区记录')
    assert.equal(record.title, 'formal-e2e')
    assert.deepEqual(record.sessionIds, [promoted.sessionId], '新会话应自动挂在正式工作区账目下')
    const environment = store.tables.environments[record.defaultEnvironmentId]
    assert.ok(samePath(environment.resources[0].path, promoteTarget))
    assert.ok(store.global.archivedSessionIds.includes(task.sessionId), '旧临时会话应归档')
    assert.ok(!store.global.workspaceIds.includes(task.workspaceId))
  })

  /* ── 重启持久化 ───────────────────────────────────────────────────── */
  section('重启真实宿主：检查真实持久化状态')
  const oldHost = host
  await oldHost.dispose()
  const second = startHost('第 2 次启动')
  host = second.host
  try {
    await hostReady(host)
  } catch (error) {
    await host.dispose()
    throw new Error(`真实宿主第二次启动失败：${error.message}\n--- stdout ---\n${host.stdout.slice(-3000)}\n--- stderr ---\n${host.stderr.slice(-5000)}`)
  }
  await test('重启后 machine-context 从 machines.json 读回机器与服务', async () => {
    const state = await host.api('/dsh-machine-context/api/state')
    const machine = state.state.machines.find((row) => row.id === machineId)
    assert.ok(machine, '重启后应仍有已保存的机器')
    assert.equal(machine.name, 'E2E 测试机')
    assert.equal(machine.services.length, 1)
    assert.equal(machine.services[0].name, 'e2e-api')
  })
  await test('重启后 temptask 读回 tasks.json，且 workspace-manager 看到迁移后的落点仍生效', async () => {
    const state = await host.api('/dsh-temptask/api/state')
    const task = state.tasks.find((row) => row.id === taskForDeck.task.id)
    assert.ok(task, '重启后临时任务记录仍应存在')
    assert.equal(task.workspaceId, taskForDeck.workspaceId)
    const probe = await host.api(`/dsh-workspace-manager/api/probe?workspaceId=${encodeURIComponent(movedWorkspaceId)}`)
    assert.equal(probe.ok, true)
    assert.ok(samePath(probe.path, movedTarget), '重启后迁移后的主目录仍应生效')
    assert.equal(probe.title, 'moved-task')
    const store = readWorkspaceStore()
    assert.ok(store.tables.workspaces[promoted.workspaceId]?.sessionIds.includes(promoted.sessionId), '重启后正式工作区与会话账目仍保留')
    assert.equal(fs.statSync(promoteTarget).isDirectory(), true)
  })
  await test('重启后 run-deck 再次通过真实 v3 工作区扫描到任务工作区里的清单', async () => {
    const refreshed = await host.api('/dsh-run-deck/api/refresh', { method: 'POST', body: {} })
    assert.equal(refreshed.ok, true)
    const project = refreshed.projects.find((row) => row.entries.some((entry) => entry.id === 'e2e-echo'))
    assert.ok(project, '重启后仍应扫描到 run-deck 清单')
    assert.ok(samePath(project.root, taskForDeck.task.path))
  })

  /* ── 真实浏览器界面 ───────────────────────────────────────────────── */
  if (noUi) {
    console.log('\n真实浏览器界面：已按 --no-ui 跳过')
  } else {
    section('真实浏览器界面（Playwright + 无头 Chromium）')
    await test('启动真实 Chromium 打开隔离宿主页面，四个插件的界面入口都已渲染', async () => {
      const { chromium } = await import('playwright-core')
      const executablePath = findBrowserExecutable(chromium)
      assert.ok(executablePath, '找不到 Chromium：先在主仓库 npm install，再准备 Playwright Chromium 缓存，或设置 DSH_FUNC_BROWSER 指向本机 Chrome/Edge')
      uiBrowser = await chromium.launch({ executablePath, headless: true })
      await withUiPage(uiBrowser, async (page, errors) => {
        assert.match(await page.title(), /DeepSeek Harness/u)
        await page.getByRole('button', { name: '机器上下文', exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
        await page.getByRole('button', { name: '新建临时任务', exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
        await page.getByRole('button', { name: '打开工作区管理', exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
        const runDeckBar = page.locator('.__ru_host')
        await runDeckBar.waitFor({ state: 'visible', timeout: 10_000 })
        assert.match(await runDeckBar.innerText(), /完整信息|E2E echo/u, 'run-deck 浮动条应真实渲染')
        assert.deepEqual(errors, [])
      })
    })

    if (uiBrowser !== undefined) {
      await test('界面：machine-context 点击侧栏入口打开真实面板并显示后端保存的机器与服务', async () => {
        await withUiPage(uiBrowser, async (page, errors) => {
          await page.getByRole('button', { name: '机器上下文', exact: true }).click()
          const panel = page.locator('.mc-panel').first()
          await panel.waitFor({ state: 'visible', timeout: 10_000 })
          await page.locator('.mc-machine-name', { hasText: 'E2E 测试机' }).first().waitFor({ state: 'visible', timeout: 10_000 })
          await page.locator('.mc-service-child-name', { hasText: 'e2e-api' }).first().waitFor({ state: 'visible', timeout: 10_000 })
          const text = await panel.innerText()
          assert.match(text, /E2E 测试机/u)
          assert.match(text, /e2e-host/u)
          assert.match(text, /e2e-api/u)
          assert.match(text, /18080/u)
          assert.deepEqual(errors, [])
        })
      })

      await test('界面：temptask 点击“新建临时任务”后，侧栏出现新任务且后端创建真实工作区与会话', async () => {
        await withUiPage(uiBrowser, async (page, errors) => {
          const before = await host.api('/dsh-temptask/api/state')
          const beforeIds = new Set(before.tasks.map((row) => row.id))
          await page.getByRole('button', { name: '新建临时任务', exact: true }).click()
          const created = await waitFor(
            async () => {
              const state = await host.api('/dsh-temptask/api/state')
              return state.tasks.find((row) => !beforeIds.has(row.id))
            },
            { timeoutMs: 15_000, intervalMs: 250, label: '浏览器点击后后端出现新任务' },
          )
          assert.ok(typeof created.workspaceId === 'string' && created.workspaceId.length > 0)
          assert.ok(typeof created.sessionId === 'string' && created.sessionId.length > 0)
          assert.equal(fs.statSync(created.path).isDirectory(), true, 'UI 创建的任务目录应真实存在')
          const record = readWorkspaceStore().tables.workspaces[created.workspaceId]
          assert.ok(record, 'UI 创建的任务应在真实 workspace.json 中有 v3 记录')
          assert.ok(record.sessionIds.includes(created.sessionId), 'UI 创建的真实会话应自动挂在工作区下')
          const sidebarRow = page.locator('.wnFoaW_projectRow', { hasText: created.title }).first()
          await sidebarRow.waitFor({ state: 'visible', timeout: 15_000 })
          assert.ok((await sidebarRow.innerText()).includes(created.title))
          assert.deepEqual(errors, [])
        })
      })

      await test('界面：workspace-manager 面板列出真实工作区，点击置顶后该行升到首位并变为“取消置顶”', async () => {
        await withUiPage(uiBrowser, async (page, errors) => {
          await page.getByRole('button', { name: '打开工作区管理', exact: true }).click()
          const card = page.locator('.wsm-card').first()
          await card.waitFor({ state: 'visible', timeout: 10_000 })
          const titles = card.locator('.wsm-row-title')
          await waitFor(async () => (await titles.count()) >= 3, { timeoutMs: 10_000, label: '工作区管理面板列出真实工作区' })
          const beforeTitles = (await titles.allInnerTexts()).map((value) => value.trim())
          for (const expected of ['formal-e2e', 'moved-task', taskForDeck.task.title]) {
            assert.ok(beforeTitles.includes(expected), `面板应列出真实工作区 ${expected}；实际：${JSON.stringify(beforeTitles)}`)
          }
          const movedRow = card.locator('.wsm-row', { hasText: 'moved-task' }).first()
          const pin = movedRow.locator('.wsm-pin').first()
          assert.equal(await pin.getAttribute('aria-label'), '置顶')
          await movedRow.hover()
          await pin.click()
          await waitFor(async () => (await pin.getAttribute('aria-label')) === '取消置顶', {
            timeoutMs: 5_000, intervalMs: 100, label: '置顶按钮状态切换',
          })
          // 按钮状态与列表重排可能不是同一个渲染帧，等管理面板和侧栏都真正把该行排到第一位。
          await waitFor(
            async () => {
              const panelOrder = (await titles.allInnerTexts()).map((value) => value.trim())
              const sidebarOrder = (await page.locator('.wnFoaW_projectRow').allInnerTexts()).map((value) => value.trim())
              return panelOrder[0] === 'moved-task' && sidebarOrder[0] === 'moved-task'
            },
            { timeoutMs: 5_000, intervalMs: 100, label: '置顶后 moved-task 同时排到管理面板与侧栏第一位' },
          )
          const afterTitles = (await titles.allInnerTexts()).map((value) => value.trim())
          assert.equal(afterTitles[0], 'moved-task', '点击置顶后 moved-task 应在管理面板排到第一行')
          const sidebarFirst = (await page.locator('.wnFoaW_projectRow').first().innerText()).trim()
          assert.equal(sidebarFirst, 'moved-task', '真实侧栏的工作区行也应随置顶重排到第一位')
          assert.deepEqual(errors, [])
        })
      })

      await test('界面：run-deck 在目标任务工作区显示条目，点击后后端真实运行退出码 0', async () => {
        await withUiPage(uiBrowser, async (page, errors) => {
          const before = await host.api('/dsh-run-deck/api/state')
          const beforeRunIds = new Set(before.runs.map((run) => run.runId))
          const deckTitle = taskForDeck.task.title
          const projectRow = page.locator('.wnFoaW_projectRow', { hasText: deckTitle }).first()
          await projectRow.waitFor({ state: 'visible', timeout: 10_000 })
          await projectRow.hover()
          await page.getByRole('button', { name: `在“${deckTitle}”中新建会话`, exact: true }).click()
          const runButton = page.locator('.__ru_grow button.__ru_btn').filter({ hasText: 'E2E echo' }).first()
          await runButton.waitFor({ state: 'visible', timeout: 20_000 })
          assert.equal(await runButton.getAttribute('title'), 'E2E echo — 跑')
          await runButton.click()
          const triggered = await waitFor(
            async () => {
              const state = await host.api('/dsh-run-deck/api/state')
              return state.runs.find((run) => !beforeRunIds.has(run.runId) && run.entryId === 'e2e-echo')
            },
            { timeoutMs: 15_000, intervalMs: 200, label: '浏览器点击后后端出现新 run' },
          )
          const finished = await waitFor(
            async () => {
              const state = await host.api('/dsh-run-deck/api/state')
              const row = state.runs.find((run) => run.runId === triggered.runId)
              return row !== undefined && row.status !== 'running' ? row : undefined
            },
            { timeoutMs: 30_000, intervalMs: 300, label: '浏览器触发的 run 退出并写回状态' },
          )
          assert.equal(finished.status, 'exited')
          assert.equal(finished.exitCode, 0)
          assert.ok(fs.readFileSync(finished.logFile, 'utf8').includes('RUN_DECK_E2E_OK'), '浏览器点击触发的真实日志应包含输出标记')
          const workspaceRecord = readWorkspaceStore().tables.workspaces[taskForDeck.workspaceId]
          assert.ok(typeof finished.ownerSessionId === 'string' && workspaceRecord.sessionIds.includes(finished.ownerSessionId), '运行应由界面在目标任务工作区中新开的真实会话发起')
          await waitFor(async () => (await runButton.getAttribute('title')) === 'E2E echo — 跑', {
            timeoutMs: 10_000, intervalMs: 300, label: 'run-deck 按钮恢复为可运行状态',
          })
          assert.deepEqual(errors, [])
        })
      })
    }
  }
} catch (error) {
  failed += 1
  results.push({ name: '测试环境准备', status: 'failed', error: error instanceof Error ? (error.stack ?? error.message) : String(error) })
  console.error(`\n测试中断：${error instanceof Error ? error.message : String(error)}`)
} finally {
  if (uiBrowser !== undefined) {
    try { await uiBrowser.close() } catch { /* 浏览器已关闭 */ }
  }
  if (host !== undefined) await host.dispose()
  const total = results.filter((row) => row.status === 'passed').length
  const failedCount = results.filter((row) => row.status === 'failed').length
  console.log(`\n结果：${total} 项通过，${failedCount} 项失败（共 ${results.length} 项）`)
  if (REPORT_PATH !== undefined) {
    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true })
    fs.writeFileSync(REPORT_PATH, `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      node: process.version,
      ui: noUi ? 'skipped' : 'ran',
      summary: { total: results.length, passed: total, failed: failedCount },
      results,
    }, null, 2)}\n`, 'utf8')
    console.log(`报告已写入  ${REPORT_PATH}`)
  }
  if (failedCount > 0) {
    keepLab = true
    console.log(`失败排查用隔离目录已保留  ${labRoot}`)
  }
  if (!keepLab) {
    try {
      removeTree(labRoot)
      console.log('隔离目录已清理')
    } catch (error) {
      console.warn(`隔离目录清理失败，请手动检查 ${labRoot}：${error.message}`)
    }
  } else if (failedCount === 0) {
    console.log(`隔离目录已保留  ${labRoot}`)
  }
  process.exitCode = failedCount > 0 ? 1 : 0
}
