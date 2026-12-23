import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { platform } from 'node:os'
import { childEnvironment } from './mineru-sdk.js'

// 系统选择窗口经 Windows PowerShell 的 Windows Forms / shell 对话框实现:
// dsh 宿主是普通 node 进程(无原生对话框 API),powershell 随 Windows 自带,
// 对话框是宿主同一交互会话里的顶层窗口，挂在一个真 Show 出来的透明置顶锚点上，
// 否则会被 DSH 窗口压到后面（用户看到的是按钮一直转圈、找不到弹窗）。
// spawn 的 timeout 选项(Node ≥15.13 文档化)超时后 killSignal 终止子进程,
// 'close' 事件带 signal 触发,picker 据此拒绝。
export const PICKER_TIMEOUT_MS = 10 * 60 * 1000

// 互操作源码编译一次缓存成 DLL(按源码哈希命名)——同机实测冷跑即时编译 886ms、热跑只加载
// 程序集 400ms(都含 powershell 起停)，即每次点击省 ~490ms，是点击到弹出延迟的大头。
// 哈希进了文件名,改源码自动重建。
//
// 里面两块:DPI 声明(高缩放屏不发虚)与文件夹选择。文件夹选择必须走 IFileOpenDialog:
// 本机 Windows PowerShell 5.1 载的是 .NET Framework 4.0 的 System.Windows.Forms,
// FolderBrowserDialog 没有 AutoUpgradeEnabled(反射实测属性只有 Description/RootFolder/
// SelectedPath/ShowNewFolderButton),弹出来是经典"浏览文件夹"树视图,且无视 SelectedPath。
const INTEROP_CSHARP = `using System;
using System.Runtime.InteropServices;

public static class DshPaperDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int awareness);
}

public static class DshPaperFolder {
  const uint FOS_PICKFOLDERS = 0x20;
  const uint FOS_FORCEFILESYSTEM = 0x40;
  const uint FOS_DONTADDTORECENT = 0x2000000;
  const uint SIGDN_FILESYSPATH = 0x80058000;

  [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")] class FileOpenDialogRCW { }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppvOut);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  // IFileOpenDialog 继承 IFileDialog 继承 IModalWindow,C# 要把整张 vtable 摊平声明,顺序错一位就调错函数。
  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr hwndOwner);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pStream);
    void GetResults(out IntPtr ppenum);
    void GetSelectedItems(out IntPtr ppsai);
  }

  [DllImport("shell32.dll")] static extern int SHCreateItemFromParsingName([MarshalAs(UnmanagedType.LPWStr)] string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);

  static IFileOpenDialog Configure(string initial, string title) {
    var dialog = (IFileOpenDialog)new FileOpenDialogRCW();
    dialog.SetOptions(FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_DONTADDTORECENT);
    if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
    if (!string.IsNullOrEmpty(initial)) {
      Guid riid = typeof(IShellItem).GUID;
      IShellItem item;
      // 初始目录不存在时这里返回失败码,跳过即可——不能因为工作目录被删就开不出窗口。
      if (SHCreateItemFromParsingName(initial, IntPtr.Zero, ref riid, out item) == 0 && item != null) dialog.SetFolder(item);
    }
    return dialog;
  }

  // 无 UI 自检:建实例、设选项与初始目录,但不弹窗口。测试与排障用它证明互操作在本机可用。
  public static string Probe(string initial) {
    try { Configure(initial, null); return ""; } catch (Exception error) { return error.Message; }
  }

  // 取消或关掉窗口返回 $null;确定返回文件系统绝对路径。
  public static string Pick(IntPtr owner, string initial, string title) {
    var dialog = Configure(initial, title);
    if (dialog.Show(owner) != 0) return null;
    IShellItem result;
    dialog.GetResult(out result);
    string path;
    result.GetDisplayName(SIGDN_FILESYSPATH, out path);
    return path;
  }
}`
const DLL_NAME = `dsh-paper-dialog-${createHash('sha256').update(INTEROP_CSHARP).digest('hex').slice(0, 12)}.dll`

function pickerError(message) {
  const error = new Error(message)
  error.status = 501
  return error
}

