#!/usr/bin/env node
/**
 * 定时兼容检查：宿主 DSH 没换版本就不打扰人，换了才逐个跑已发布插件的接口检查。
 *
 * 为什么不用 scripts/compat-all.mjs：它用 spawnSync 的管道读探针输出，而 DSH 的
 * 沙箱不让子进程开命名管道（EPERM），于是四个仓库会一起变成 UNVERIFIABLE。这里把
 * 探针的 stdout/stderr 重定向到文件再读，绕开管道。
 *
 * 「已发布」的判定：plugins/ 下有 package.json、不是 private、且有 scripts/compat-probe.mjs。
 * 没发布到 npm 的仓库（例如 dsh-task-orchestrator）不参与，避免它未适配的版本范围
 * 把整张表拖成 OUT-OF-RANGE。
 *
 * 用法：
 *
 *   node scripts/compat-watch.mjs           判定；宿主没变且一切正常时只输出一行
 *   node scripts/compat-watch.mjs --json    机器可读，给定时任务用
 *
 * 状态记在 .dsh/compat-watch.json（本机文件，不进 git）。退出码：
 * 0 通过或被跳过 / 10 接口变了 / 20 会被拒载 / 30 无法判定。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.dirname(HERE)
const PLUGINS_ROOT = path.join(REPO_ROOT, 'plugins')
const DSH_DIR = path.join(REPO_ROOT, '.dsh')
const STATE_FILE = path.join(DSH_DIR, 'compat-watch.json')
const TMP_DIR = path.join(DSH_DIR, 'compat-watch')
const PROBE_TIMEOUT_MS = 180_000

const argv = process.argv.slice(2)
const asJson = argv.includes('--json')

/** 结论到严重度，用来在多个插件之间取最严重的那个。 */
const SEVERITY = { UNCHANGED: 0, 'NO-BASELINE': 2, DRIFT: 2, 'OUT-OF-RANGE': 3, UNVERIFIABLE: 4 }
/** 严重度到退出码。 */
const EXIT_BY_WORST = [0, 10, 10, 20, 30]

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 已发布、且带探针的插件仓库。 */
function publishedTargets() {
  let entries
  try {
    entries = fs.readdirSync(PLUGINS_ROOT, { withFileTypes: true })
  } catch {
    return []
  }

  const targets = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(PLUGINS_ROOT, entry.name)
    const manifest = readJson(path.join(dir, 'package.json'))
    if (manifest === undefined || manifest.private === true) continue
    if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') continue
    if (!fs.existsSync(path.join(dir, 'scripts', 'compat-probe.mjs'))) continue
    targets.push({ repo: entry.name, name: manifest.name, version: manifest.version, dir })
  }
  return targets.sort((a, b) => a.name.localeCompare(b.name))
}

