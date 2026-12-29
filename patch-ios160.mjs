#!/usr/bin/env node
// patch-ios160.mjs — 把 Z010Gemleman/orca-ios-16（社区 iOS 16.5 移植，pin 87971af）降到 iOS 16.0 并禁用 debug dylib。
// 用法: node patch-ios160.mjs [源码根= ./orca-ios16-src] [--target 16.0]
// 纯 Node 零依赖、幂等：重复运行每条编辑都报 already 且无改动。
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve, relative } from 'node:path'

const argv = process.argv.slice(2)
let root = './orca-ios16-src'
let target = '16.0'
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--target') target = argv[++i] ?? target
  else if (!argv[i].startsWith('--')) root = argv[i]
}
if (!/^\d+\.\d+$/.test(target)) {
  console.error(`[patch-ios160] 非法 --target: ${target}`)
  process.exit(2)
}
const repo = resolve(root)
const projPath = join(repo, 'project.yml')
if (!existsSync(projPath)) {
  console.error(`[patch-ios160] 找不到 ${relative(process.cwd(), projPath)}；请传入 orca-ios-16 源码根目录`)
  process.exit(2)
}

const results = []
const record = (file, name, status) => results.push({ file, name, status })

// 通用编辑：find 必须唯一；replace 已存在视为幂等命中；函数式替换避免 $ 展开。
// 行尾自适应：Windows checkout 可能是 CRLF、CI checkout 是 LF，find/replace 按文件实际行尾转换。
function edit(file, name, find, replace) {
  const abs = resolve(repo, file)
  if (!existsSync(abs)) return record(file, name, 'ERROR 文件不存在')
  const text = readFileSync(abs, 'utf8')
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const f = find.split('\n').join(eol)
  const r = replace.split('\n').join(eol)
  if (text.includes(r)) return record(file, name, 'already')
  const n = text.split(f).length - 1
  if (n !== 1) return record(file, name, `ERROR find 命中 ${n} 次（要求 1 次）`)
  writeFileSync(abs, text.replace(f, () => r))
  record(file, name, 'applied')
}

// ---------- 1. project.yml ----------
// 1a. 全局部署目标 16.5 → target（Orca 与 OrcaWidgets 两个 target 共用此 base）
edit(
  'project.yml',
  `deploymentTarget iOS ${target}`,
  `  deploymentTarget:\n    iOS: '16.5'`,
  `  deploymentTarget:\n    iOS: '${target}'`
)
// 1b. 禁用 Xcode 16/26 的 debug dylib + stub executor 机制（Release 产物曾是
//     72KB 壳 + Orca.debug.dylib 的形态，见 REPORT 分析）；两个 setting 一起关：
//     ENABLE_DEBUG_DYLIB 控制整体，SWIFT_ENABLE_DEBUG_DYLIB 控制 Swift 侧。
// 1b+. Swift autolink 对 import 的 framework 是强链接；ActivityKit(16.1)/TipKit(17.0)/
//     Translation(17.4) 在 iOS 16.0 系统上不存在或更晚引入 → 必须显式弱链，否则 dyld 启动即崩。
edit(
  'project.yml',
  'ENABLE_DEBUG_DYLIB=NO (shell + swift) + weak frameworks',
  `settings:\n  base:\n    SWIFT_VERSION: '5.0'`,
  `settings:\n  base:\n    ENABLE_DEBUG_DYLIB: 'NO'\n    SWIFT_ENABLE_DEBUG_DYLIB: 'NO'\n    # Swift autolink links these strongly; iOS 16.0 lacks them (ActivityKit 16.1, TipKit 17.0,\n    # Translation 17.4), so a strong load would abort in dyld at launch. Weak-link instead.\n    OTHER_LDFLAGS: '$(inherited) -weak_framework ActivityKit -weak_framework TipKit -weak_framework Translation'\n    SWIFT_VERSION: '5.0'`
)
// 1c. MarkdownView 原为 from: 4.8.5（会漂移）→ 钉住社区成功 run 51945235949 实测解析的
//     4.9.4（device.log `MarkdownView @ 4.9.4`）；4.8.5 原版在 Swift 6/Xcode 26 下有
//     NSObject.hash(into:) 编译错误（本任务 run3 实测）
edit(
  'project.yml',
  'MarkdownView exact 4.9.4（钉住社区实测版本）',
  `  MarkdownView:\n    # Chat answers and Markdown files: FlowDown's renderer, built for streaming text on a phone (MIT).\n    url: https://github.com/Lakr233/MarkdownView\n    from: 4.8.5`,
  `  MarkdownView:\n    # Chat answers and Markdown files: FlowDown's renderer, built for streaming text on a phone (MIT).\n    url: https://github.com/Lakr233/MarkdownView\n    exactVersion: 4.9.4`
)

