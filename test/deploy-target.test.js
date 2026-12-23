/**
 * 部署目标解析（审查 F32）。
 *
 * 这条用例守的是「默认命令打哪儿」：默认 profile 写错一个词，`deploy` / `deploy:check` 就会去
 * 打一个不存在的目录 —— `--check` 永远退出 1，而**真正在跑的那份副本从来没被检查过**。
 * web 面 2026-09 起已停用，仓库只剩 desktop，所以默认值必须是它。
 *
 * 真正的复制与注册不适合在这里跑（要起子进程，受限沙箱下 spawn 会被拒），
 * 端到端验证是对着隔离的 DSH_HOME 手工跑 `--check` 做的。
 */
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { DEFAULT_PROFILE, deployDirectoryName, deployTargets } from '../scripts/deploy-target.mjs'

test('部署副本目录名固定 dsh-paper，不随工作树目录名变化', () => {
  assert.equal(deployDirectoryName(), 'dsh-paper')
  for (const worktreeDir of ['dsh-paper', 'fix-reader-x', 'C:/repo/.agents/worktrees/fix-reader-x']) {
    assert.equal(deployDirectoryName(worktreeDir), 'dsh-paper', '部署目录名不得取 basename(工作树路径)')
  }
})

test('默认目标是在用的 desktop profile，不是已停用的 web', () => {
  assert.equal(DEFAULT_PROFILE, 'desktop')
  const targets = deployTargets({ env: {}, home: 'C:/Users/example' })
  assert.equal(targets.profile, join('C:/Users/example', '.dsh', 'profiles', 'desktop'))
  assert.equal(targets.pluginsDir, join('C:/Users/example', '.dsh', 'profiles', 'desktop', 'local-plugins'))
  assert.equal(targets.sharedTree, join('C:/Users/example', '.dsh', 'profiles', 'node_modules', '@deepseek-ai'))
  assert.doesNotMatch(targets.pluginsDir, /[\\/]web[\\/]/, '不得再落到已停用的 web 面')
})

test('三个环境变量各自覆盖一层，且互不干扰', () => {
  const home = 'C:/Users/example'
  // DSH_HOME 换根，profile 名字不变（仍取默认）。
  const relocated = deployTargets({ env: { DSH_HOME: 'D:/dsh-home' }, home })
  assert.equal(relocated.pluginsDir, join('D:/dsh-home', 'profiles', 'desktop', 'local-plugins'))
  // profile 名可覆盖。
  const named = deployTargets({ env: { DSH_HOME: 'D:/dsh-home', DSH_PLUGIN_TARGET_PROFILE: 'desktop-beta' }, home })
  assert.equal(named.profile, join('D:/dsh-home', 'profiles', 'desktop-beta'))
  // DSH_PLUGINS_DIR 直接给 local-plugins，profile 从它上一级反推。
  const direct = deployTargets({ env: { DSH_PLUGINS_DIR: 'E:/profiles/desk/local-plugins' }, home })
  assert.equal(direct.pluginsDir, 'E:/profiles/desk/local-plugins', '给了 local-plugins 就原样用它')
  assert.equal(direct.profile, dirname('E:/profiles/desk/local-plugins'), 'profile 从它上一级反推')
  // 共享树同理。
  const shared = deployTargets({ env: { DSH_HOME: 'D:/dsh-home', DSH_SHARED_NODE_MODULES: 'D:/shared/@deepseek-ai' }, home })
  assert.equal(shared.sharedTree, 'D:/shared/@deepseek-ai')
})

test('不带参数调用也能跑（home 缺省取主目录，不能算出 undefined）', () => {
  const targets = deployTargets({ env: {} })
  assert.equal(typeof targets.pluginsDir, 'string')
  assert.ok(targets.pluginsDir.includes('.dsh'), '缺省根是 <home>/.dsh')
  assert.ok(!targets.pluginsDir.includes('undefined'), '不能把 undefined 拼进路径')
  assert.equal(targets.pluginsDir, join(homedir(), '.dsh', 'profiles', 'desktop', 'local-plugins'))
})

test('空字符串的环境变量按「没给」处理，不会算出以根目录为起点的路径', () => {
  const targets = deployTargets({ env: { DSH_HOME: '', DSH_PLUGIN_TARGET_PROFILE: '', DSH_PLUGINS_DIR: '', DSH_SHARED_NODE_MODULES: '' }, home: '/home/example' })
  assert.equal(targets.profile, join('/home/example', '.dsh', 'profiles', 'desktop'))
  assert.equal(targets.pluginsDir, join('/home/example', '.dsh', 'profiles', 'desktop', 'local-plugins'))
})