/** 探针偶尔会先打日志再打 JSON；取最外层的大括号片段解析。 */
function parseJsonLoose(text) {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/** 把一个接口记录说成人话，和探针 compat-rules 的 describe 口径一致。 */
function describeSurfaceRecord(record) {
  if (record === undefined) return '无'
  if (record.provided === false) return '未提供'
  if (record.declared === false) return '未声明'
  if (record.present === false) return '包不存在'
  const parts = []
  if (record.provider !== undefined) parts.push(`由 ${record.provider} 提供`)
  if (record.membersUndetermined === true) parts.push('成员未能判定')
  if (record.missingMembers?.length > 0) parts.push(`缺少方法 ${record.missingMembers.join('、')}`)
  if (record.kind !== undefined) parts.push(`kind=${record.kind} scope=${record.scope}`)
  if (record.version !== undefined) parts.push(`v${record.version}`)
  if (record.entry === false) parts.push('入口文件缺失')
  return parts.length > 0 ? parts.join('，') : '存在'
}

/**
 * 各仓库探针里的 diffSurface 在「新增」分支取了 surface[key]（顶层）而不是 b[key]（分组内），
 * 于是新增项一律显示成「新增 无」。那是探针的一行笔误，不是宿主没给出信息，这里用探针
 * 同时输出的 surface 把 kind/scope、提供者补回来，免得定时报告里出现看不懂的「无」。
 */
function enrichChange(line, surface) {
  const match = /^([A-Za-z]+)\.(.+): 新增 无$/.exec(line)
  if (match === null) return line
  const [, group, key] = match
  const record = surface?.[group]?.[key]
  return record === undefined ? line : `${group}.${key}: 新增 ${describeSurfaceRecord(record)}`
}

/**
 * 跑一个探针。输出写文件而不是走管道：沙箱下 spawnSync 的 pipe 会 EPERM。
 * 返回原始结果，判定与文案在这里一次做完。
 */
function runProbe(target) {
  fs.mkdirSync(TMP_DIR, { recursive: true })
  const outFile = path.join(TMP_DIR, `${target.repo}.json`)
  const errFile = path.join(TMP_DIR, `${target.repo}.log`)
  const outFd = fs.openSync(outFile, 'w')
  const errFd = fs.openSync(errFile, 'w')

  let status = 30
  let spawnError
  try {
    const run = spawnSync(process.execPath, [path.join(target.dir, 'scripts', 'compat-probe.mjs'), '--json'], {
      cwd: target.dir,
      stdio: ['ignore', outFd, errFd],
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    })
    status = run.status ?? 30
    spawnError = run.error
  } finally {
    fs.closeSync(outFd)
    fs.closeSync(errFd)
  }

  const stderr = fs.readFileSync(errFile, 'utf8').trim()
  const parsed = parseJsonLoose(fs.readFileSync(outFile, 'utf8'))

  const base = {
    repo: target.repo,
    name: `${target.name}@${target.version}`,
    path: path.relative(REPO_ROOT, target.dir),
  }

  if (parsed === undefined) {
    const reason = spawnError !== undefined ? spawnError.message : stderr || `探针没有输出可解析的结果（exit=${status}）`
    return { ...base, verdict: 'UNVERIFIABLE', exitCode: 30, summary: reason, changes: [], versionOnly: 0 }
  }

  const verdict = typeof parsed.verdict === 'string' ? parsed.verdict : 'UNVERIFIABLE'
  const changes = (Array.isArray(parsed.changes) ? parsed.changes : []).map((line) => enrichChange(line, parsed.surface))
  const versionOnly = Array.isArray(parsed.versionOnly) ? parsed.versionOnly.length : 0
  const runtime = parsed.runtime?.version
  const hostPath = parsed.runtime?.host
  const baseline = parsed.baseline?.runtime

  let summary = ''
  if (verdict === 'OUT-OF-RANGE') {
    const unmet = Object.entries(parsed.range?.unmet ?? {}).map(([pkg, range]) => `${pkg} 要求 ${range}`)
    summary = unmet.join('；') || '版本超出范围'
  } else if (verdict === 'NO-BASELINE') {
    summary = '还没有参照记录'
  } else if (verdict === 'UNVERIFIABLE') {
    summary = parsed.reason ?? '探针无法判定'
  } else if (verdict === 'DRIFT') {
    summary = `${changes.length} 处接口差异`
  }

  const severity = SEVERITY[verdict] ?? 4
  return {
    ...base,
    verdict,
    exitCode: EXIT_BY_WORST[Math.min(severity, EXIT_BY_WORST.length - 1)],
    runtime,
    hostPath,
    baseline,
    summary,
    changes,
    versionOnly,
  }
}

const state = readJson(STATE_FILE) ?? {}
const targets = publishedTargets()

if (targets.length === 0) {
  const message = '没有找到已发布且带 compat-probe.mjs 的插件仓库（plugins/ 没 init？）'
  if (asJson) process.stdout.write(`${JSON.stringify({ host: null, skipped: false, worst: 4, exitCode: 30, error: message, results: [] }, null, 2)}\n`)
  else console.log(message)
  process.exit(30)
}

const results = targets.map(runProbe)
const worst = results.reduce((acc, item) => Math.max(acc, SEVERITY[item.verdict] ?? 4), 0)
const exitCode = EXIT_BY_WORST[worst]
const host = results.find((item) => item.runtime !== undefined)?.runtime
const previousHost = typeof state.hostVersion === 'string' ? state.hostVersion : undefined
const hostChanged = host !== undefined && previousHost !== undefined && host !== previousHost
const skipped = worst === 0 && host !== undefined && previousHost === host
const needsAttention = results.filter((item) => item.verdict !== 'UNCHANGED')

if (host !== undefined) {
  fs.mkdirSync(DSH_DIR, { recursive: true })
  fs.writeFileSync(
    STATE_FILE,
    `${JSON.stringify(
      {
        hostVersion: host,
        hostPath: results.find((item) => item.hostPath !== undefined)?.hostPath,
        checkedAt: new Date().toISOString(),
        worst,
        results: results.map(({ repo, verdict, changes }) => ({ repo, verdict, changes })),
      },
      null,
      2,
    )}\n`,
  )
}

if (asJson) {
  process.stdout.write(
    `${JSON.stringify(
      {
        host: host ?? null,
        previousHost: previousHost ?? null,
        hostChanged,
        skipped,
        worst,
        exitCode,
        results,
      },
      null,
      2,
    )}\n`,
  )
  process.exitCode = exitCode
} else if (skipped) {
  // 宿主没换版本、接口也没变：只留一行，别把定时任务的输出撑成一段。
  console.log(`宿主 DSH ${host} 未变，${targets.length} 个已发布插件接口正常，跳过`)
  process.exitCode = 0
} else {
  if (host === undefined) {
    console.log('无法判定：所有探针都没读到宿主版本')
  } else if (hostChanged) {
    console.log(`宿主 DSH ${previousHost} → ${host}（接口检查：${targets.length} 个已发布插件）`)
  } else {
    console.log(`宿主 DSH ${host}（上次检查是 ${previousHost ?? '无记录'}）`)
  }

  console.log('')
  for (const item of results) {
    if (item.verdict === 'UNCHANGED') continue
    const baseline = item.baseline !== undefined ? `，参照 ${item.baseline}` : ''
    console.log(`${item.verdict.padEnd(14)} ${item.name}${baseline}`)
    if (item.summary.length > 0) console.log(`               ${item.summary}`)
    for (const line of item.changes) console.log(`               - ${line}`)
  }

  console.log('')
  console.log(
    needsAttention.length === 0
      ? `结论：${targets.length} 个已发布插件接口未变。`
      : `结论：${needsAttention.map((item) => item.repo).join('、')} 需要处理。`,
  )
  process.exitCode = exitCode
}