// 两种对话框(选文件 / 选文件夹)共用的前置:关掉进度流、声明 DPI 感知、备好顶层 owner。
function dialogPrelude() {
  return [
    // 进度流会以 CLIXML 形式混入 stdout,先关掉;真实输出再用 BEGIN/END 标记包住。
    "$ProgressPreference = 'SilentlyContinue'",
    // stdout 被管道接管时,PowerShell 按控制台代码页编码输出;OEM 码不是 65001 的机器上,中文
    // 目录名会被我们按 UTF-8 解成乱码、再被报成"无法打开文件夹"。显式钉成 UTF-8;宿主取值
    // 失败(非交互、无控制台等)只影响这一行,不能让整次选择失败,所以吞掉并保留默认编码。
    'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
    // 互操作源码只以 here-string 内嵌**一次**并放进 $cs,三处使用(补建 DLL、无缓存目录即时编译、
    // 缓存损坏后回退)都引用它。整脚本文本经 UTF-16LE base64 作为 -EncodedCommand 传给
    // powershell.exe,而 CreateProcess 的命令行上限是 32767 个字符——源码(约 3.6KB,含
    // IFileOpenDialog 摊平的整张 vtable)一旦像之前那样重复三遍,编码后就是 36080 字符,
    // spawn 直接 ENAMETOOLONG、两个选择窗口全塌。test/picker.test.js 钉住这条长度契约。
    "$cs = @'",
    INTEROP_CSHARP,
    "'@",
    // 进程默认无 DPI 感知(实测 powershell.exe awareness=0),高缩放屏上对话框会被
    // 位图拉伸发虚;先声明 per-monitor v2,旧系统不支持 context API 时退回 shcore。
    // 互操作编译一次缓存成 DLL(runtime/dsh-paper/cache,按源码哈希命名),
    // 之后每次点击只加载程序集;DLL 缺失时即时编译补建,损坏时删除后回退即时编译。
    '$cache = $env:DSH_PAPER_CACHE_DIR',
    'if ($cache -and -not (Test-Path -LiteralPath $cache)) { New-Item -ItemType Directory -Path $cache -Force | Out-Null }',
    `$dll = if ($cache) { Join-Path $cache '${DLL_NAME}' } else { $null }`,
    'try {',
    '  if ($dll -and -not (Test-Path -LiteralPath $dll)) { Add-Type -TypeDefinition $cs -OutputAssembly $dll | Out-Null }',
    '  if ($dll) { Add-Type -Path $dll | Out-Null } else { Add-Type -TypeDefinition $cs | Out-Null }',
    '} catch {',
    '  if ($dll) { Remove-Item -LiteralPath $dll -Force -ErrorAction SilentlyContinue | Out-Null }',
    '  Add-Type -TypeDefinition $cs | Out-Null',
    '}',
    'if (-not [DshPaperDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [DshPaperDpi]::SetProcessDpiAwareness(2) | Out-Null }',
    'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
    'Add-Type -AssemblyName System.Drawing | Out-Null',
    // owner 必须真的显示出来:TopMost 只对已创建的窗口生效,从没 Show 过的 Form 只是个还没建
    // 句柄的对象,对话框因此会被 DSH 桌面窗口压到后面——实测表现为按钮"一直在选择中"却找不到窗口。
    // 1×1、Opacity 0 的透明锚点放在主屏工作区中央:看不见,但对话框以它为中心且浮在最上层。
    // 整段可失败:没有窗口站/无主屏(服务上下文、RDP 边界)时退回 $null owner,
    // 对话框照样能开(只是可能不在最前),不能因为锚点建不出来就让选择功能报错。
    '$owner = $null',
    'try {',
    '  $anchor = New-Object System.Windows.Forms.Form',
    '  $anchor.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '  $anchor.TopMost = $true',
    '  $anchor.ShowInTaskbar = $false',
    '  $anchor.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
    '  $anchor.Size = New-Object System.Drawing.Size(1, 1)',
    '  $screen = [System.Windows.Forms.Screen]::PrimaryScreen',
    '  if ($screen) { $bounds = $screen.WorkingArea; $anchor.Location = New-Object System.Drawing.Point([int]($bounds.X + $bounds.Width / 2), [int]($bounds.Y + $bounds.Height / 2)) }',
    '  $anchor.Opacity = 0',
    '  $anchor.Show() | Out-Null',
    '  $anchor.Activate() | Out-Null',
    '  [System.Windows.Forms.Application]::DoEvents() | Out-Null',
    '  $owner = $anchor',
    '} catch { $owner = $null }',
    // 对话框的 owner 句柄:有锚点用它的 HWND,没有则传 Zero / 无参重载,两条路都能开窗口。
    '$ownerHandle = if ($owner) { $owner.Handle } else { [IntPtr]::Zero }',
  ]
}

