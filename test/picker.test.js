import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { PICKER_TIMEOUT_MS, folderPickerScript, pickerScript, pickFolder, pickPdfFiles, selectedPaths } from '../lib/picker.js'
import { NO_SUBPROCESS, canSpawnChildProcess, mockWindowsPicker } from './helpers.mjs'

/**
 * 假子进程。`output` / `stderr` 可以是字符串，也可以是**若干块**（Buffer 或字符串）——
 * 后者用来验证跨块的多字节字符不会被各解一次。各块按 setImmediate 的先后顺序送达。
 */
function fakeSpawn({ output = '', stderr = '', code = 0, signal = null, error } = {}) {
  const outPieces = Array.isArray(output) ? output : [output]
  const errPieces = Array.isArray(stderr) ? stderr : [stderr]
  const calls = []
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options })
    return {
      stdout: { on(event, handler) { if (event === 'data') for (const piece of outPieces) setImmediate(() => handler(piece)) } },
      stderr: { on(event, handler) { if (event === 'data') for (const piece of errPieces) setImmediate(() => handler(piece)) } },
      on(event, handler) {
        if (event === 'error' && error) setImmediate(() => handler(error))
        if (event === 'close') setImmediate(() => handler(code, signal))
      },
    }
  }
  return { calls, spawnImpl }
}

/**
 * 让 Windows PowerShell 真把脚本文本交给它的语言解析器过一遍，返回解析错误条数。
 * 下面那些断言全是文本正则——字面一改就红、语法真错却照样绿；这条才是"弹出去的脚本能被解析"
 * 的证据。脚本经环境变量按 UTF-16LE base64 传入，避免任何引号/换行拼接。
 */
function powerShellParseErrors(script) {
  const b64 = Buffer.from(script, 'utf16le').toString('base64')
  const wrapper = [
    "$s = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($env:DSH_PAPER_PARSE_B64))",
    '$tokens = $null',
    '$errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseInput($s, [ref]$tokens, [ref]$errors)',
    "'DSH-PAPER-BEGIN'",
    '$errors.Count',
    "'DSH-PAPER-END'",
  ].join('\n')
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(wrapper, 'utf16le').toString('base64')], {
      windowsHide: true,
      timeout: 60000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DSH_PAPER_PARSE_B64: b64 },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`powershell 解析自检退出码 ${code}：${stderr.slice(0, 300)}`))
      const [count] = selectedPaths(stdout)
      resolve(Number(count))
    })
  })
}

