/**
 * 阅读器明暗与纸色（m4）的纯函数与回退路径。
 *
 * 这些函数都经 loadClient 从 client.js 的 exports 里取（client-parts/05-paper-surface.js
 * 被 sync 内联进 factory，闭包里能看见 paperVariant / PAPER_IDS），不碰 DOM。
 * 纸面渲染器（m9）以两趟管线 + MRT 落地：这里验的是 JS 侧的接线（两张 RGBA8 纹理、
 * drawBuffers 点名两个附件、SURFACE 画进 FBO 而 LIGHT 画到画布）、LIGHT 趟那组
 * 「灯固定关闭」的常量，以及四条回退路径。**真实 GLSL 编译与像素**不在本沙箱能力内。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createReactStub, loadClient } from './helpers.mjs'

const client = () => loadClient(createReactStub()).client
/** 同一份 bundle，但 window 带 matchMedia：用来验非 reduced-motion 那一档（uGrain 不归零）。 */
const motionClient = () => loadClient(createReactStub(), undefined, { matchMedia: () => ({ matches: false }) }).client

test('resolveReaderTheme：light/auto/dark 解析与 auto 取宿主明暗变体', () => {
  const { resolveReaderTheme } = client()
  const groups = {
    light: { paper: true, sheet: 'cotton' },
    auto: { paper: true, sheet: 'night' },
    dark: { paper: false, sheet: 'parchment' },
  }
  // light 档：恒 light，取 cotton 亮变体。
  const light = resolveReaderTheme('light', groups, 'dark')
  assert.equal(light.scheme, 'light')
  assert.equal(light.appearance, 'light')
  assert.equal(light.paperOn, true)
  assert.equal(light.paperSheet, 'cotton')
  assert.equal(light.paperKey, 'cotton-light')
  assert.equal(light.variant.paper, '#eee6d5')
  // dark 档：恒 dark，纸色关时不取变体。
  const dark = resolveReaderTheme('dark', groups, 'light')
  assert.equal(dark.scheme, 'dark')
  assert.equal(dark.appearance, 'dark')
  assert.equal(dark.paperOn, false)
  assert.equal(dark.paperSheet, 'none')
  assert.equal(dark.paperKey, '')
  assert.equal(dark.variant, null)
  // auto 档：按宿主实际明暗取该纸变体。
  const autoLight = resolveReaderTheme('auto', groups, 'light')
  assert.equal(autoLight.appearance, 'light')
  assert.equal(autoLight.paperKey, 'night-light')
  assert.equal(autoLight.variant.paper, '#e9e6f0')
  const autoDark = resolveReaderTheme('auto', groups, 'dark')
  assert.equal(autoDark.appearance, 'dark')
  assert.equal(autoDark.paperKey, 'night-dark')
  assert.equal(autoDark.variant.paper, '#1d1a20')
  // 非法 scheme 夹回 auto：跟随宿主明暗，不钉成浅色。
  const bogusDark = resolveReaderTheme('bogus', groups, 'dark')
  assert.equal(bogusDark.scheme, 'auto')
  assert.equal(bogusDark.appearance, 'dark')
  assert.equal(resolveReaderTheme('bogus', groups, 'light').appearance, 'light')
})

test('resolveReaderTheme：纸色关走浅/深 token，非法 sheet 夹回首张纸', () => {
  const { resolveReaderTheme } = client()
  const off = resolveReaderTheme('auto', { auto: { paper: false, sheet: 'cotton' } }, 'dark')
  assert.equal(off.paperSheet, 'none')
  assert.equal(off.paperKey, '')
  assert.equal(off.vars['--paper-bg'], '#1f2125', '纸色关 + 深外观取深色 token')
  assert.equal(resolveReaderTheme('light', { light: { paper: false, sheet: 'cotton' } }, 'dark').vars['--paper-bg'], '#ffffff', '纸色关 + 浅外观取浅色 token')
  const bad = resolveReaderTheme('light', { light: { paper: true, sheet: '不存在' } }, 'dark')
  assert.equal(bad.paperSheet, 'cotton', '非法 sheet 夹回首张纸')
  assert.equal(bad.variant.id, 'cotton')
})

