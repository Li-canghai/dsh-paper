import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { mineruSdkConfig, parseWithConfiguredMineruSdk, runMineruSdkHelper } from '../lib/mineru-sdk.js'
import { mineruKeyPath, readMineruKeySync, writeMineruKey } from '../lib/mineru-config.js'
import { PaperResolver } from '../lib/resolver.js'
import { NO_SUBPROCESS, canSpawnChildProcess, makeWorkspace } from './helpers.mjs'

/** 插件 config 里那条启动器覆盖(Windows 上 uvx 不在 PATH 时的救生索)。 */
const OVERRIDE_COMMAND = process.platform === 'win32' ? 'C:\\tools\\uvx.exe' : '/tools/uvx'

test('failed helper envelopes preserve the diagnostic while excluding the key', { skip: !canSpawnChildProcess() ? NO_SUBPROCESS : false }, async () => {
  const script = `process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write('DSH-PAPER-MINERU-BEGIN\\n'+JSON.stringify({ok:false,error:'parse failed -60001 fixture-secret'})+'\\nDSH-PAPER-MINERU-END');process.exitCode=1})`
  await assert.rejects(runMineruSdkHelper({
    command: process.execPath, args: ['-e', script], env: {}, timeoutMs: 10000, secret: 'fixture-secret',
  }, {}), error => {
    assert.match(error.message, /parse failed -60001/)
    assert.doesNotMatch(error.message, /fixture-secret/)
    return true
  })
})

test('configured MinerU SDK bridge reuses the pinned uvx package and never exposes the key in arguments', async () => {
  // 这个用例只断言路径被原样透传给 helper，磁盘上没有任何字节被读写，所以不建真实目录。
  const outputDir = join('unused', 'mineru-output')
  const pdfPath = join('unused', 'paper.pdf')
  const token = 'test-secret-token'
  let observed

  const result = await parseWithConfiguredMineruSdk({
    pdfPath,
    outputDir,
    model: 'vlm',
    timeoutMs: 90_000,
  }, {
    secret: token,
    command: OVERRIDE_COMMAND,
    parentEnv: { PATH: 'C:\\Windows' },
    runHelper: async (launch, payload) => {
      observed = { launch, payload }
      return { extract_path: join(outputDir, 'paper.md'), zip_url: 'https://example.test/result.zip' }
    },
  })

  assert.deepEqual(result, { extract_path: join(outputDir, 'paper.md'), zip_url: 'https://example.test/result.zip' })
  assert.equal(observed.launch.command, OVERRIDE_COMMAND)
  // 版本钉死进代码(D41):不再由环境变量覆盖。
  assert.equal(observed.launch.packageSpec, 'mineru-open-sdk==0.2.5')
  assert.equal(observed.launch.env.MINERU_API_TOKEN, token)
  assert.equal(observed.launch.env.PATH, 'C:\\Windows')
  // 🔴 Key 只走受控子进程环境:命令行参数对同机其他用户可见。
  assert.equal(observed.launch.args.includes(token), false)
  // 🔴 不得带 `--offline`：冷缓存的机器上它让解析必然失败，热缓存上则毫无收益（实测同为 ~125 ms）。
  assert.deepEqual(observed.launch.args.slice(0, 3), ['--from', 'mineru-open-sdk==0.2.5', 'python'])
  assert.equal(observed.launch.args.includes('--offline'), false, '冷缓存机器上 --offline 会让解析必然失败')
  assert.deepEqual(observed.payload, {
    pdfPath,
    outputDir,
    model: 'vlm',
    timeoutMs: 90_000,
    language: 'ch', ocr: false, formula: true, table: true,
  })
})

