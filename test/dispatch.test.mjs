/**
 * dispatch 回合聚合自测（T2 回归）：
 *   1. 单步纯文本 /chat 回合：assistant/message 不提前结清，turn/end 交付且不重复调 /broadcast
 *   2. 两步工具调用 /chat 回合：第 1 步过渡话不提前交付，turn/end 交付最后一步正文且 0 次 /broadcast、触发 1 次暂存动画
 *   3. 纯 pet_say 工具回合（无正文）：turn/end 用暂存文本兜底交付 /chat，不漏回也不重复 /broadcast
 *   4. QQ 发起的多步回合（无人等 /chat）：turn/end 只用最后一步正文调 1 次 /broadcast
 *
 * 跑法：node test/dispatch.test.mjs
 */
import assert from 'node:assert/strict'
import { dispatchToPet, notePetReady, startDispatcher } from '../lib/dispatch.js'
import { expectReply, pendingCount } from '../lib/pending-reply.js'

const origFetch = globalThis.fetch
const calls = []
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(String(init.body)) : null })
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true }),
    json: async () => ({ ok: true, main: { voiceEnabled: false } }),
  }
}

let onEvent = null
const fakeCtx = {
  on(name, fn) {
    if (name === 'session/event') onEvent = fn
    return () => { onEvent = null }
  },
}

const session = { id: 'session-12345678-aaaa-bbbb', header: { cwd: '/dsh-qqbot' } }
const off = startDispatcher(fakeCtx, {
  getConfig: () => ({ dispatch: true, petUrl: 'http://127.0.0.1:18755/dsh-pet-7340', logPath: '' }),
  isBoundSession: () => true,
  isToolsReady: () => true,
})
notePetReady()

const emitMsg = (turn, text) => onEvent(session, {
  type: 'assistant/message',
  data: { turn, message: { content: text ? [{ type: 'text', text }] : [] } },
})
const emitEnd = (turn) => onEvent(session, { type: 'turn/end', data: { turn } })
const flushMicrotasks = () => new Promise((r) => setTimeout(r, 30))

let passed = 0
async function run(name, fn) {
  calls.length = 0
  globalThis.__petBridgeLastSay = null
  await fn()
  passed += 1
  console.log(`  ok  ${name}`)
}

try {
  await run('1. 单步纯文本 /chat 回合：turn/end 才交付且不调 /broadcast', async () => {
    const waiter = expectReply(session.id, 5000)
    emitMsg(1, '你好呀大王')
    assert.equal(pendingCount(), 1, 'assistant/message 不应提前结清 /chat')
    emitEnd(1)
    const reply = await waiter
    await flushMicrotasks()
    assert.equal(reply, '你好呀大王')
    assert.equal(calls.filter((c) => c.url.includes('/broadcast')).length, 0)
  })

  await run('2. 两步工具调用 /chat 回合：交付最后一步正文、0 次 /broadcast、触发 1 次暂存动画', async () => {
    const waiter = expectReply(session.id, 5000)
    emitMsg(2, '先帮你查一下…')
    globalThis.__petBridgeLastSay = { text: '查着呢', anim: '悠闲哼歌', at: Date.now() }
    assert.equal(pendingCount(), 1, '第 1 步过渡话不应提前结清 /chat')
    emitMsg(2, '查好啦，一切正常！')
    assert.equal(pendingCount(), 1, '第 2 步仍等待 turn/end')
    emitEnd(2)
    const reply = await waiter
    await flushMicrotasks()
    assert.equal(reply, '查好啦，一切正常！')
    assert.equal(calls.filter((c) => c.url.includes('/broadcast')).length, 0)
    const animCalls = calls.filter((c) => c.url.includes('/anim'))
    assert.equal(animCalls.length, 1)
    assert.equal(animCalls[0].body.name, '悠闲哼歌')
    assert.equal(globalThis.__petBridgeLastSay, null)
  })

  await run('3. 纯 pet_say 工具回合（无正文）：turn/end 用暂存文本兜底交付 /chat', async () => {
    const waiter = expectReply(session.id, 5000)
    globalThis.__petBridgeLastSay = { text: '偷偷抱一下', anim: '可爱宅舞', at: Date.now() }
    emitMsg(3, '')
    emitEnd(3)
    const reply = await waiter
    await flushMicrotasks()
    assert.equal(reply, '偷偷抱一下')
    assert.equal(calls.filter((c) => c.url.includes('/broadcast')).length, 0)
    assert.equal(calls.filter((c) => c.url.includes('/anim')).length, 1)
  })

  await run('4. QQ 发起的两步回合（无人等 /chat）：turn/end 只用最终正文弹 1 次 /broadcast', async () => {
    emitMsg(4, '过渡一句话')
    emitMsg(4, '最终正式回复')
    emitEnd(4)
    await flushMicrotasks()
    const broadcasts = calls.filter((c) => c.url.includes('/broadcast'))
    assert.equal(broadcasts.length, 1)
    assert.equal(broadcasts[0].body.text, '最终正式回复')
  })

  await run('5. 兜底 move:* 标记支持全画布 [0.02, 0.98] 与多屏纵横比等距换算', async () => {
    const prevFetch = globalThis.fetch
    const posCalls = []
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url)
      if (u.includes('/pose')) {
        return { ok: true, status: 200, json: async () => ({ x: 0.55, y: 0.5 }) }
      }
      if (u.includes('/cursor')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, virtual: { width: 6840, height: 1920 } }) }
      }
      if (u.includes('/position')) {
        posCalls.push(JSON.parse(String(init.body)))
        return { ok: true, status: 200, text: async () => '{"ok":true}' }
      }
      return { ok: true, status: 200, text: async () => '{"ok":true}', json: async () => ({ ok: true }) }
    }
    try {
      const r1 = await dispatchToPet({ petUrl: 'http://127.0.0.1:18755/dsh-pet-7340', name: 'move:right', text: '' })
      assert.equal(r1.ok, true)
      assert.equal(posCalls[0].x, 0.58, '不再被旧上限 0.30 硬夹回左屏')
      const r2 = await dispatchToPet({ petUrl: 'http://127.0.0.1:18755/dsh-pet-7340', name: 'move:up', text: '' })
      assert.equal(r2.ok, true)
      assert.equal(posCalls[1].y, Number((0.5 - (0.03 * 6840) / 1920).toFixed(4)), '按多屏纵横比换算 dy')
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  console.log(`\ndispatch.test.mjs: ${passed}/${passed} passed`)
} finally {
  off()
  globalThis.fetch = origFetch
  globalThis.__petBridgeLastSay = null
}
