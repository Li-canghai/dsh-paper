    // ---- 阅读器明暗与纸色（m4）----
    /** 明暗三档的合法取值（浅色 / 跟随 / 深色）。 */
    const READER_SCHEME_IDS = ['light', 'auto', 'dark']
    /** 非纸色档的浅色 token：白底深墨。 */
    const READER_LIGHT_VARS = { '--paper-bg': '#ffffff', '--paper-text': '#1b1d20', '--paper-muted': '#747b86', '--paper-border': '#dfe3e8', '--paper-card': '#f6f7f8', '--paper-sidebar': '#f6f7f8' }
    /** 非纸色档的深色 token：现行为（沿用宿主深色主题的观感）。 */
    const READER_DARK_VARS = { '--paper-bg': '#1f2125', '--paper-text': '#e6e7e9', '--paper-muted': '#9aa0a6', '--paper-border': '#34373c', '--paper-card': '#26282d', '--paper-sidebar': '#26282d' }

    /** 一张纸某个外观变体 → 阅读器内 --paper-* 覆盖。paper/ink/inkMuted/inkFaint 逐字取自 paperVariant。 */
    function readerPaperVars(id, appearance) {
      const variant = paperVariant(id, appearance)
      return {
        '--paper-bg': variant.paper,
        '--paper-text': variant.ink,
        '--paper-muted': variant.inkMuted,
        '--paper-border': variant.inkFaint,
        '--paper-card': variant.paper,
        '--paper-sidebar': variant.paper,
      }
    }

    /**
     * 解析「当前档 + 纸色」为最终渲染参数（纯函数）。
     *
     * - scheme：明暗三档 light / auto / dark，非法值夹回 auto（跟随宿主）；
     * - appearance：dark 档恒 dark、light 档恒 light，auto 按宿主实际明暗（hostAppearance）；
     * - 纸色关时 paperSheet 为 'none'、paperKey 为空，颜色取浅/深 token；
     * - 纸色开时 paperSheet 取该档 sheet（非法夹回首张纸），颜色取 paperVariant 的纸与墨。
     */
    function resolveReaderTheme(scheme, groups, hostAppearance) {
      const id = READER_SCHEME_IDS.includes(scheme) ? scheme : 'auto'
      const group = groups != null && typeof groups === 'object' && groups[id] != null && typeof groups[id] === 'object' ? groups[id] : {}
      const paperOn = group.paper === true
      const appearance = id === 'dark' ? 'dark' : id === 'light' ? 'light' : (hostAppearance === 'dark' ? 'dark' : 'light')
      const sheet = paperOn && PAPER_IDS.includes(group.sheet) ? group.sheet : PAPER_IDS[0]
      const variant = paperOn ? paperVariant(sheet, appearance) : null
      return {
        scheme: id,
        appearance,
        paperOn,
        paperSheet: paperOn ? sheet : 'none',
        paperKey: paperOn ? sheet + '-' + appearance : '',
        variant,
        vars: paperOn ? readerPaperVars(sheet, appearance) : (appearance === 'dark' ? READER_DARK_VARS : READER_LIGHT_VARS),
      }
    }

    /** 取已解析主题的 CSS 变量映射（供测试与调用方复用）。 */
    function readerThemeVars(theme) { return theme == null ? READER_LIGHT_VARS : theme.vars }

    /** 纸色查询串：paper 为空返回 ''，否则 '&paper=<sheet>-<appearance>'。 */
    function readerPaperQuery(paper) {
      return paper ? '&paper=' + encodeURIComponent(String(paper)) : ''
    }

    /** RGB → 明暗：照 client.js 既有探测的口径（亮度阈值 140，深 = dark）。 */
    function luminanceAppearance(r, g, b) {
      if (![r, g, b].every(Number.isFinite)) return null
      return 0.2126 * r + 0.7152 * g + 0.0722 * b < 140 ? 'dark' : 'light'
    }

    /** 宿主实际明暗：按 body/documentElement 的背景亮度定一次；探测不到返回 null。 */
    function resolveHostAppearance() {
      if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return null
      const background = node => {
        if (!node) return ''
        try {
          const value = getComputedStyle(node).backgroundColor
          return value === '' || /,\s*0\)$/.test(value) ? '' : value
        } catch { return '' }
      }
      const parts = /rgba?\(([^)]+)\)/.exec(background(document.body) || background(document.documentElement))?.[1]
        ?.split(/[\s,/]+/).map(Number) ?? []
      if (parts.length < 3 || parts.slice(0, 3).some(part => !Number.isFinite(part))) return null
      return luminanceAppearance(parts[0], parts[1], parts[2])
    }

    /** 生成阅读器内的纸色/明暗 CSS 覆盖规则（注入 css 模板）。 */
    function readerSheetCss() {
      const rule = vars => Object.keys(vars).map(key => key + ':' + vars[key]).join(';')
      const lines = [
        '.paper-reader[data-reader-paper="none"][data-reader-appearance="light"]{' + rule(READER_LIGHT_VARS) + '}',
        '.paper-reader[data-reader-paper="none"][data-reader-appearance="dark"]{' + rule(READER_DARK_VARS) + '}',
      ]
      for (const id of PAPER_IDS) {
        for (const appearance of ['light', 'dark']) {
          lines.push('.paper-reader[data-reader-paper="' + id + '"][data-reader-appearance="' + appearance + '"]{' + rule(readerPaperVars(id, appearance)) + '}')
        }
      }
      return lines.join('\n')
    }

    /* ══════════════════════════════════════════════════════════════════════
       纸面渲染（m9）：上游 dsh-nocturne 的两趟管线 —— SURFACE 趟把纸样与法线
       画进 MRT 的两张纹理，LIGHT 趟采样它们合成到画布；画布以
       mix-blend-mode:multiply 盖在 .paper-reader 的纸色底上。
       三段 GLSL（VERTEX / SURFACE / LIGHT）逐字取自上游 src/core/shaders.js：
       数学、常量与 uniform 名都不改，只把「灯」按上游 uLamp=0 的路径钉死。
       上游 dsh-nocturne（MIT，https://github.com/rinDBeans/dsh-nocturne）的这套管线
       又移植自 Typewriter Nocturne（MIT, © Chaosnap）；版权与许可原文见
       THIRD_PARTY_NOTICES.md 的「移植的纸面渲染与纸样」一节。
       ══════════════════════════════════════════════════════════════════════ */

    /** 顶点着色器：上游 VERTEX 逐字。两趟共用同一个全屏三角形。 */
    const PAPER_SURFACE_VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`

    /** 噪点库：上游 NOISE 逐字；SURFACE 趟按上游的 ${NOISE} 内联展开在这里。 */
    const PAPER_NOISE_GLSL = `
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float noise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) { float v = 0.0; float a = 0.5; for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + 17.1; a *= 0.5; } return v; }
`

    /** SURFACE 趟：上游 SURFACE 逐字。双 MRT 输出 —— 纸样 → location 0，法线 → location 1。 */
    const PAPER_SURFACE_FRAG = `#version 300 es