test('MinerU SDK bridge declines a missing key, a blank key, or a non-uvx launcher', async () => {
  assert.equal(mineruSdkConfig({}), null)
  assert.equal(mineruSdkConfig({ secret: '   ' }), null)
  assert.equal(mineruSdkConfig({ secret: 'token', command: 'python' }), null)
  // 非 uvx 启动器一律拒绝:--from <包> 的语义只对 uvx 成立。
  assert.equal(mineruSdkConfig({ secret: 'token', command: 'C:\\tools\\python.exe' }), null)
  assert.deepEqual(mineruSdkConfig({ secret: ' token ', command: OVERRIDE_COMMAND }), {
    command: OVERRIDE_COMMAND,
    packageSpec: 'mineru-open-sdk==0.2.5',
    secret: 'token',
  })
  // 不给启动器就用默认的 uvx。
  assert.deepEqual(mineruSdkConfig({ secret: 'token' }), {
    command: 'uvx',
    packageSpec: 'mineru-open-sdk==0.2.5',
    secret: 'token',
  })

  assert.equal(await parseWithConfiguredMineruSdk({
    pdfPath: 'paper.pdf',
    outputDir: '.',
    model: 'vlm',
    timeoutMs: 1,
  }, { parentEnv: {} }), null)
})

/**
 * 一条与 index.js 同形的接线:Key 从插件自存的 `mineru.json` 读,启动器来自插件 config。
 *
 * 只有 `runHelper`(真正 spawn uvx 的那一步)是桩,其余全是真代码 —— 于是这条用例覆盖的是
 * "Key 从哪来 → 怎么进子进程环境",而不是一个被 mock 掉的自证。
 */
function wiredResolver(repository, config, runHelper) {
  return new PaperResolver(repository, {
    sdkConfig: () => mineruSdkConfig({
      secret: readMineruKeySync(mineruKeyPath(config.runtimeDir)),
      command: config.mineruCommand,
    }),
    sdkParse: (input, options) => parseWithConfiguredMineruSdk(input, { ...options, runHelper }),
  })
}

test('a parse succeeds on the plugin-stored key with MINERU_API_TOKEN deleted from the environment', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-sdk-key-', pdfBytes: '%PDF-1.7 stored key bytes' })
  const runtimeDir = join(root, 'runtime')
  const token = 'mineru-fake-key-0123456789abcdef'
  await writeMineruKey(mineruKeyPath(runtimeDir), token)

  // 显式删掉环境变量:桥接必须只认插件自存的那份 Key。
  const original = process.env.MINERU_API_TOKEN
  delete process.env.MINERU_API_TOKEN
  let observed
  try {
    const resolver = wiredResolver(repository, { runtimeDir, mineruCommand: OVERRIDE_COMMAND }, async (launch, payload) => {
      observed = { launch, payload }
      await writeFile(join(payload.outputDir, 'full.md'), '# Stored key parse\n')
      return { extract_path: join(payload.outputDir, 'full.md') }
    })
    const { job } = await resolver.add(pdf, 'session-1')
    await resolver.queue
    const state = await repository.snapshot()
    assert.equal(state.jobs[job.id].status, 'ready', state.jobs[job.id].error)
  } finally {
    if (original !== undefined) process.env.MINERU_API_TOKEN = original
  }

  assert.equal(observed.launch.command, OVERRIDE_COMMAND, '启动器来自插件 config')
  assert.equal(observed.launch.env.MINERU_API_TOKEN, token, 'Key 经子进程环境传入')
  assert.equal(observed.launch.args.includes(token), false, 'Key 不进命令行')
  assert.equal(await readMineruKeySync(mineruKeyPath(runtimeDir)), token)
})

/**
 * 🔴 这条才是 `.env` 依赖本身的守卫。
 *
 * 上一条用例是在「已经有插件 Key」的前提下测环境变量被忽略 —— 那种情况下 `secret` 非空，
 * 任何 `|| process.env.MINERU_API_TOKEN` 式的回退都被短路，**根本碰不到环境变量**，于是变异存活。
 * 真正要钉死的是**反方向**：没有插件 Key 时，环境里就算有令牌也必须解不出配置 —— 否则
 * `.env` 就还是一条活着的回退路径（D24 要废掉的正是它）。
 */
