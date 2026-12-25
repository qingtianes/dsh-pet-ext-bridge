/**
 * T3 动态虚拟桌面尺寸与跨平台默认值自检：node test/tools-geometry.test.mjs
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { DEFAULT_PROJCACHE_PATH, DEFAULT_SESSIONS_ROOT } from '../lib/sessions.js'
import { registerPetTools } from '../lib/tools.js'

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`  PASS  ${name}`)
    passed++
  } catch (e) {
    console.error(`  FAIL  ${name}\n        ${e && e.stack ? e.stack : e}`)
    failed++
  }
}

function startMockPet(state) {
  const calls = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = null
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
      } catch {
        body = null
      }
      calls.push({ method: req.method, pathname: url.pathname, body })
      res.setHeader('content-type', 'application/json')
      if (url.pathname === '/dsh-pet-7340/cursor') {
        res.end(JSON.stringify({ ok: true, x: state.cursorX ?? 400, y: state.cursorY ?? 300, virtual: state.virtual }))
        return
      }
      if (url.pathname === '/dsh-pet-7340/pose') {
        res.end(JSON.stringify({ ok: true, x: state.pose.x, y: state.pose.y, facing: 'right' }))
        return
      }
      if (url.pathname === '/dsh-pet-7340/position') {
        if (typeof body?.x === 'number' && typeof body?.y === 'number') {
          state.pose.x = body.x
          state.pose.y = body.y
        }
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (url.pathname === '/dsh-pet-7340/screenshot') {
        // 1x1 tiny valid base64 placeholder
        const b64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')
        res.end(JSON.stringify({ ok: true, base64: b64, width: state.shotWidth ?? state.virtual.width, height: state.shotHeight ?? state.virtual.height }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ ok: false }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        base: `http://127.0.0.1:${port}/dsh-pet-7340`,
        calls,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

function mountTools(petUrl) {
  const map = new Map()
  const fakeCtx = {
    get(name) {
      if (name === 'tools') return { register(def) { map.set(def.name, def) } }
      return null
    },
  }
  const ok = registerPetTools(fakeCtx, {
    getConfig: () => ({ petUrl }),
    isBoundAgent: () => true,
    log: () => {},
  })
  assert.equal(ok, true)
  return map
}

console.log('=== tools-geometry.test.mjs ===')

await test('默认值：petUrl 默认 18755；sessions/projcache 走 homedir/.dsh', async () => {
  const cfg = Config({})
  assert.equal(cfg.petUrl, 'http://127.0.0.1:18755/dsh-pet-7340')
  assert.equal(DEFAULT_SESSIONS_ROOT, join(homedir(), '.dsh', 'sessions'))
  assert.equal(DEFAULT_PROJCACHE_PATH, join(homedir(), '.dsh', 'storages', 'session_projcache.json'))
  const src = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8')
  assert.equal(src.includes('spawnSync'), false, 'lib/tools.js 不应再包含同步阻塞的 spawnSync')
  assert.equal(src.includes('6840'), false, 'lib/tools.js 不应硬编码 6840')
})

await test('单屏 1920×1080：pet_where / pet_go / pet_screenshot / pet_move 按真实外接矩形换算', async () => {
  const state = {
    virtual: { x: 0, y: 0, width: 1920, height: 1080 },
    pose: { x: 0.5, y: 0.5 },
    shotWidth: 1920,
    shotHeight: 1080,
  }
  const pet = await startMockPet(state)
  try {
    const tools = mountTools(pet.base)
    const ctx = { agent: { sessionId: 'bound' } }

    const w = await tools.get('pet_where').execute({}, ctx)
    assert.equal(w.ok, true)
    assert.equal(w.hullW, 1920)
    assert.equal(w.hullH, 1080)
    assert.equal(w.xPx, 960)
    assert.equal(w.yPx, 540)
    assert.equal(w.stepWalkPx, Math.round(0.03 * 1920))
    assert.equal(w.stepRunPx, Math.round(0.08 * 1920))

    const s = await tools.get('pet_screenshot').execute({}, ctx)
    assert.equal(s.ok, true)
    assert.equal(s.hullW, 1920)
    assert.equal(s.hullH, 1080)
    assert.equal(s.width, 1920)
    assert.equal(s.height, 1080)
    if (s.path) rmSync(s.path, { force: true })

    const g = await tools.get('pet_go').execute({ x: 0.75, y: 0.25 }, ctx)
    assert.equal(g.ok, true)
    assert.equal(g.xPx, 1440)
    assert.equal(g.yPx, 270)
    assert.equal(g.dxPx, 480)
    assert.equal(g.dyPx, -270)

    // pet_move 向下走一步：竖向位移像素应与横向 0.03*1920=57.6px 等比例（dy = 57.6/1080 = 0.05333...）
    const m = await tools.get('pet_move').execute({ direction: 'down', gait: 'walk' }, ctx)
    assert.equal(m.ok, true)
    const moveCall = pet.calls.filter((c) => c.pathname === '/dsh-pet-7340/position').at(-1)
    assert.ok(moveCall && moveCall.body, 'should POST /position')
    assert.equal(moveCall.body.dx, 0)
    assert.ok(Math.abs(moveCall.body.dy - (0.03 * 1920) / 1080) < 1e-6, `unexpected dy=${moveCall.body.dy}`)
  } finally {
    await pet.close()
  }
})

await test('多屏 6840×1929 (0, -489)：保持四屏用户实测坐标与步长口径一致', async () => {
  const state = {
    virtual: { x: 0, y: -489, width: 6840, height: 1929 },
    pose: { x: 0.2447, y: 0.5 },
  }
  const pet = await startMockPet(state)
  try {
    const tools = mountTools(pet.base)
    const ctx = { agent: { sessionId: 'bound' } }

    const w = await tools.get('pet_where').execute({}, ctx)
    assert.equal(w.ok, true)
    assert.equal(w.hullW, 6840)
    assert.equal(w.hullH, 1929)
    assert.equal(w.xPx, Math.round(0.2447 * 6840))
    assert.equal(w.yPx, Math.round(0.5 * 1929 - 489))
    assert.equal(w.stepWalkPx, 205)
    assert.equal(w.stepRunPx, 547)

    const g = await tools.get('pet_go').execute({ x: 0.3447, y: 0.5 }, ctx)
    assert.equal(g.ok, true)
    assert.equal(g.dxPx, 684)
    assert.equal(g.dyPx, 0)
    assert.equal(g.yPx, Math.round(0.5 * 1929 - 489))
  } finally {
    await pet.close()
  }
})

console.log(`\n结果：${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