precision highp float;
uniform vec2 uSize; uniform float uScale; uniform float uSeed; uniform float uFold; uniform float uFelt;
uniform float uAge; uniform float uMottle; uniform float uCrinkle; uniform float uLaid; uniform float uLinen;
uniform float uPaper; uniform float uTexture;
layout(location = 0) out vec4 outAlbedo;
layout(location = 1) out vec4 outNormal;
${PAPER_NOISE_GLSL}
const mat2 TURN = mat2(0.8, -0.6, 0.6, 0.8);
float relief(vec2 p) {
  vec2 q = p / uPaper;
  vec2 w = vec2(fbm(q * 0.012 + uSeed), fbm(q * 0.012 + uSeed + 9.2));
  float veins = 1.0 - abs(fbm(q * 0.02 + w * 3.0) * 2.0 - 1.0);
  float r = 0.35 * pow(veins, 6.0) + 0.35 * noise(q * vec2(0.6, 0.18)) + 0.3 * noise(p * 1.9);
  if (uFelt > 0.0) {
    vec2 q = TURN * p;
    float tooth = 0.62 * noise(q * 0.45) + 0.38 * noise(TURN * q * 0.95 + 5.3);
    float felt = 0.7 * tooth + 0.2 * noise(q * 0.11 + 2.1) + 0.1 * noise(q * vec2(0.5, 0.12));
    r = mix(r, felt, uFelt);
  }
  float laidLines = 0.5 + 0.5 * sin(p.y * 6.2831 / 4.2);
  float chain = exp(-pow((mod(p.x, 96.0) - 48.0) / 3.2, 2.0));
  r = mix(r, r * 0.6 + laidLines * 0.18 + chain * 0.35, uLaid);
  float weave = 0.5 + 0.5 * sin(p.x * 6.2831 / 3.4) * sin(p.y * 6.2831 / 3.4);
  float slub = noise(p * vec2(0.07, 1.3));
  return mix(r, r * 0.3 + weave * 0.5 + slub * 0.35, uLinen);
}
vec3 albedo(vec2 p) {
  vec2 uv = p / uSize;
  vec2 q = p / uPaper;
  float mottle = fbm(q * 0.006 + uSeed) * 0.65 + fbm(q * 0.022 + uSeed * 2.0) * 0.35;
  vec3 tint = mix(vec3(1.0, 0.985, 0.95), vec3(0.86, 0.74, 0.55), smoothstep(0.35, 0.8, mottle) * 0.85);
  vec3 base = mix(vec3(1.0), tint, uMottle);
  vec3 tone = vec3(1.0);
  float edge = min(min(uv.x, 1.0 - uv.x) * uSize.x, uv.y * uSize.y);
  float ragged = edge + (fbm(q * 0.05 + 3.0) - 0.5) * 26.0;
  tone *= mix(vec3(1.0), vec3(0.62, 0.45, 0.28), (1.0 - smoothstep(0.0, 46.0, ragged)) * 0.85);
  vec2 cell = floor(p / 70.0);
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      vec2 c = cell + vec2(float(i), float(j));
      if (hash12(c + uSeed) > 0.16) continue;
      vec2 centre = (c + vec2(hash12(c + 1.7), hash12(c + 4.1))) * 70.0;
      float radius = mix(1.5, 6.5, hash12(c + 8.3));
      float spot = 1.0 - smoothstep(radius * 0.4, radius * 2.4, length(p - centre));
      tone *= mix(vec3(1.0), vec3(0.8, 0.62, 0.45), spot * 0.7);
    }
  }
  float tide = smoothstep(0.015, 0.0, abs(fbm(q * 0.004 + uSeed + 31.0) - 0.58));
  tone *= mix(vec3(1.0), vec3(0.82, 0.7, 0.52), tide * 0.35);
  float fold = (p.y - uFold) / 2.5;
  tone *= 1.0 - 0.08 * exp(-fold * fold) + 0.03 * exp(-(fold - 2.2) * (fold - 2.2));
  float chainTone = exp(-pow((mod(p.x, 96.0) - 48.0) / 3.2, 2.0));
  base *= 1.0 - uLaid * uTexture * (0.03 * chainTone + 0.005 * (0.5 + 0.5 * sin(p.y * 6.2831 / 4.2)));
  base *= 1.0 - uLinen * uTexture * 0.02 * (0.5 + 0.5 * sin(p.x * 6.2831 / 3.4) * sin(p.y * 6.2831 / 3.4));
  if (uFelt > 0.0) {
    vec2 q = TURN * p;
    float threads = smoothstep(0.86, 0.97, noise(q * vec2(0.06, 1.1) + uSeed));
    threads += smoothstep(0.86, 0.97, noise(TURN * q * vec2(1.1, 0.06) + 3.0));
    base *= 1.0 - uFelt * uTexture * 0.035 * min(1.0, threads);
  }
  return base * mix(vec3(1.0), tone, uAge);
}
void main() {
  vec2 p = vec2(gl_FragCoord.x, uSize.y * uScale - gl_FragCoord.y) / uScale;
  float e = 0.9;
  float h0 = relief(p);
  float slope = 1.2 + 3.0 * uCrinkle;
  // 纸纹深度只做一件事：整体缩放起伏的振幅。
  // 早先它只乘在 laid/linen/crinkle 上，共用的基础噪声不乘——于是调低之后，
  // 每张纸自己的帘线、布纹先被抹掉，剩下的都是同一层噪声，六张纸看起来全成了葱皮纸。
  float amp = uTexture;
  vec3 n = normalize(vec3(-(relief(p + vec2(e, 0.0)) - h0) * slope * amp, -(relief(p + vec2(0.0, e)) - h0) * slope * amp, 1.0));
  outAlbedo = vec4(albedo(p), 1.0);
  outNormal = vec4(n.xy * 0.5 + 0.5, 0.0, 1.0);
}`

    /** LIGHT 趟：上游 LIGHT 逐字。采样两张 MRT 纹理，合成到默认帧缓冲。 */
    const PAPER_LIGHT_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uAlbedo; uniform sampler2D uNormal;
uniform vec2 uSize; uniform float uScale; uniform int uSource;
uniform vec3 uLightPos; uniform vec3 uLightDir; uniform vec2 uCone; uniform float uExposure;
uniform vec4 uWindow; uniform vec4 uPanes; uniform vec3 uTint; uniform float uLamp;
uniform float uAmbient; uniform vec3 uAmbientTint; uniform float uRelief; uniform float uCrinkle;
uniform float uGrain; uniform float uTime; uniform float uSoft;
out vec4 outColor;
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float between(float offset, float cell, float bar, float soft) {
  float t = offset / cell;
  return smoothstep(bar - soft, bar + soft, abs(t - round(t)) * cell);
}
float gobo(vec2 p) {
  float soft = max(0.5, uPanes.z);
  p.x -= (p.y - uWindow.y) * uPanes.w;
  vec2 d = p - uWindow.xy;
  vec2 inside = smoothstep(-soft, soft, uWindow.zw * 0.5 - abs(d));
  vec2 pane = uWindow.zw / uPanes.xy;
  float bar = clamp(0.04 * min(pane.x, pane.y), 4.0, 16.0);
  float open = between(d.x + uWindow.z * 0.5, pane.x, bar, soft) * between(d.y + uWindow.w * 0.5, pane.y, bar, soft);
  return inside.x * inside.y * (0.3 + 0.7 * open);
}
const float BULB = 30.0;
float irradiance(vec3 P, vec3 n) {
  if (uSource == 2) return max(0.0, dot(n, -uLightDir)) * gobo(P.xy);
  vec3 d = P - uLightPos; float d2 = max(1.0, dot(d, d)); vec3 r = d * inversesqrt(d2);
  float near = uSoft * (1.0 - smoothstep(0.0, 260.0, sqrt(d2)));
  float cone = smoothstep(uCone.x - 0.3 * near, uCone.y, dot(r, uLightDir));
  return cone * max(0.0, -dot(n, r)) / (d2 + uSoft * BULB * BULB);
}
void main() {
  ivec2 texel = ivec2(gl_FragCoord.xy);
  vec3 albedo = texelFetch(uAlbedo, texel, 0).rgb;
  vec2 nxy = texelFetch(uNormal, texel, 0).xy * 2.0 - 1.0;
  vec2 p = vec2(gl_FragCoord.x, uSize.y * uScale - gl_FragCoord.y) / uScale;
  float lit = (1.0 - exp(-irradiance(vec3(p, 0.0), vec3(0.0, 0.0, 1.0)) * uExposure)) * uLamp;
  vec2 uv = p / uSize;
  float vignette = smoothstep(0.15, 1.1, length((uv - vec2(0.5, 0.55)) * vec2(1.0, 1.15)));
  float ambient = mix(1.0, uAmbient * (1.0 - 0.3 * vignette), uLamp);
  vec3 irr = uAmbientTint * ambient + (1.0 - ambient) * lit * uTint;
  float relief = uRelief * (1.0 - 0.4 * lit);
  float bound = (0.16 * uCrinkle + 0.04) * relief;
  irr *= clamp(1.0 + (-nxy.x * 0.35 - nxy.y * 0.55) * (0.6 + 2.2 * uCrinkle) * relief, 1.0 - bound, 1.0 + bound);
  irr *= mix(0.9, 1.0, smoothstep(0.0, 28.0, min(uv.x, 1.0 - uv.x) * uSize.x));
  float g = hash12(gl_FragCoord.xy + fract(uTime * 7.31) * 113.0) - 0.5;
  outColor = vec4(clamp(albedo * irr + g * (uGrain * 0.045 + 1.5 / 255.0), 0.0, 1.0), 1.0);
}`

    /** '#rrggbb' → [r,g,b]（0..1）；认不出来返回 null。 */
    function paperHexRgb(hex) {
      if (typeof hex !== 'string') return null
      const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
      if (!match) return null
      const value = parseInt(match[1], 16)
      return [(value >> 16 & 255) / 255, (value >> 8 & 255) / 255, (value & 255) / 255]
    }

    /** 编译顶点 + 片段着色器并链接成 program；失败抛错（调用方负责退回）。 */
    function paperSurfaceProgram(gl, vertex, fragment) {
      const program = gl.createProgram()
      const shader = (type, source) => {
        const sh = gl.createShader(type)
        gl.shaderSource(sh, source)
        gl.compileShader(sh)
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'shader compile failed')
        return sh
      }
      const vs = shader(gl.VERTEX_SHADER, vertex)
      const fs = shader(gl.FRAGMENT_SHADER, fragment)
      gl.attachShader(program, vs)
      gl.attachShader(program, fs)
      gl.bindAttribLocation(program, 0, 'aPos')
      gl.linkProgram(program)
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'program link failed')
      return program
    }

    const PAPER_SURFACE_UNIFORMS = ['uSize', 'uScale', 'uSeed', 'uFold', 'uFelt', 'uAge', 'uMottle', 'uCrinkle', 'uLaid', 'uLinen', 'uPaper', 'uTexture']
    const PAPER_LIGHT_UNIFORMS = ['uAlbedo', 'uNormal', 'uSize', 'uScale', 'uSource', 'uLightPos', 'uLightDir', 'uCone', 'uExposure', 'uWindow', 'uPanes', 'uTint', 'uLamp', 'uAmbient', 'uAmbientTint', 'uRelief', 'uCrinkle', 'uGrain', 'uTime', 'uSoft']

    /** 上游 THEMES['paper-and-ink'].palette.room：环境光乘子折的就是这间房间的色。 */
    const PAPER_AMBIENT_ROOM = '#241a14'
    /** 上游 paper-light.js 的强度档：窗光是 .75，其余一律 .4。 */
    const PAPER_AMBIENT_STRENGTH = 0.4

    /** 上游 tintChannel 的同一式子：1 + ((.6 + c * 1.5) - 1) * strength —— 展开即 .84 + .6c。 */
    function paperTintChannel(channel, strength) {
      return 1 + ((0.6 + channel * 1.5) - 1) * strength
    }

    /** 环境光乘子 uAmbientTint：房间色三分量各折一次；取不到颜色时退回全 1（纯白环境光）。 */
    function paperAmbientTint(room = PAPER_AMBIENT_ROOM, strength = PAPER_AMBIENT_STRENGTH) {
      const rgb = paperHexRgb(room) ?? [1, 1, 1]
      const scale = Number.isFinite(strength) ? strength : PAPER_AMBIENT_STRENGTH
      return rgb.map(channel => paperTintChannel(channel, scale))
    }

    /** 纸纹低频结构的物理尺寸缩放：上游 clamp(sqrt(w * h) / 700, 0.9, 1.9)。 */
    function paperSizeScale(width, height) {
      const scale = Math.sqrt(Math.max(0, width) * Math.max(0, height)) / 700
      return Math.max(0.9, Math.min(1.9, scale))
    }

    /**
     * LIGHT 趟的固定 uniform：**灯固定关闭**。
     *
     * 上游把灯关掉时 uLamp=0，LIGHT 里 lit 恒为 0、ambient 恒为 1，于是
     * `irr = uAmbientTint * ambient + (1 - ambient) * lit * uTint` 只剩 uAmbientTint ——
     * 这正是要的「没有灯位、没有指针光、没有三档光源」的纸面。其余几项是同一个式子里
     * 仍会被读到的位（uSoft / uCone 进 irradiance，uExposure 进 lit 的指数），
     * 给安全有限值防 NaN。uTime 由 render 现取秒数；uGrain 在 prefers-reduced-motion 下换成 0。
     */
    const PAPER_LIGHT_FIXED = {
      uSource: 0, uLamp: 0, uAmbient: 1, uSoft: 0, uExposure: 1,
      // 2 * SETTINGS.paperIllumination(.72)：纸纹起伏的强度。
      uRelief: 1.44,
      // SETTINGS.grain：只乘在颗粒那 1/255 上。
      uGrain: 0.1,
      uTint: [1, 1, 1],
      // 灯关着，这四个仍会被 GLSL 读到，一律钉成恒等值。
      uLightPos: [0, 0, 1], uLightDir: [0, 0, -1], uCone: [0, 1],
      uWindow: [0, 0, 0, 0], uPanes: [1, 1, 0, 0],
    }

    /**
     * 建一个 WebGL2 纸面渲染器（上游 PaperLight 的两趟管线 + MRT）。
     *
     * **四条回退路径，任何一条都返回 null、不挂画布、不抛错**，调用方退回 CSS 平色纸底
     * （.paper-reader 的 background:var(--paper-bg)）：
     * 1. 没有 document / 建不出 canvas / canvas 没有 getContext；
     * 2. 拿不到 WebGL2 —— MRT 的 drawBuffers 只有 WebGL2 有，不给 WebGL1 写第二套着色器；
     * 3. 着色器编译或链接失败；
     * 4. 上下文在创建时就已丢失。
     * 运行期丢失时 render() 直接早退，画面停在最后一帧、界面不崩。
     */
    function createPaperSurface(options = {}) {
      if (typeof document === 'undefined') return null
      let canvas = options.canvas ?? null
      if (canvas == null) { try { canvas = document.createElement('canvas') } catch { canvas = null } }
      if (canvas == null || typeof canvas.getContext !== 'function') return null
      let gl = null
      try { gl = canvas.getContext('webgl2', { premultipliedAlpha: false, antialias: false }) } catch { gl = null }
      if (gl == null) return null
      if (typeof gl.isContextLost === 'function' && gl.isContextLost()) return null
      const variant = options.variant != null && typeof options.variant === 'object' ? options.variant : {}
      let surface = variant.surface != null && typeof variant.surface === 'object' ? variant.surface : {}
      const ambientTint = paperAmbientTint(PAPER_AMBIENT_ROOM, PAPER_AMBIENT_STRENGTH)
      const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)').matches === true : true
      const pixelRatio = (typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number' && window.devicePixelRatio > 0) ? window.devicePixelRatio : 1
      let surfaceProgram = null
      let lightProgram = null
      let buffer = null
      let su = null
      let lu = null
      let framebuffer = null
      let textures = []
      try {
        surfaceProgram = paperSurfaceProgram(gl, PAPER_SURFACE_VERT, PAPER_SURFACE_FRAG)
        lightProgram = paperSurfaceProgram(gl, PAPER_SURFACE_VERT, PAPER_LIGHT_FRAG)
        buffer = gl.createBuffer()
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
        su = {}
        for (const name of PAPER_SURFACE_UNIFORMS) su[name] = gl.getUniformLocation(surfaceProgram, name)
        lu = {}
        for (const name of PAPER_LIGHT_UNIFORMS) lu[name] = gl.getUniformLocation(lightProgram, name)
      } catch {
        try { if (buffer != null) gl.deleteBuffer(buffer) } catch {}
        try { if (surfaceProgram != null) gl.deleteProgram(surfaceProgram) } catch {}
        try { if (lightProgram != null) gl.deleteProgram(lightProgram) } catch {}
        if (typeof canvas.remove === 'function') { try { canvas.remove() } catch {} }
        return null
      }
      if (options.host != null && typeof options.host.appendChild === 'function') {
        canvas.className = 'paper-surface'
        if (typeof canvas.setAttribute === 'function') canvas.setAttribute('aria-hidden', 'true')
        try { options.host.appendChild(canvas) } catch {}
      }
      let width = 0
      let height = 0
      let surfaceDirty = true
      let disposed = false

      /** 丢掉 MRT 的两张纹理与帧缓冲。尺寸变了必须整组重建：texStorage2D 是不可变存储。 */
      function releaseTargets() {
        for (const texture of textures) { try { gl.deleteTexture(texture) } catch {} }
        textures = []
        if (framebuffer != null) { try { gl.deleteFramebuffer(framebuffer) } catch {} }
        framebuffer = null
      }

      /** 两张 RGBA8 附着 + drawBuffers 的 MRT 帧缓冲（上游 PaperLight.build 的同一套）。 */
      function buildTargets() {
        releaseTargets()
        const target = gl.createFramebuffer()
        gl.bindFramebuffer(gl.FRAMEBUFFER, target)
        for (let index = 0; index < 2; index++) {
          const texture = gl.createTexture()
          gl.bindTexture(gl.TEXTURE_2D, texture)
          gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, canvas.width, canvas.height)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, texture, 0)
          textures.push(texture)
        }
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
        framebuffer = target
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      }

      /** 尺寸变了才重建画布与 MRT。 */
      function resize() {
        const host = options.host
        const rect = host != null && typeof host.getBoundingClientRect === 'function' ? host.getBoundingClientRect() : null
        const w = Math.max(1, Math.round(rect ? rect.width : 0))
        const h = Math.max(1, Math.round(rect ? rect.height : 0))
        if (w === width && h === height) return
        width = w
        height = h
        canvas.width = Math.max(1, Math.round(w * pixelRatio))
        canvas.height = Math.max(1, Math.round(h * pixelRatio))
        if (typeof canvas.style === 'object' && canvas.style != null) {
          canvas.style.width = w + 'px'
          canvas.style.height = h + 'px'
        }
        buildTargets()
        surfaceDirty = true
      }

      /** SURFACE 趟：纸样 → location 0、法线 → location 1，全画进 MRT 纹理。 */
      function drawSurface() {
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
        gl.useProgram(surfaceProgram)
        gl.viewport(0, 0, canvas.width, canvas.height)
        gl.uniform2f(su.uSize, width, height)
        gl.uniform1f(su.uScale, pixelRatio)
        gl.uniform1f(su.uSeed, 3.7)
        gl.uniform1f(su.uFold, height * 0.38)
        gl.uniform1f(su.uPaper, paperSizeScale(width, height))
        gl.uniform1f(su.uTexture, 1)
        gl.uniform1f(su.uFelt, surface.felt ?? 0)
        gl.uniform1f(su.uAge, surface.age ?? 0)
        gl.uniform1f(su.uMottle, surface.mottle ?? 0)
        gl.uniform1f(su.uCrinkle, surface.crinkle ?? 0)
        gl.uniform1f(su.uLaid, surface.laid ?? 0)
        gl.uniform1f(su.uLinen, surface.linen ?? 0)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      }

      /** LIGHT 趟：采样两张 MRT 纹理，灯关闭后的路径 = 环境光 × 纸纹起伏 + 颗粒。 */
      function drawLight() {
        const crinkle = Number.isFinite(surface.crinkle) ? surface.crinkle : 0
        gl.useProgram(lightProgram)
        gl.viewport(0, 0, canvas.width, canvas.height)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, textures[0])
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, textures[1])
        gl.uniform1i(lu.uAlbedo, 0)
        gl.uniform1i(lu.uNormal, 1)
        gl.uniform2f(lu.uSize, width, height)
        gl.uniform1f(lu.uScale, pixelRatio)
        gl.uniform1i(lu.uSource, PAPER_LIGHT_FIXED.uSource)
        gl.uniform3fv(lu.uLightPos, PAPER_LIGHT_FIXED.uLightPos)
        gl.uniform3fv(lu.uLightDir, PAPER_LIGHT_FIXED.uLightDir)
        gl.uniform2fv(lu.uCone, PAPER_LIGHT_FIXED.uCone)
        gl.uniform1f(lu.uExposure, PAPER_LIGHT_FIXED.uExposure)
        gl.uniform4fv(lu.uWindow, PAPER_LIGHT_FIXED.uWindow)
        gl.uniform4fv(lu.uPanes, PAPER_LIGHT_FIXED.uPanes)
        gl.uniform3fv(lu.uTint, PAPER_LIGHT_FIXED.uTint)
        gl.uniform1f(lu.uLamp, PAPER_LIGHT_FIXED.uLamp)
        gl.uniform1f(lu.uAmbient, PAPER_LIGHT_FIXED.uAmbient)
        gl.uniform3f(lu.uAmbientTint, ambientTint[0], ambientTint[1], ambientTint[2])
        gl.uniform1f(lu.uRelief, PAPER_LIGHT_FIXED.uRelief)
        gl.uniform1f(lu.uCrinkle, crinkle)
        // 颗粒只随 uTime 抖：reduced-motion 时两个一起钉住，画面完全静态。
        gl.uniform1f(lu.uGrain, reduced ? 0 : PAPER_LIGHT_FIXED.uGrain)
        gl.uniform1f(lu.uTime, reduced ? 0 : (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()) / 1000)
        gl.uniform1f(lu.uSoft, PAPER_LIGHT_FIXED.uSoft)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
      }

      /** 一次重绘：SURFACE 趟只在尺寸/纸样变了之后重建，LIGHT 趟每次都重画。 */
      function render() {
        if (disposed) return
        if (typeof gl.isContextLost === 'function' && gl.isContextLost()) return
        resize()
        if (framebuffer == null || textures.length < 2) return
        if (surfaceDirty) { drawSurface(); surfaceDirty = false }
        drawLight()
      }

      function dispose() {
        if (disposed) return
        disposed = true
        releaseTargets()
        try { if (buffer != null) gl.deleteBuffer(buffer) } catch {}
        try { if (surfaceProgram != null) gl.deleteProgram(surfaceProgram) } catch {}
        try { if (lightProgram != null) gl.deleteProgram(lightProgram) } catch {}
        if (typeof canvas.remove === 'function') { try { canvas.remove() } catch {} }
      }

      /** 换一张纸样重画同一块画布（纸色卡小样共用一份 WebGL2 context，不复制着色器）。 */
      function setVariant(next) {
        if (disposed) return
        const nextVariant = next != null && typeof next === 'object' ? next : {}
        surface = nextVariant.surface != null && typeof nextVariant.surface === 'object' ? nextVariant.surface : {}
        surfaceDirty = true
      }
      return { render, resize, dispose, setVariant }
    }

    /**
     * 六张纸色卡的小样：共用一张离屏 WebGL2 画布，按每张纸的原生外观依次出图，
     * 再把像素拷到每张卡自己的 2D 画布。卡片底色仍是纸色，2D 画布只带纸纹与颗粒，
     * 用 multiply 叠在底色上 —— 和阅读区 `.paper-surface` 同一套合成。
     *
     * 只建一个 WebGL2 context：六张卡各建一个会在反复进出设置页时耗掉浏览器配额。
     * 没有 WebGL2 时 createPaperSurface 返回 null，调用方保留原来的平色色块。
     */
    function mountPaperSwatches(hosts, doc = typeof document !== 'undefined' ? document : undefined) {
      if (doc == null || hosts == null || typeof hosts.values !== 'function') return null
      if (typeof doc.createElement !== 'function') return null
      const screens = new Map()
      let shared = null
      let frame = null
      let stopped = false
      let observer = null

      function paint() {
        frame = null
        if (stopped) return
        const entries = Array.from(hosts.entries())
        if (entries.length === 0) return
        const first = entries[0][1]
        if (first == null || typeof first.getBoundingClientRect !== 'function') return
        let rect = null
        try { rect = first.getBoundingClientRect() } catch { return }
        if (rect == null || !(Math.round(rect.width) > 0) || !(Math.round(rect.height) > 0)) return
        if (shared === null) { try { shared = doc.createElement('canvas') } catch { return } }
        const surface = createPaperSurface({ canvas: shared, host: { getBoundingClientRect: () => rect }, variant: paperSwatchVariantOf(entries[0][0]) })
        if (surface === null) return
        try {
          for (const [id, host] of entries) {
            surface.setVariant(paperSwatchVariantOf(id))
            surface.render()
            let screen = screens.get(id)
            if (screen === undefined) {
              screen = doc.createElement('canvas')
              screen.className = 'paper-sheet-swatch-texture'
              if (typeof screen.setAttribute === 'function') screen.setAttribute('aria-hidden', 'true')
              if (typeof host.appendChild === 'function') host.appendChild(screen)
              screens.set(id, screen)
            }
            if (screen.width !== shared.width) screen.width = shared.width
            if (screen.height !== shared.height) screen.height = shared.height
            const context = typeof screen.getContext === 'function' ? screen.getContext('2d') : null
            if (context == null || typeof context.drawImage !== 'function') continue
            context.drawImage(shared, 0, 0)
          }
        } finally {
          surface.dispose()
        }
      }

      const schedule = () => {
        if (stopped) return
        if (typeof requestAnimationFrame !== 'function') { if (frame === null) paint(); return }
        if (frame !== null) return
        frame = requestAnimationFrame(() => { frame = null; paint() })
      }

      if (typeof ResizeObserver === 'function') {
        observer = new ResizeObserver(schedule)
        for (const host of hosts.values()) observer.observe(host)
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('resize', schedule)
      // 挂载后直接画首帧：后台标签页会暂停 requestAnimationFrame，不能等它才出小样。
      paint()

      return () => {
        stopped = true
        if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        frame = null
        if (observer !== null) observer.disconnect()
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('resize', schedule)
        for (const screen of screens.values()) { try { screen.remove() } catch {} }
        screens.clear()
        if (shared !== null) {
          try {
            const gl = shared.getContext('webgl2')
            const lose = gl != null && typeof gl.getExtension === 'function' ? gl.getExtension('WEBGL_lose_context') : null
            if (lose != null && typeof lose.loseContext === 'function') lose.loseContext()
          } catch {}
        }
        shared = null
      }
    }