test('a harness MINERU_API_TOKEN alone configures nothing: the env fallback is gone, not merely unused', () => {
  const original = process.env.MINERU_API_TOKEN
  process.env.MINERU_API_TOKEN = 'harness-env-token-that-must-not-configure-anything'
  try {
    assert.equal(mineruSdkConfig({}), null, '没有插件 Key 时，环境变量不得让桥接成立')
    assert.equal(mineruSdkConfig({ secret: '' }), null, '空 Key 不得回退到环境变量')
    assert.equal(mineruSdkConfig({ secret: '   ' }), null, '空白 Key 不得回退到环境变量')
    // 启动器覆盖同样只认插件 config，不认环境变量。
    assert.equal(mineruSdkConfig({ command: OVERRIDE_COMMAND }), null, '只有启动器、没有 Key，仍不成立')
  } finally {
    if (original === undefined) delete process.env.MINERU_API_TOKEN
    else process.env.MINERU_API_TOKEN = original
  }
})

test('a harness MINERU_API_TOKEN in the environment is ignored; only the plugin-stored key is used', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-sdk-envignore-', pdfBytes: '%PDF-1.7 env ignored bytes' })
  const runtimeDir = join(root, 'runtime')
  const storedKey = 'mineru-stored-key-0123456789abcdef'
  await writeMineruKey(mineruKeyPath(runtimeDir), storedKey)

  // 环境里放一枚**不同的**令牌:它必须一个字节都不参与桥接。
  const original = process.env.MINERU_API_TOKEN
  process.env.MINERU_API_TOKEN = 'harness-env-token-must-be-ignored'
  let observed
  try {
    const resolver = wiredResolver(repository, { runtimeDir }, async (launch, payload) => {
      observed = launch
      await writeFile(join(payload.outputDir, 'full.md'), '# Env ignored\n')
      return { extract_path: join(payload.outputDir, 'full.md') }
    })
    const { job } = await resolver.add(pdf, 'session-1')
    await resolver.queue
    assert.equal((await repository.snapshot()).jobs[job.id].status, 'ready')
  } finally {
    if (original === undefined) delete process.env.MINERU_API_TOKEN
    else process.env.MINERU_API_TOKEN = original
  }

  assert.equal(observed.env.MINERU_API_TOKEN, storedKey, '子进程环境里的令牌必须是插件自存的那一枚')
  assert.equal(observed.env.MINERU_API_TOKEN.includes('harness-env-token'), false, '环境变量不得参与桥接')
})

test('an unconfigured bridge fails loudly and points at the plugin settings page', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-sdk-nokey-', pdfBytes: '%PDF-1.7 no key bytes' })
  // runtimeDir 下没有 mineru.json:桥接不成立。
  let spawned = 0
  const resolver = wiredResolver(repository, { runtimeDir: join(root, 'runtime') }, async () => { spawned += 1 })
  const { job } = await resolver.add(pdf, 'session-1')
  await resolver.queue

  const settled = (await repository.snapshot()).jobs[job.id]
  assert.equal(settled.status, 'failed')
  assert.match(settled.error, /MinerU 未配置/)
  assert.match(settled.error, /dsh-paper/)
  assert.match(settled.error, /MinerU API Key/)
  // 不静默、也不去起一个注定失败的 uvx。
  assert.equal(spawned, 0)
  assert.deepEqual(resolver.describeMineru(), { configured: false, status: 'missing' })
})

test('a resolver with a configured bridge reports it as configured', async t => {
  const { root, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-sdk-state-', pdfBytes: '%PDF-1.7 state bytes' })
  const runtimeDir = join(root, 'runtime')
  await writeMineruKey(mineruKeyPath(runtimeDir), 'mineru-fake-key-0123456789abcdef')
  const resolver = wiredResolver(repository, { runtimeDir }, async () => ({}))
  assert.deepEqual(resolver.describeMineru(), { configured: true, status: 'configured' })
  // 非 uvx 启动器让配置解不出来 —— 状态跟着回落,不是"配了就一直算配了"。
  const blocked = wiredResolver(repository, { runtimeDir, mineruCommand: 'python' }, async () => ({}))
  assert.deepEqual(blocked.describeMineru(), { configured: false, status: 'missing' })
})