// ---------- 2. OrcaCore Package.swift 平台下限 ----------
edit(
  'packages/OrcaCore/Package.swift',
  `OrcaCore platforms iOS ${target}`,
  `platforms: [.iOS("16.5"), .macOS(.v14)]`,
  `platforms: [.iOS("${target}"), .macOS(.v14)]`
)

// ---------- 3. ActivityKit(iOS 16.1+) 可用性守卫 ----------
// ActivityKit 引入于 iOS 16.1（Apple 文档 introducedAt 16.1），16.0 系统无此框架：
// 类型级传染（AgentActivityAttributes → AgentActivityCenter → 调用点）逐层 @available / if #available，
// weak link 由 Xcode 按 deployment target < 框架引入版本自动处理。
const AVAILABILITY_EDITS = [
  // BEGIN-AVAILABILITY-EDITS
  {
    file: 'Shared/AgentActivityAttributes.swift',
    name: 'AgentActivityAttributes @available 16.2',
    find: 'struct AgentActivityAttributes: ActivityAttributes {',
    replace: '@available(iOS 16.2, *)\nstruct AgentActivityAttributes: ActivityAttributes {'
  },
  {
    file: 'App/LiveActivity/AgentActivityCenter.swift',
    name: 'AgentActivityCenter @available 16.2',
    find: '@MainActor\nfinal class AgentActivityCenter {',
    replace: '@available(iOS 16.2, *)\n@MainActor\nfinal class AgentActivityCenter {'
  },
  {
    file: 'App/AppDelegate.swift',
    name: 'start/startSampleIfRequested 守卫',
    find: '      AgentActivityCenter.shared.start(model: AppModel.shared)\n      AgentActivityCenter.shared.startSampleIfRequested()',
    replace:
      '      if #available(iOS 16.2, *) {\n' +
      '        AgentActivityCenter.shared.start(model: AppModel.shared)\n' +
      '        AgentActivityCenter.shared.startSampleIfRequested()\n' +
      '      }'
  },
  {
    file: 'App/Session/SessionViewController.swift',
    name: 'reportChat 守卫',
    find:
      '          AgentActivityCenter.shared.reportChat(\n' +
      '            hostId: self.session.host.id, hostName: self.session.name, worktree: worktree, agentType: agentType,\n' +
      '            working: working, detail: detail)',
    replace:
      '          if #available(iOS 16.2, *) {\n' +
      '            AgentActivityCenter.shared.reportChat(\n' +
      '              hostId: self.session.host.id, hostName: self.session.name, worktree: worktree, agentType: agentType,\n' +
      '              working: working, detail: detail)\n' +
      '          }'
  },
  {
    file: 'App/Settings/Pages/OrcaIOSSettingsViewController.swift',
    name: '设置开关降级为 16.0-safe helper',
    find:
      '            isOn: AgentActivityCenter.enabled\n' +
      '          ) { on in AgentActivityCenter.enabled = on }\n' +
      '        ]),\n' +
      '    ]\n' +
      '  }\n' +
      '}',
    replace:
      '            isOn: liveActivitiesEnabled()\n' +
      '          ) { on in setLiveActivitiesEnabled(on) }\n' +
      '        ]),\n' +
      '    ]\n' +
      '  }\n' +
      '}\n' +
      '\n' +
      '// iOS 16.0 has no ActivityKit (introduced in 16.1): keep the toggle readable and off.\n' +
      '// @MainActor: AgentActivityCenter.enabled is main-actor isolated (the class is @MainActor).\n' +
      '@MainActor\n' +
      'private func liveActivitiesEnabled() -> Bool {\n' +
      '  if #available(iOS 16.2, *) {\n' +
      '    return AgentActivityCenter.enabled\n' +
      '  }\n' +
      '  return false\n' +
      '}\n' +
      '\n' +
      '@MainActor\n' +
      'private func setLiveActivitiesEnabled(_ on: Bool) {\n' +
      '  if #available(iOS 16.2, *) {\n' +
      '    AgentActivityCenter.enabled = on\n' +
      '  }\n' +
      '}'
  },
  {
    file: 'App/Notifications/PushCenter.swift',
    name: 'activityUpdates Task 守卫',
    find:
      '    Task {\n' +
      '      for activity in Activity<AgentActivityAttributes>.activities { follow(activity) }\n' +
      '      for await activity in Activity<AgentActivityAttributes>.activityUpdates { follow(activity) }\n' +
      '    }',
    replace:
      '    if #available(iOS 16.2, *) {\n' +
      '      Task {\n' +
      '        for activity in Activity<AgentActivityAttributes>.activities { follow(activity) }\n' +
      '        for await activity in Activity<AgentActivityAttributes>.activityUpdates { follow(activity) }\n' +
      '      }\n' +
      '    }'
  },
  {
    file: 'App/Notifications/PushCenter.swift',
    name: 'follow(_:) @available 16.2（参数类型传染）',
    find: '  private func follow(_ activity: Activity<AgentActivityAttributes>) {',
    replace: '  @available(iOS 16.2, *)\n  private func follow(_ activity: Activity<AgentActivityAttributes>) {'
  },
  {
    file: 'Widgets/AgentLiveActivity.swift',
    name: 'StatusLight/Breathing/Elapsed/LockScreenView/AgentLiveActivity @available 16.2',
    find:
      'private struct StatusLight: View {',
    replace: '@available(iOS 16.2, *)\nprivate struct StatusLight: View {'
  },
  {
    file: 'Widgets/AgentLiveActivity.swift',
    name: 'Breathing @available 16.2',
    find: 'private struct Breathing: ViewModifier {',
    replace: '@available(iOS 16.2, *)\nprivate struct Breathing: ViewModifier {'
  },
  {
    file: 'Widgets/AgentLiveActivity.swift',
    name: 'Elapsed @available 16.2',
    find: 'private struct Elapsed: View {',
    replace: '@available(iOS 16.2, *)\nprivate struct Elapsed: View {'
  },
  {
    file: 'Widgets/AgentLiveActivity.swift',
    name: 'LockScreenView @available 16.2',
    find: 'private struct LockScreenView: View {',
    replace: '@available(iOS 16.2, *)\nprivate struct LockScreenView: View {'
  },
  {
    file: 'Widgets/AgentLiveActivity.swift',
    name: 'AgentLiveActivity Widget @available 16.2',
    find: 'struct AgentLiveActivity: Widget {',
    replace: '@available(iOS 16.2, *)\nstruct AgentLiveActivity: Widget {'
  },
  {
    file: 'Widgets/AgentLiveActivity.swift',
    name: 'WidgetBundle body 条件注册',
    find: '  var body: some Widget {\n    AgentLiveActivity()\n  }',
    replace: '  var body: some Widget {\n    if #available(iOS 16.2, *) {\n      AgentLiveActivity()\n    }\n  }'
  },
  {
    file: 'Widgets/AgentLiveActivity.swift',
    name: 'ActivityColor @available 16.2（tint 参数类型传染）',
    find: 'private enum ActivityColor {',
    replace: '@available(iOS 16.2, *)\nprivate enum ActivityColor {'
  },
  {
    file: 'Widgets/AgentLiveActivity.swift',
    name: 'Phase extension @available 16.2',
    find: 'private extension AgentActivityAttributes.Phase {',
    replace: '@available(iOS 16.2, *)\nprivate extension AgentActivityAttributes.Phase {'
  },
  {
    file: 'App/Terminal/TerminalTabController.swift',
    name: 'safeAreaRegions(16.4) 守卫',
    find: '    findHost.sizingOptions = .intrinsicContentSize\n    findHost.safeAreaRegions = []',
    replace:
      '    findHost.sizingOptions = .intrinsicContentSize\n' +
      '    if #available(iOS 16.4, *) {\n' +
      '      findHost.safeAreaRegions = []\n' +
      '    }'
  },
  {
    file: 'App/Bots/Panel/BotChatsViewController.swift',
    name: 'searchBar.isEnabled(16.4) 守卫',
    find: '    search.searchBar.isEnabled = route.online && !bare',
    replace:
      '    if #available(iOS 16.4, *) {\n' +
      '      search.searchBar.isEnabled = route.online && !bare\n' +
      '    }'
  }
  // END-AVAILABILITY-EDITS
]
for (const e of AVAILABILITY_EDITS) edit(e.file, e.name ?? 'availability→' + target, e.find, e.replace)