test('CSS 变量映射：纸色取 paperVariant 的纸与墨，浅深取 token', () => {
  const { readerPaperVars, READER_LIGHT_VARS, READER_DARK_VARS, resolveReaderTheme } = client()
  assert.equal(readerPaperVars('cotton', 'light')['--paper-bg'], '#eee6d5')
  assert.equal(readerPaperVars('cotton', 'light')['--paper-text'], '#2a2019')
  assert.equal(readerPaperVars('cotton', 'light')['--paper-muted'], '#6b5f52')
  assert.equal(readerPaperVars('night', 'dark')['--paper-bg'], '#1d1a20')
  assert.equal(readerPaperVars('night', 'dark')['--paper-text'], '#e6e1ea')
  // 纸色关：vars 就是浅/深 token 本身。
  assert.deepEqual(resolveReaderTheme('light', { light: { paper: false, sheet: 'cotton' } }, 'dark').vars, READER_LIGHT_VARS)
  assert.deepEqual(resolveReaderTheme('dark', { dark: { paper: false, sheet: 'cotton' } }, 'light').vars, READER_DARK_VARS)
  // 纸色开：--paper-bg/--paper-text 取纸的 paper/ink。
  const parchment = resolveReaderTheme('dark', { dark: { paper: true, sheet: 'parchment' } }, 'light')
  assert.equal(parchment.vars['--paper-bg'], '#2d2419')
  assert.equal(parchment.vars['--paper-text'], '#efe2c8')
})

