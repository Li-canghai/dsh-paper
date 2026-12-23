// lib/json-store.js —— 「这一次写能不能覆盖目标文件」的唯一判据。
//
// 🔴 读侧与写侧必须是**两套口径**，这是本模块存在的全部理由：
//   - 读侧（各 *Store 的普通 read）：坏 JSON、顶层不是对象、未来版本一律降级 ——
//     一次坏文件不该让整篇内容读不出来；
//   - 写侧：把"读不出来"当成"里面没有内容"，下一次写就是把用户的数据抹掉。
// 于是写侧要三态：不存在（可创建）／读得懂（可替换）／读不懂（拒绝替换并报错）。
//
// 这套判据原本只写在 library.js 里。划线与术语表的写侧当年各自少了这一半，实测能把用户已有的
// 笔记、术语覆盖成只剩刚写进去的那一条。现在它只有一份。

import { readFile } from 'node:fs/promises'

/**
 * 顶层信封判定：非 null、非数组的普通对象。读侧与写侧共用同一份口径。
 *
 * 数组也是对象，但顶层是数组的文件对每一个消费者都无意义 —— 它既不是"空表"，也不该被当成
 * 空表覆盖。
 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 写前检查：这个文件现在能不能被这一次替换。
 *
 * - 不存在 → 放行（第一次创建）；
 * - 空文件 → 放行：读侧把它读成空表，写侧照写不冲突，两边口径一致；
 * - 读得懂 → 交给 `accept` 做各自的形状判定（含"未来版本"这一条，它必须由调用方按自己的
 *   schema 语义判，共用的只有"读不懂就不许覆盖"）；
 * - 读不懂（不是 JSON、顶层不是对象、`accept` 抛错）→ 抛错，**目标文件一个字节都不动**。
 *
 * @param {string} path
 * @param {{label: string, accept: (raw: unknown) => void}} spec
 *   `label` 是给人看的名词（「划线文件」「术语表」），`accept` 在不可接受时抛错
 * @returns {Promise<void>}
 */
export async function assertReplaceableFile(path, spec) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (text.trim() === '') return
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`${spec.label}不是合法 JSON，已停止写入以保留原文件：${path}`, { cause: error })
  }
  spec.accept(raw)
}