test('picker script is fully static: env-sourced directories, multi-select, and DPI awareness', () => {
  const script = pickerScript()
  assert.match(script, /\$dialog\.Multiselect = \$true/)
  assert.match(script, /\$dialog\.Filter = 'PDF 文件 \(\*\.pdf\)\|\*\.pdf/)
  assert.match(script, /\$env:DSH_PAPER_INITIAL_DIR/)
  assert.match(script, /\$env:DSH_PAPER_CACHE_DIR/)
  assert.match(script, /Add-Type -Path \$dll/)
  assert.match(script, /SetProcessDpiAwarenessContext\(\[IntPtr\]\(-4\)\)/)
  // 控制台输出编码必须钉成 UTF-8,否则 OEM 码页机器上的中文路径会被解成乱码。
  assert.match(script, /\[Console\]::OutputEncoding = \[System\.Text\.Encoding\]::UTF8/)
  assert.match(script, /\$ProgressPreference = 'SilentlyContinue'/)
})

test('picker resolves the lines between the output markers, ignoring stream noise', async t => {
  mockWindowsPicker(t)
  const noisy = '#< CLIXML\n<Objs>progress record</Objs>DSH-PAPER-BEGIN\nC:\\a.pdf\r\nC:\\b.pdf\nDSH-PAPER-END\n'
  const { calls, spawnImpl } = fakeSpawn({ output: noisy })
  const paths = await pickPdfFiles({ initialDir: 'C:\\dir', cacheDir: 'C:\\cache', spawnImpl })
  assert.deepEqual(paths, ['C:\\a.pdf', 'C:\\b.pdf'])
  const call = calls[0]
  assert.equal(call.command, 'powershell.exe')
  assert.deepEqual(call.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand'])
  assert.equal(call.options.windowsHide, true)
  assert.equal(call.options.timeout, PICKER_TIMEOUT_MS)
  assert.equal(call.options.env.DSH_PAPER_INITIAL_DIR, 'C:\\dir')
  assert.equal(call.options.env.DSH_PAPER_CACHE_DIR, 'C:\\cache')
  assert.equal(Buffer.from(call.args[4], 'base64').toString('utf16le'), pickerScript())
})

test('picker omits the environment variables when no directories are given', async t => {
  mockWindowsPicker(t)
  const { calls, spawnImpl } = fakeSpawn({ output: 'DSH-PAPER-BEGIN\nC:\\a.pdf\nDSH-PAPER-END\n' })
  await pickPdfFiles({ spawnImpl })
  assert.equal(calls[0].options.env.DSH_PAPER_INITIAL_DIR, undefined)
  assert.equal(calls[0].options.env.DSH_PAPER_CACHE_DIR, undefined)
})

test('picker decodes a multi-byte path that straddles two chunks', async t => {
  mockWindowsPicker(t)
  // 🔴 管道分块与路径长度决定切点：中文名的三字节字符一旦被切成两半，逐块 toString('utf8')
  // 会把它解成两个 U+FFFD，于是「文件明明在，添加却说找不到」。这条钉住按字节累积再解码。
  const line = 'DSH-PAPER-BEGIN\nC:\\论文\\记忆.pdf\nDSH-PAPER-END\n'
  const bytes = Buffer.from(line, 'utf8')
  const cut = bytes.indexOf(Buffer.from('论', 'utf8')) + 1
  const paths = await pickPdfFiles({ spawnImpl: fakeSpawn({ output: [bytes.subarray(0, cut), bytes.subarray(cut)] }).spawnImpl })
  assert.deepEqual(paths, ['C:\\论文\\记忆.pdf'])
  assert.equal(paths[0].includes('\uFFFD'), false, '不许留下替换字符')
})

test('picker treats missing or incomplete markers as cancellation', async t => {
  mockWindowsPicker(t)
  const canceled = await pickPdfFiles({ spawnImpl: fakeSpawn({}).spawnImpl })
  assert.deepEqual(canceled, [])
  const truncated = await pickPdfFiles({ spawnImpl: fakeSpawn({ output: 'DSH-PAPER-BEGIN\nC:\\a.pdf\n' }).spawnImpl })
  assert.deepEqual(truncated, [])
})

test('picker reports a nonzero exit, a spawn error and a killed process as failures', async t => {
  mockWindowsPicker(t)
  await assert.rejects(
    pickPdfFiles({ spawnImpl: fakeSpawn({ stderr: 'boom\n', code: 1 }).spawnImpl }),
    /boom/,
  )
  await assert.rejects(
    pickPdfFiles({ spawnImpl: fakeSpawn({ error: new Error('no powershell') }).spawnImpl }),
    /no powershell/,
  )
  await assert.rejects(
    pickPdfFiles({ spawnImpl: fakeSpawn({ signal: 'SIGTERM' }).spawnImpl }),
    /超时/,
  )
})

test('folder dialog script prefers IFileOpenDialog and keeps the classic tree view as fallback', () => {
  const script = folderPickerScript()
  // 首选现代资源管理器风格文件夹框：本机 .NET 4.0 的经典 FolderBrowserDialog 无视 SelectedPath。
  assert.match(script, /\[DshPaperFolder\]::Pick\(\$ownerHandle, \$initial,/)
  assert.match(script, /FOS_PICKFOLDERS \| FOS_FORCEFILESYSTEM \| FOS_DONTADDTORECENT/)
  assert.match(script, /SHCreateItemFromParsingName/)
  assert.match(script, /dialog\.SetFolder\(item\)/)
  assert.match(script, /result\.GetDisplayName\(SIGDN_FILESYSPATH, out path\)/)
  // 取消与"选了 shell 节点拿不到文件系统路径"走同一出口：不回吐任何行。
  assert.match(script, /if \(dialog\.Show\(owner\) != 0\) return null/)
  assert.match(script, /^\$chosen = \$null$/m)
  assert.match(script, /if \(-not \$chosen\) \{ return \}/)
  // 互操作不可用的机器才退回经典树视图，退回路径仍不显示"新建文件夹"按钮。
  assert.match(script, /if \(-not \$modern\) \{/)
  assert.match(script, /New-Object System\.Windows\.Forms\.FolderBrowserDialog/)
  assert.match(script, /\$dialog\.ShowNewFolderButton = \$false/)
  assert.match(script, /Test-Path -LiteralPath \$initial -PathType Container\)\) \{ \$dialog\.SelectedPath = \$initial \}/)
  assert.equal(script.includes('OpenFileDialog'), false, '文件夹脚本不该混进文件对话框')
  // 初始目录仍只经环境变量进入，脚本本身完全静态。
  assert.match(script, /\$initial = \$env:DSH_PAPER_INITIAL_DIR/)
  // 与文件对话框共用同一套前置（进度流静默 + 缓存 DLL + 真显示出来的置顶锚点）。
  assert.match(script, /\$ProgressPreference = 'SilentlyContinue'/)
  assert.match(script, /Add-Type -Path \$dll/)
  assert.equal(script.split('\n').filter(line => line === 'Add-Type -AssemblyName System.Windows.Forms | Out-Null').length, 1)
})

test('the anchor window is really shown, and failing to build it degrades to an owner-less dialog', () => {
  const script = folderPickerScript()
  // TopMost 只对已创建的窗口生效：没 Show 过的 Form 只是个还没句柄的对象，
  // 对话框会被宿主窗口压到后面（实测表现为按钮"一直在选择中"却找不到窗口）。
  assert.match(script, /\$anchor\.Show\(\) \| Out-Null/)
  assert.match(script, /\$anchor\.Activate\(\) \| Out-Null/)
  assert.match(script, /\[System\.Windows\.Forms\.Application\]::DoEvents\(\) \| Out-Null/)
  assert.match(script, /\$anchor\.Opacity = 0/)
  assert.match(script, /\$anchor\.TopMost = \$true/)
  // 锚点建不出来（无窗口站、无主屏）不能报错：退回 $null，两个框各自走无 owner 的重载。
  assert.match(script, /^\$owner = \$null$/m)
  assert.match(script, /\} catch \{ \$owner = \$null \}/)
  assert.match(script, /\$ownerHandle = if \(\$owner\) \{ \$owner\.Handle \} else \{ \[IntPtr\]::Zero \}/)
  for (const dialog of [script, pickerScript()]) {
    assert.match(dialog, /if \(\$owner\) \{ \$result = \$dialog\.ShowDialog\(\$owner\) \} else \{ \$result = \$dialog\.ShowDialog\(\) \}/)
    assert.match(dialog, /if \(\$result -ne \[System\.Windows\.Forms\.DialogResult\]::OK\) \{ return \}/)
  }
})

test('the interop source rides the command line once and stays under the CreateProcess limit', () => {
  // 32767 是 CreateProcess 的命令行总长上限，整段脚本要经 UTF-16LE base64 作为
  // -EncodedCommand 传入（字符数翻倍再乘 4/3）。互操作源码曾被复制三遍，实测编码后
  // 36080 字符 → spawn ENAMETOOLONG，两个选择窗口全塌。现在只用 here-string 内嵌一次；
  // 这条断言就是那类改动（加长 C#、多插几处引用）的闸门。
  for (const [name, script] of [['文件', pickerScript()], ['文件夹', folderPickerScript()]]) {
    const encoded = Buffer.from(script, 'utf16le').toString('base64').length
    assert.ok(encoded < 32767, name + '对话框脚本编码后 ' + encoded + ' 字符，超过命令行上限')
    assert.equal(script.split('public static class DshPaperDpi').length - 1, 1, name + '对话框重复内嵌互操作源码')
    assert.match(script, /^\$cs = @'$/m)
    assert.match(script, /^'@$/m)
    assert.equal(script.match(/Add-Type -TypeDefinition /g).length, 3, name + '对话框的三处 Add-Type 都应引用 $cs')
    assert.match(script, /Add-Type -TypeDefinition \$cs -OutputAssembly \$dll/)
  }
})

test('pickFolder resolves the chosen directory and treats cancel as an empty string', async t => {
  mockWindowsPicker(t)
  const { calls, spawnImpl } = fakeSpawn({ output: '#< CLIXML\n<Objs>x</Objs>DSH-PAPER-BEGIN\r\nC:\\papers\\2024\nDSH-PAPER-END\n' })
  const dir = await pickFolder({ initialDir: 'C:\\dir', cacheDir: 'C:\\cache', spawnImpl })
  assert.equal(dir, 'C:\\papers\\2024')
  const call = calls[0]
  assert.equal(call.command, 'powershell.exe')
  assert.deepEqual(call.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand'])
  assert.equal(call.options.windowsHide, true)
  assert.equal(call.options.timeout, PICKER_TIMEOUT_MS)
  assert.equal(call.options.env.DSH_PAPER_INITIAL_DIR, 'C:\\dir')
  assert.equal(call.options.env.DSH_PAPER_CACHE_DIR, 'C:\\cache')
  assert.equal(Buffer.from(call.args[4], 'base64').toString('utf16le'), folderPickerScript())
  assert.equal(await pickFolder({ spawnImpl: fakeSpawn({}).spawnImpl }), '')
})

test('pickFolder surfaces the spawn failure the same way the file picker does', async t => {
  mockWindowsPicker(t)
  await assert.rejects(pickFolder({ spawnImpl: fakeSpawn({ stderr: 'no forms\n', code: 1 }).spawnImpl }), /no forms/)
  await assert.rejects(pickFolder({ spawnImpl: fakeSpawn({ signal: 'SIGTERM' }).spawnImpl }), /文件夹选择窗口超时/)
})

test('both dialog scripts parse in real Windows PowerShell', { skip: !canSpawnChildProcess() ? NO_SUBPROCESS : (process.platform !== 'win32' && '语言解析器自检依赖本机 PowerShell') }, async () => {
  for (const [name, script] of [['file', pickerScript()], ['folder', folderPickerScript()]]) {
    assert.equal(await powerShellParseErrors(script), 0, `${name} 对话框脚本有解析错误`)
  }
})

// 解析器看不出 C# 编译错误、也看不出锚点窗口建不出来。这条按生产的 -EncodedCommand / -STA
// 管道真跑一遍文件夹脚本：只把"弹对话框"那一行换成回吐中文目录名 + 两条诊断，其余（here-string
// 内嵌源码 → 编译/加载缓存 DLL、DPI 声明、锚点窗口 Show、BEGIN/END 标记、UTF-8 输出）全走真实实现。
// 冷跑覆盖 DLL 缺失时即时编译，热跑覆盖从缓存加载；中文目录名同时钉住输出编码。
// PROBE 那行是 [DshPaperFolder]::Probe 存在的理由：现代框在个别机器上不可用时产品会静默退回经典树，
// 光跑脚本看不出退回了什么，探测行把"能建 IFileOpenDialog 且能 SetFolder"变成可断言的证据。
test('the folder script compiles its interop DLL and shows the anchor window in real PowerShell',
  { skip: !canSpawnChildProcess() ? NO_SUBPROCESS : (process.platform !== 'win32' && '互操作编译自检依赖本机 PowerShell') }, async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'dsh-paper-cache-'))
    const chosen = join(cacheDir, '论文与资料 2026')
    const lines = folderPickerScript().split('\n')
    const bodyStart = lines.indexOf('$initial = $env:DSH_PAPER_INITIAL_DIR')
    assert.ok(bodyStart > 0, '文件夹脚本的前置/本体重叠结构已变，先修这条自检')
    const script = [...lines.slice(0, bodyStart), ...lines.slice(lines.indexOf("'DSH-PAPER-BEGIN'"))
      // 锚点状态与互操作探测都得显式取证：两者失败都不会让脚本报错（try/catch 兜住后静默降级）。
      .flatMap(line => (line === '$chosen' ? [
        "'ANCHOR=' + ($null -ne $owner)",
        "'PROBE=[' + [DshPaperFolder]::Probe($env:TEMP) + ']'",
        `'${chosen}'`,
      ] : [line]))].join('\n')
    for (const stage of ['冷跑（即时编译并写 DLL）', '热跑（加载缓存 DLL）']) {
      const stdout = await runPowerShell(script, cacheDir)
      assert.deepEqual(selectedPaths(stdout), ['ANCHOR=True', 'PROBE=[]', chosen],
        `${stage}：锚点窗口、互操作 DLL 或中文路径回传有问题`)
    }
    const dlls = (await readdir(cacheDir)).filter(name => name.startsWith('dsh-paper-dialog-'))
    assert.equal(dlls.length, 1, `应只缓存一份互操作 DLL，实际 ${dlls.join(', ')}`)
  })

function runPowerShell(script, cacheDir) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
      windowsHide: true,
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DSH_PAPER_CACHE_DIR: cacheDir },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', rejectPromise)
    child.on('close', (code, signal) => {
      if (signal) return rejectPromise(new Error(`powershell 自检被终止（${signal}）`))
      if (code !== 0) return rejectPromise(new Error(`powershell 自检退出码 ${code}：${stderr.slice(0, 400)}`))
      resolvePromise(stdout)
    })
  })
}

if (process.platform !== 'win32') test('native dialogs still refuse a non-Windows runtime', async () => {
  const { calls, spawnImpl } = fakeSpawn()
  await assert.rejects(pickPdfFiles({ spawnImpl }), { status: 501 })
  await assert.rejects(pickFolder({ spawnImpl }), { status: 501 })
  assert.deepEqual(calls, [])
})