// ---------- 汇总 ----------
let error = 0
for (const r of results) {
  const mark = r.status === 'applied' ? '✔' : r.status === 'already' ? '·' : '✖'
  if (r.status.startsWith('ERROR')) error++
  console.log(`[patch-ios160] ${mark} ${r.file} :: ${r.name} :: ${r.status}`)
}
const applied = results.filter((r) => r.status === 'applied').length
const already = results.filter((r) => r.status === 'already').length
console.log(`[patch-ios160] target=${target} applied=${applied} already=${already} error=${error}`)
if (error) process.exit(1)

// 收尾自检：源码树内不得残留 16.5 部署目标声明（README 文档除外）与 debug dylib 开关为 YES。
const proj = readFileSync(projPath, 'utf8')
const leaks = []
if (proj.includes(`iOS: '16.5'`)) leaks.push("project.yml 仍含 iOS: '16.5'")
if (/ENABLE_DEBUG_DYLIB:\s*'?YES'?\s*$/m.test(proj)) leaks.push('ENABLE_DEBUG_DYLIB=YES')
if (leaks.length) {
  console.warn(`[patch-ios160] ⚠ ${leaks.join('; ')}`)
  process.exitCode = 1
} else {
  console.log(`[patch-ios160] 自检通过: deploymentTarget=${target}、debug dylib 已禁用`)
}