test('readerPaperQuery：只在纸色档带 paper，最终 URL 由 pageImageUrl 拼接', () => {
  const { pageImageUrl, readerPaperQuery } = client()
  // 纯函数：空 paper 返回空串，否则返回 &paper=<sheet>-<appearance>。
  assert.equal(readerPaperQuery(''), '')
  assert.equal(readerPaperQuery('cotton-light'), '&paper=cotton-light')
  // pageImageUrl 自身签名不动、逐字一致（缺省不带任何纸色）。
  assert.equal(pageImageUrl('doc-1', 3), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=1200')
  assert.equal(pageImageUrl('doc-1', 3, 1200, true), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=1200&crop=1')
  // 最终 URL = pageImageUrl(...) + readerPaperQuery(纸样)。
  assert.equal(pageImageUrl('doc-1', 3, 1200, false) + readerPaperQuery('cotton-light'), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=1200&paper=cotton-light')
  assert.equal(pageImageUrl('doc-1', 3, 1200, true) + readerPaperQuery(''), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=1200&crop=1', '非纸色档不带 paper')
})

/** 一个只记账的 WebGL2 替身：不编译、不光栅，只把调用序列留下来（真实编译与像素不在本沙箱能力内）。 */
function fakeWebgl2(options = {}) {
  const calls = []
  let next = 1
  const handle = kind => ({ kind, id: next++ })
  const record = (name, ...args) => { calls.push([name, ...args]) }
  const gl = {
    calls,
    VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632,
    ARRAY_BUFFER: 34962, STATIC_DRAW: 35044, FLOAT: 5126, TRIANGLES: 4,
    RGBA8: 32856, TEXTURE_2D: 3553, TEXTURE_MIN_FILTER: 10241, TEXTURE_MAG_FILTER: 10240, NEAREST: 9728,
    FRAMEBUFFER: 36160, COLOR_ATTACHMENT0: 36064, COLOR_ATTACHMENT1: 36065,
    TEXTURE0: 33984, TEXTURE1: 33985,
    COMPILE_STATUS: 35713, LINK_STATUS: 35714,
    createProgram: () => handle('program'),
    createShader: kind => handle('shader:' + kind),
    shaderSource() {}, compileShader() {}, attachShader() {}, bindAttribLocation() {}, linkProgram() {},
    getShaderParameter: () => options.compile !== false,
    getShaderInfoLog: () => 'compile failed',
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getUniformLocation: (program, name) => ({ program, name }),
    createBuffer: () => handle('buffer'),
    bindBuffer() {}, bufferData() {}, enableVertexAttribArray() {}, vertexAttribPointer() {},
    createFramebuffer: () => handle('framebuffer'),
    bindFramebuffer: (target, framebuffer) => record('bindFramebuffer', target, framebuffer),
    createTexture: () => handle('texture'),
    bindTexture: (target, texture) => record('bindTexture', target, texture),
    texStorage2D: (target, levels, format, width, height) => record('texStorage2D', target, levels, format, width, height),
    texParameteri() {},
    framebufferTexture2D: (target, attachment, texTarget, texture, level) => record('framebufferTexture2D', target, attachment, texTarget, texture, level),
    drawBuffers: buffers => record('drawBuffers', buffers),
    useProgram: program => record('useProgram', program),
    viewport() {}, activeTexture() {},
    uniform1f: (location, value) => record('uniform1f', location.name, value),
    uniform1i: (location, value) => record('uniform1i', location.name, value),
    uniform2f: (location, a, b) => record('uniform2f', location.name, a, b),
    uniform2fv() {}, uniform3fv() {}, uniform4fv() {},
    uniform3f: (location, ...values) => record('uniform3f', location.name, ...values),
    drawArrays: mode => record('drawArrays', mode),
    isContextLost: () => options.lost === true,
    deleteTexture() {}, deleteFramebuffer() {}, deleteBuffer() {}, deleteProgram() {},
  }
  return gl
}

/** 某个 uniform 每次被设置的值，按调用顺序。 */
function uniformValues(gl, name) {
  const setters = ['uniform1f', 'uniform1i', 'uniform2f', 'uniform3f']
  return gl.calls.filter(call => setters.includes(call[0]) && call[1] === name).map(call => call.slice(2))
}

test('createPaperSurface：两趟管线走 MRT，SURFACE 画进 FBO 后 LIGHT 才画到画布', () => {
  const { createPaperSurface, paperSizeScale, paperAmbientTint } = motionClient()
  const gl = fakeWebgl2()
  let removed = false
  const canvas = { getContext: () => gl, style: {}, remove() { removed = true } }
  const host = { appendChild() {}, getBoundingClientRect: () => ({ width: 1200, height: 800 }) }
  const surface = createPaperSurface({ canvas, host, variant: { paper: '#eee6d5', surface: { crinkle: 0.3, felt: 1, laid: 0, linen: 0, mottle: 0.08, age: 0 } } })
  assert.notEqual(surface, null, 'GL 齐全时建得出来')
  surface.render()

  // MRT：两张 RGBA8 纹理挂到两个颜色附件，drawBuffers 点名这两个。
  const storage = gl.calls.filter(call => call[0] === 'texStorage2D')
  assert.equal(storage.length, 2, '两张纹理')
  for (const call of storage) {
    assert.equal(call[3], gl.RGBA8, 'RGBA8 附着')
    assert.deepEqual(call.slice(4), [1200, 800], '纹理尺寸 = CSS 尺寸 × devicePixelRatio(1)')
  }
  const attachments = gl.calls.filter(call => call[0] === 'framebufferTexture2D').map(call => call[2])
  assert.deepEqual(attachments, [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
  const buffers = gl.calls.filter(call => call[0] === 'drawBuffers')
  assert.equal(buffers.length, 1)
  assert.deepEqual(buffers[0][1], [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])

  // 两趟：SURFACE 画进 FBO，LIGHT 画到默认帧缓冲（null）。
  const draws = []
  let framebuffer = null
  let program = null
  for (const call of gl.calls) {
    if (call[0] === 'bindFramebuffer') framebuffer = call[2]
    else if (call[0] === 'useProgram') program = call[1]
    else if (call[0] === 'drawArrays') draws.push({ framebuffer, program })
  }
  assert.equal(draws.length, 2, '一次重绘 = 两趟 = 两次 drawArrays')
  assert.notEqual(draws[0].framebuffer, null, 'SURFACE 趟画进 FBO')
  assert.equal(draws[1].framebuffer, null, 'LIGHT 趟画到画布')
  assert.notEqual(draws[0].program, draws[1].program, '两趟各一个 program')

  // 材质与尺寸 uniform 一律照旧：uSize=CSS 宽高、uScale=dpr、uSeed=3.7、uFold=h*.38、uPaper 公式、uTexture=1。
  assert.deepEqual(uniformValues(gl, 'uSize')[0], [1200, 800])
  assert.deepEqual(uniformValues(gl, 'uScale')[0], [1])
  assert.deepEqual(uniformValues(gl, 'uSeed')[0], [3.7])
  assert.deepEqual(uniformValues(gl, 'uFold')[0], [800 * 0.38])
  assert.deepEqual(uniformValues(gl, 'uTexture')[0], [1])
  assert.deepEqual(uniformValues(gl, 'uPaper')[0], [paperSizeScale(1200, 800)])

  // LIGHT 趟：灯固定关闭，只留环境光与纸纹起伏。
  assert.deepEqual(uniformValues(gl, 'uLamp')[0], [0])
  assert.deepEqual(uniformValues(gl, 'uAmbient')[0], [1])
  assert.deepEqual(uniformValues(gl, 'uRelief')[0], [1.44])
  assert.deepEqual(uniformValues(gl, 'uGrain')[0], [0.1], '非 reduced-motion 取 SETTINGS.grain')
  assert.deepEqual(uniformValues(gl, 'uSource')[0], [0])
  assert.deepEqual(uniformValues(gl, 'uSoft')[0], [0])
  assert.deepEqual(uniformValues(gl, 'uExposure')[0], [1])
  const tint = uniformValues(gl, 'uAmbientTint')[0]
  assert.equal(tint.length, 3)
  const expectedTint = paperAmbientTint('#241a14', 0.4)
  tint.forEach((value, index) => assert.ok(Math.abs(value - expectedTint[index]) < 1e-12))
  assert.ok(uniformValues(gl, 'uTime')[0][0] >= 0, 'uTime 是秒数')

  // 尺寸没变时第二次重绘只跑 LIGHT 趟，MRT 不重建。
  const mark = gl.calls.length
  surface.render()
  const added = gl.calls.slice(mark)
  assert.equal(added.filter(call => call[0] === 'drawArrays').length, 1)
  assert.equal(added.filter(call => call[0] === 'texStorage2D').length, 0)

  // 回退：dispose 摘掉画布，之后 render 不再画。
  surface.dispose()
  assert.equal(removed, true)
  const after = gl.calls.length
  surface.render()
  assert.equal(gl.calls.length, after)
})

test('createPaperSurface：prefers-reduced-motion 时颗粒与时间一起归零', () => {
  const { createPaperSurface } = client()
  const gl = fakeWebgl2()
  const canvas = { getContext: () => gl, style: {}, remove() {} }
  const surface = createPaperSurface({ canvas, host: { appendChild() {}, getBoundingClientRect: () => ({ width: 10, height: 10 }) } })
  surface.render()
  assert.deepEqual(uniformValues(gl, 'uGrain')[0], [0])
  assert.deepEqual(uniformValues(gl, 'uTime')[0], [0])
})

test('createPaperSurface.setVariant：同一个 canvas 换纸样重画，不重建纹理', () => {
  const { createPaperSurface, paperSwatchVariantOf } = motionClient()
  const gl = fakeWebgl2()
  const canvas = { getContext: () => gl, style: {}, remove() {} }
  const host = { appendChild() {}, getBoundingClientRect: () => ({ width: 1200, height: 800 }) }
  const surface = createPaperSurface({ canvas, host, variant: paperSwatchVariantOf('cotton') })
  surface.render()
  const storage = gl.calls.filter(call => call[0] === 'texStorage2D').length
  surface.setVariant(paperSwatchVariantOf('linen'))
  surface.render()
  assert.equal(uniformValues(gl, 'uFelt').at(-1)[0], 0, '亚麻纸不再用棉浆纸的 felt')
  assert.equal(uniformValues(gl, 'uLinen').at(-1)[0], 1, '亚麻纸用 linen 纹理强度')
  assert.equal(gl.calls.filter(call => call[0] === 'texStorage2D').length, storage, '换纸样不重建 MRT 纹理')
  surface.dispose()
})

test('纸色示例变体取各纸原生外观；纸色底色与原有纸样一致', () => {
  const { paperSwatchVariantOf, paperSwatchOf } = client()
  for (const id of ['cotton', 'laid', 'linen', 'onionskin', 'parchment', 'night']) {
    const variant = paperSwatchVariantOf(id)
    assert.equal(variant.id, id)
    assert.equal(paperSwatchOf(id), variant.paper)
    assert.equal(variant.appearance, id === 'night' ? 'dark' : 'light')
    assert.ok(variant.surface != null, '小样必须带同一张纸的 surface 参数')
  }
})

test('mountPaperSwatches：一个 WebGL2 context 依次画六张纸，2D 小样叠回各自色块', () => {
  const { mountPaperSwatches } = motionClient()
  const gl = fakeWebgl2()
  let lost = false
  gl.getExtension = name => name === 'WEBGL_lose_context' ? { loseContext() { lost = true } } : null
  const drawCalls = []
  const made = []
  let sharedCanvas = null
  const doc = {
    createElement(tag) {
      assert.equal(tag, 'canvas')
      if (sharedCanvas === null) {
        sharedCanvas = { width: 0, height: 0, style: {}, getContext: type => type === 'webgl2' ? gl : null, remove() {} }
        made.push(sharedCanvas)
        return sharedCanvas
      }
      const screen = {
        width: 0, height: 0, className: '', attributes: {}, removed: false,
        style: {}, setAttribute(name, value) { this.attributes[name] = value },
        getContext: type => type === '2d' ? { drawImage(...args) { drawCalls.push([this, ...args]) } } : null,
        remove() { this.removed = true },
      }
      made.push(screen)
      return screen
    },
  }
  const ids = ['cotton', 'laid', 'linen', 'onionskin', 'parchment', 'night']
  const hosts = new Map(ids.map(id => [id, { children: [], appendChild(node) { this.children.push(node) }, getBoundingClientRect: () => ({ width: 120, height: 80 }) }]))
  const previousRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0 // 后台标签页的 rAF 不回调，首帧不能等它。
  let stop
  try { stop = mountPaperSwatches(hosts, doc) } finally {
    if (previousRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = previousRaf
  }
  assert.equal(typeof stop, 'function', '挂载后返回清理函数')
  assert.equal(made.length, 7, '一张共享 WebGL 画布 + 六张 2D 小样画布')
  assert.equal(gl.calls.filter(call => call[0] === 'drawArrays').length, 12, '六张纸各走 SURFACE + LIGHT 两趟')
  assert.equal(drawCalls.length, 6, '六张纸各拷回一张 2D 小样')
  for (const [index, id] of ids.entries()) {
    const host = hosts.get(id)
    assert.equal(host.children.length, 1, id + ' 宿主有纸纹层')
    const screen = host.children[0]
    assert.equal(screen.className, 'paper-sheet-swatch-texture')
    assert.equal(screen.attributes['aria-hidden'], 'true')
    assert.equal(screen.width, 120)
    assert.equal(screen.height, 80)
    assert.equal(drawCalls[index][1], sharedCanvas, id + ' 的小样从共享画布拷像素')
  }
  stop()
  for (const screen of made.slice(1)) assert.equal(screen.removed, true, '清理函数移除六张 2D 小样')
  assert.equal(lost, true, '清理时释放共享 WebGL2 context')
})

test('mountPaperSwatches：没有 WebGL2 时保留平色，不挂纸纹小样', () => {
  const { mountPaperSwatches } = client()
  const doc = { createElement: () => ({ width: 0, height: 0, style: {}, getContext: () => null, remove() {} }) }
  const host = { children: [], appendChild(node) { this.children.push(node) }, getBoundingClientRect: () => ({ width: 120, height: 80 }) }
  const stop = mountPaperSwatches(new Map([['cotton', host]]), doc)
  assert.equal(typeof stop, 'function')
  assert.equal(host.children.length, 0, '无 GL 时只留纸色底')
  stop()
})

test('createPaperSurface：四条回退路径都返回 null 且不抛错', () => {
  const { createPaperSurface } = client()
  // ① 建不出带 getContext 的画布（替身 document 就是这一档）。
  assert.equal(createPaperSurface({}), null)
  assert.equal(createPaperSurface({ host: { appendChild() {} } }), null)
  assert.equal(createPaperSurface({ canvas: {} }), null)
  // ② 拿不到 WebGL2：返回 null / undefined / 抛错都一律回退。
  assert.equal(createPaperSurface({ canvas: { getContext: () => null } }), null)
  assert.equal(createPaperSurface({ canvas: { getContext: () => undefined } }), null)
  assert.equal(createPaperSurface({ canvas: { getContext: () => { throw new Error('no gl') } } }), null)
  // ② 的补丁：WebGL1 不支持 MRT，连问都不问就回退（只请求过 webgl2）。
  const asked = []
  const gl = fakeWebgl2()
  const canvas = { getContext: type => { asked.push(type); return type === 'webgl2' ? undefined : gl }, style: {}, remove() {} }
  assert.equal(createPaperSurface({ canvas }), null)
  assert.deepEqual(asked, ['webgl2'])
  // ③ 着色器编译失败。
  assert.equal(createPaperSurface({ canvas: { getContext: () => fakeWebgl2({ compile: false }) } }), null)
  // ④ 上下文在创建时就已丢失。
  assert.equal(createPaperSurface({ canvas: { getContext: () => fakeWebgl2({ lost: true }) } }), null)
})

test('纸面着色器：上游 SURFACE / LIGHT 逐字移植（双输出 / 采样 / gobo / 颗粒）', () => {
  const { PAPER_SURFACE_VERT, PAPER_SURFACE_FRAG, PAPER_LIGHT_FRAG } = client()
  assert.match(PAPER_SURFACE_VERT, /^#version 300 es/)
  assert.match(PAPER_SURFACE_VERT, /in vec2 aPos;/)
  // SURFACE 趟：双 MRT 输出、内联 NOISE、纸样与法线的两条赋值。
  assert.match(PAPER_SURFACE_FRAG, /layout\(location = 0\) out vec4 outAlbedo;/)
  assert.match(PAPER_SURFACE_FRAG, /layout\(location = 1\) out vec4 outNormal;/)
  assert.match(PAPER_SURFACE_FRAG, /float hash12\(vec2 p\)/)
  assert.match(PAPER_SURFACE_FRAG, /float fbm\(vec2 p\)/)
  assert.match(PAPER_SURFACE_FRAG, /outAlbedo = vec4\(albedo\(p\), 1\.0\);/)
  assert.match(PAPER_SURFACE_FRAG, /outNormal = vec4\(n\.xy \* 0\.5 \+ 0\.5, 0\.0, 1\.0\);/)
  // 旧单趟那层「纸色相乘」已删：SURFACE 只说材质，不带任何纸底色。
  assert.doesNotMatch(PAPER_SURFACE_FRAG, /uTint/)
  // LIGHT 趟：两张纹理、gobo 窗光、颗粒与灯门。
  assert.match(PAPER_LIGHT_FRAG, /uniform sampler2D uAlbedo; uniform sampler2D uNormal;/)
  assert.match(PAPER_LIGHT_FRAG, /texelFetch\(uAlbedo, texel, 0\)\.rgb/)
  assert.match(PAPER_LIGHT_FRAG, /texelFetch\(uNormal, texel, 0\)\.xy/)
  assert.match(PAPER_LIGHT_FRAG, /float gobo\(vec2 p\)/)
  assert.match(PAPER_LIGHT_FRAG, /uniform float uGrain; uniform float uTime; uniform float uSoft;/)
  assert.match(PAPER_LIGHT_FRAG, /uGrain \* 0\.045 \+ 1\.5 \/ 255\.0/)
  assert.match(PAPER_LIGHT_FRAG, /\* uLamp;/)
})

test('LIGHT 趟的固定 uniform：灯关闭，环境光取上游默认房间色', () => {
  const { PAPER_LIGHT_FIXED, paperAmbientTint, paperTintChannel, paperSizeScale } = client()
  assert.equal(PAPER_LIGHT_FIXED.uLamp, 0, '灯固定关闭')
  assert.equal(PAPER_LIGHT_FIXED.uAmbient, 1)
  assert.equal(PAPER_LIGHT_FIXED.uRelief, 1.44, '2 * SETTINGS.paperIllumination(.72)')
  assert.equal(PAPER_LIGHT_FIXED.uGrain, 0.1, 'SETTINGS.grain')
  assert.equal(PAPER_LIGHT_FIXED.uSource, 0)
  assert.equal(PAPER_LIGHT_FIXED.uSoft, 0)
  assert.equal(PAPER_LIGHT_FIXED.uExposure, 1)
  assert.deepEqual(PAPER_LIGHT_FIXED.uTint, [1, 1, 1])
  assert.deepEqual(PAPER_LIGHT_FIXED.uLightPos, [0, 0, 1])
  assert.deepEqual(PAPER_LIGHT_FIXED.uLightDir, [0, 0, -1])
  assert.deepEqual(PAPER_LIGHT_FIXED.uCone, [0, 1])
  assert.deepEqual(PAPER_LIGHT_FIXED.uWindow, [0, 0, 0, 0])
  assert.deepEqual(PAPER_LIGHT_FIXED.uPanes, [1, 1, 0, 0])
  // tintChannel 展开：1 + ((.6 + c * 1.5) - 1) * .4 = .84 + .6c。
  assert.ok(Math.abs(paperTintChannel(0, 0.4) - 0.84) < 1e-12)
  assert.ok(Math.abs(paperTintChannel(1, 0.4) - 1.44) < 1e-12)
  // 房间色取上游 THEMES['paper-and-ink'].palette.room = #241a14。
  const tint = paperAmbientTint('#241a14', 0.4)
  const expected = [0.924706, 0.901176, 0.887059]
  tint.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < 1e-6, `第 ${index} 分量 ${value} ≈ ${expected[index]}`))
  // uPaper 的公式：clamp(sqrt(w * h) / 700, 0.9, 1.9)。
  assert.equal(paperSizeScale(1200, 800), Math.sqrt(1200 * 800) / 700)
  assert.equal(paperSizeScale(100, 100), 0.9)
  assert.equal(paperSizeScale(4000, 4000), 1.9)
})

test('灯与指针光不移植：没有 buildRig / uPointer，也不再给指针留 ref 或监听', () => {
  const source = readFileSync(new URL('../lib/client-parts/05-paper-surface.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /buildRig/)
  assert.doesNotMatch(source, /uPointer/)
  assert.doesNotMatch(source, /uLamp\s*:\s*1/)
  const clientSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(clientSource, /paperPointerRef/)
  assert.doesNotMatch(clientSource, /uPointer/)
})