// 对话框本体 + 输出标记。两个对话框的差别只在中间这段（怎么建、初始目录写进哪个属性、
// 确定后回吐什么），前置与 BEGIN/END 标记管道完全一致。
function dialogScript({ body, emit }) {
  return [
    ...dialogPrelude(),
    ...body,
    "'DSH-PAPER-BEGIN'",
    ...emit,
    "'DSH-PAPER-END'",
  ].join('\n')
}

const FILE_DIALOG = dialogScript({
  body: [
    '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
    "$dialog.Title = '选择 PDF（可按住 Ctrl 多选）'",
    "$dialog.Filter = 'PDF 文件 (*.pdf)|*.pdf|全部文件 (*.*)|*.*'",
    '$dialog.Multiselect = $true',
    '$dialog.CheckFileExists = $true',
    // 初始目录经环境变量读取,脚本完全静态,不拼接任何外部数据。
    '$initial = $env:DSH_PAPER_INITIAL_DIR',
    'if ($initial) { $dialog.InitialDirectory = $initial }',
    // 有锚点窗口时带 owner 打开(浮在最前)，锚点建不出来时退回无 owner 重载——两条路都比报错强。
    'if ($owner) { $result = $dialog.ShowDialog($owner) } else { $result = $dialog.ShowDialog() }',
    'if ($result -ne [System.Windows.Forms.DialogResult]::OK) { return }',
  ],
  emit: ['$dialog.FileNames'],
})

const FOLDER_TITLE = '选择要扫描 PDF 的文件夹（含其下最多两层子目录）'

const FOLDER_DIALOG = dialogScript({
  body: [
    '$initial = $env:DSH_PAPER_INITIAL_DIR',
    '$chosen = $null',
    '$modern = $false',
    // 首选资源管理器风格的 IFileOpenDialog：能定位到初始目录、能直接进任意盘。
    'try { $chosen = [DshPaperFolder]::Pick($ownerHandle, $initial, \'' + FOLDER_TITLE + '\'); $modern = $true } catch { $chosen = $null }',
    // 互操作在个别机器上不可用（COM 被策略拦、shell32 缺符号等）才退回经典树视图，
    // 至少"能选"这条功能不塌；退回时 SelectedPath 可能被无视，属可接受的降级。
    'if (-not $modern) {',
    '  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    `  $dialog.Description = '${FOLDER_TITLE}'`,
    '  $dialog.ShowNewFolderButton = $false',
    '  if ($initial -and (Test-Path -LiteralPath $initial -PathType Container)) { $dialog.SelectedPath = $initial }',
    '  if ($owner) { $result = $dialog.ShowDialog($owner) } else { $result = $dialog.ShowDialog() }',
    '  if ($result -ne [System.Windows.Forms.DialogResult]::OK) { return }',
    '  $chosen = $dialog.SelectedPath',
    '}',
    // 取消时 Pick 返回 null；选了 shell 节点（如"此电脑"）拿不到文件系统路径，同样按取消处理。
    'if (-not $chosen) { return }',
  ],
  emit: ['$chosen'],
})

export function pickerScript() {
  return FILE_DIALOG
}

export function folderPickerScript() {
  return FOLDER_DIALOG
}

