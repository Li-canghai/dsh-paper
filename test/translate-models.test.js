import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { API_BASE, apply } from '../lib/index.js'
import { tempRoot } from './helpers.mjs'

/**
 * 模型目录与模型路由的宿主半边（D216）。
 *
 * 这一层的产物直接喂给宿主的模型选择器（provider 分组 / 模型 / 推理档位），形状错一个字段
 * 界面上就是「下拉里少几家 provider」或「推理强度那一格不见了」，而两边都跑得通、都不报错。
 */

const harness = t => {
  const routes = new Map()
  const root = tempRoot(t, 'dsh-paper-models-')
  const llm = {
    listProviders: () => [{ id: 'ali-cloud', name: 'Ali Cloud' }, { id: 'broken', name: 'Broken' }],
    async listModels(id) {
      if (id === 'broken') throw new Error('目录读取失败')
      return [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
        { id: 'local-mt', name: 'Hy MT3 7B' },
        // 同一家 provider 里的重复条目：去重后只留一条，否则选择器里会出现两个一模一样的行。
        { id: 'local-mt', name: 'Hy MT3 7B' },
      ]
    },
    async resolveModelInfo(_provider, model) {
      // 只有本地 MT 声明了档位；通用模型没有 —— 选择器因此不该给它画「推理强度」那一格。
      return model === 'local-mt'
        ? { reasoning: { efforts: [{ id: 'off', name: '关闭' }, { id: 'high', name: '高' }], defaultEffort: 'off' } }
        : {}
    },
  }
  const ctx = {
    logger: { warn() {}, error() {}, info() {} },
    get(name) { return name === 'llm' ? llm : undefined },
    on() { return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }
  apply(ctx, { runtimeDir: join(root, 'runtime'), pick: async () => [] })
  const call = (path, init = {}) => routes.get(API_BASE + path).fetch(new Request('http://dsh.internal' + API_BASE + path, {
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' },
    ...init,
  }))
  return {
    call,
    get: async path => (await call(path)).json(),
    post: async (path, body) => call(path, { method: 'POST', body: JSON.stringify(body) }),
  }
}

test('模型目录按 provider 分组下发，档位只挂在真的声明了档位的模型上', async t => {
  const host = harness(t)
  const view = await host.get('/translate-models')

  // 形状是宿主选择器的契约：providers[{ id, name, models[{ id, name, reasoning? }] }]。
  assert.equal(Array.isArray(view.providers), true, 'providers 必须是数组：' + JSON.stringify(view).slice(0, 200))
  assert.deepEqual(view.providers.map(provider => provider.id), ['ali-cloud'], '列不出来的一家进 failures，不进 providers')
  assert.equal(view.providers[0].name, 'Ali Cloud', 'provider 的显示名要带出来，选择器的分组标题用它')
  assert.deepEqual(view.providers[0].models.map(model => model.id), ['deepseek-v4.1-flash', 'local-mt'], '同 provider 内去重')
  assert.deepEqual(view.providers[0].models.map(model => model.name), ['DeepSeek-V4.1-Flash', 'Hy MT3 7B'])

  const [generic, local] = view.providers[0].models
  assert.equal('reasoning' in generic, false, '没声明档位的模型不能带一个空 reasoning —— 选择器会据此画一格子虚乌有的力度')
  assert.deepEqual(local.reasoning.efforts.map(level => level.id), ['off', 'high'])
  assert.equal(local.reasoning.defaultEffort, 'off')

  assert.deepEqual(view.failures, [{ id: 'broken', name: 'Broken', message: '目录读取失败' }], '失败的那家要如实带出来（选择器给重试行）')
  assert.equal(view.default, null, '这个 harness 没有默认模型服务')
  assert.equal(Array.isArray(view.languages), true, '目标语言选项仍在这条路由下发')
})

test('设置里的模型可以带一档推理强度，形状之外的键一律拒', async t => {
  const host = harness(t)
  assert.equal((await host.post('/settings', { translationModel: { provider: 'p', model: 'm' } })).status, 200)
  assert.equal((await (await host.post('/settings', {})).json()).settings.translationModel.model, 'm')

  // D216：宿主的选择器把 provider / 模型 / 档位一起交出来，所以这一格现在能存档位。
  assert.equal((await host.post('/settings', { translationModel: { provider: 'p', model: 'm', reasoningEffort: 'high' } })).status, 200)
  const stored = (await (await host.post('/settings', {})).json()).settings.translationModel
  assert.deepEqual(stored, { provider: 'p', model: 'm', reasoningEffort: 'high' })

  // 空档位、非字符串档位、多出来的键都不收：拼错的键会让用户以为生效了。
  assert.equal((await host.post('/settings', { translationModel: { provider: 'p', model: 'm', reasoningEffort: '' } })).status, 400)
  assert.equal((await host.post('/settings', { translationModel: { provider: 'p', model: 'm', reasoningEffort: 3 } })).status, 400)
  assert.equal((await host.post('/settings', { translationModel: { provider: 'p', model: 'm', effort: 'high' } })).status, 400)
  assert.equal((await host.post('/settings', { translationModel: { provider: '', model: 'm' } })).status, 400)
  // null 仍然受理：老安装与「清回跟随默认」都是它，只是界面不再产出这个值。
  assert.equal((await host.post('/settings', { translationModel: null })).status, 200)
})