export function selectedPaths(stdout) {
  // CLIXML 噪声可能不带换行地与标记同行拼接,所以不能整行匹配。
  //
  // 🔴 也不能拿 `lastIndexOf('DSH-PAPER-BEGIN')` 随便找个位置就切：路径本身可能含这几个字。
  // 实测 `C:\\DSH-PAPER-BEGIN\\a.pdf` 被切成 `\a.pdf`（上一段标记本身被当成了正文），
  // 而含 END 的路径会漏掉自己的尾巴。选出来的路径是要拿去开文件的，切错等于指向另一个位置。
  //
  // 判据改成「标记必须**独占一行**」：允许行首有 CLIXML 噪声，但标记之后到行尾不能再有内容。
  // 这样路径里出现这几个字不会被误认，噪声粘连也照旧能认出来。
  const beginPattern = /(?:^|[\r\n])[^\r\n]*?DSH-PAPER-BEGIN\s*(?=\r?\n|$)/g
  const endPattern = /(?:^|[\r\n])[^\r\n]*?DSH-PAPER-END\s*(?=\r?\n|$)/g
  let begin
  for (const match of stdout.matchAll(beginPattern)) begin = match
  let end
  for (const match of stdout.matchAll(endPattern)) end = match
  if (begin === undefined || end === undefined) return []
  const from = begin.index + begin[0].length
  const to = end.index
  if (to < from) return []
  return stdout.slice(from, to).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
}

async function runDialog(script, { initialDir = '', cacheDir = '', spawnImpl = spawn }, { label, manualHint }) {
  if (platform() !== 'win32') throw pickerError(`系统${label}窗口仅支持 Windows，${manualHint}`)
  // -EncodedCommand 传 UTF-16LE base64,脚本完全静态;初始目录与 DLL 缓存目录经
  // 环境变量字节精确传入,不做任何脚本拼接(PS 单引号转义虽可行,但拼接构造对模板改动脆弱)。
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  // The dialog process gets the same allowlist as the MinerU SDK bridge: `process.env`
  // holds the MinerU token and whatever else the host was started with, and a spawned
  // process can surface its environment through output, `env`, or a spill file. The two
  // directories this script reads are passed on top of the allowlist, never inherited.
  const env = childEnvironment({
    ...(initialDir ? { DSH_PAPER_INITIAL_DIR: initialDir } : {}),
    ...(cacheDir ? { DSH_PAPER_CACHE_DIR: cacheDir } : {}),
  }, process.env)
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded], {
      windowsHide: true,
      timeout: PICKER_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    })
    let settled = false
    // 🔴 **先收字节、最后一次性解码**：`stdout += chunk` 会对每个 chunk 各解一次 UTF-8，
    // 一个中文字符刚好跨在两块之间时就被解成两个 U+FFFD —— 路径跟着坏掉，症状是
    // 「文件明明在，却说找不到」。分块边界取决于管道缓冲与路径长度，换台机器/换批文件
    // 就可能复现，所以这里按 Buffer 累积、close 时统一 toString('utf8')。
    const outChunks = []
    const errChunks = []
    const collect = into => chunk => { into.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')) }
    const fail = error => {
      if (settled) return
      settled = true
      rejectPromise(error)
    }
    child.stdout?.on?.('data', collect(outChunks))
    child.stderr?.on?.('data', collect(errChunks))
    child.on('error', error => fail(new Error(`无法打开系统${label}窗口：${error.message}`)))
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr = Buffer.concat(errChunks).toString('utf8')
      if (signal) return rejectPromise(new Error(`${label}窗口超时未关闭，已终止`))
      if (code !== 0) return rejectPromise(new Error(`无法打开系统${label}窗口：${stderr.trim().split(/\r?\n/).at(-1) || `退出码 ${code}`}`))
      resolvePromise(selectedPaths(stdout))
    })
  })
}

export async function pickPdfFiles(options = {}) {
  return runDialog(FILE_DIALOG, options, { label: '文件选择', manualHint: '请手动粘贴 PDF 路径' })
}

/** 弹出文件夹选择窗口;返回所选文件夹的绝对路径,取消时返回空串。 */
export async function pickFolder(options = {}) {
  // 非 Windows 上这条没有替代窗口：只能逐篇走「添加并解析」，所以提示写那条路，
  // 而不是让用户去找一个不存在的「粘贴文件夹」入口。
  const [dir] = await runDialog(FOLDER_DIALOG, options, { label: '文件夹选择', manualHint: '请改用「添加并解析」逐篇粘贴 PDF 路径' })
  return dir ?? ''
}
