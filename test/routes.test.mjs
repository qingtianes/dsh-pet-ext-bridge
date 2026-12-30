/**
 * 桥的 HTTP 层自测：不起 DSH、不依赖 electron，直接用桩 deps 把 routes 挂到一个临时端口。
 *
 * 覆盖：
 *   1. /pet-bridge/pair 页面能打开、含 6 位配对码与桥地址
 *   2. /pet-bridge/pair?json=1 返回结构化短码数据且刷新后旧码失效
 *   3. POST /pet-bridge/pair 用短码交换长期密钥（一次性，落盘 secret.json）
 *   4. POST /pet-bridge/register 校验长期密钥并写入 pet-token.json
 *   5. 配对开启时，/chat 与 /poke 不带/带错密钥 → 401；带对密钥 → 200
 *   6. /health 不需要密钥
 *   7. pairingRequired=false 时 /chat 不校验
 *
 * 跑法：node test/routes.test.mjs
 */
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bridgeAuthPolicy, isPrivateCaller, registerPetBridgeRoutes, ROUTE_PREFIX } from '../lib/routes.js'
import { deliverReply, expectReply } from '../lib/pending-reply.js'

let pass = 0
let fail = 0
const ok = (cond, label, extra = '') => {
  if (cond) {
    pass += 1
    console.log(`  ✓ ${label}`)
  } else {
    fail += 1
    console.log(`  ✗ ${label} ${extra}`)
  }
}

let registeredSpec = null
/** 起一个只挂桥路由的临时服务（支持 simulatePeer 模拟 DSH 0.3.0+ 宿主鉴权注入） */
async function startBridge(deps, { simulateAuth = false } = {}) {
  const routes = []
  const webServer = {
    register(spec) {
      registeredSpec = spec
      routes.push(spec)
      return () => {}
    },
  }
  registerPetBridgeRoutes(webServer, deps)
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    for (const r of routes) {
      const match = r.kind === 'exact' ? url.pathname === r.path : url.pathname.startsWith(r.path)
      if (match) {
        res.setHeader('access-control-allow-origin', '*')
        if (simulateAuth && typeof r.auth === 'function') {
          const policy = r.auth({ url, method: req.method, headers: req.headers, transport: 'http' })
          if (policy === 'required' && req.headers['x-fake-dsh-auth'] !== 'ok') {
            res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('unauthorized')
            return
          }
          const peer = req.headers['x-fake-dsh-auth'] === 'ok' ? { id: 'peer-1' } : undefined
          return r.handler(req, res, peer)
        }
        return r.handler(req, res)
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, reason: 'not-found' }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { server, port, base: `http://127.0.0.1:${port}${ROUTE_PREFIX}` }
}

const dir = mkdtempSync(join(tmpdir(), 'bridge-test-'))
const bindingPath = join(dir, 'binding.json')
const secretPath = join(dir, 'secret.json')
const petTokenPath = join(dir, 'pet-token.json')
const logs = []

const deps = {
  log: (l) => logs.push(l),
  bindingPath,
  sessionsRoot: join(dir, 'no-such-sessions-dir'),
  injectUserText: async (text) => ({ ok: true, sessionId: 'session-test-0001', text }),
  hear: async () => ({ ok: true, text: '你好世界' }),
  onPetReady: () => 0,
  pairingRequired: true,
  scope: 'workspace',
  workspaceMatch: 'static-qqbot',
  sessionIds: ['static-old-id'],
}

const { server, base } = await startBridge(deps, { simulateAuth: true })
console.log(`\n临时桥地址：${base}\n`)

const get = async (path, headers) => {
  const res = await fetch(base + path, { headers })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* html */
  }
  return { status: res.status, text, json }
}

const post = async (path, body, headers) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(headers || {}) },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* */
  }
  return { status: res.status, text, json }
}

try {
  console.log('=== 1. 配对页 ===')
  const page = await get('/pair')
  ok(page.status === 200, '页面返回 200')
  ok(page.text.includes('配对码'), '页面里有「配对码」')
  ok(page.text.includes(base), '页面里有桥地址')

  console.log('\n=== 2. 6 位短配对码 JSON ===')
  const pj = await get('/pair?json=1')
  ok(pj.status === 200 && pj.json.ok === true, 'JSON 返回 ok')
  const shortCode = pj.json.shortCode
  ok(/^\d{6}$/.test(String(shortCode)), `shortCode 为 6 位数字（实际 ${shortCode}）`)
  ok(pj.json.secretPath === undefined, 'pair?json=1 不再泄露服务器绝对路径 secretPath')
  ok(Number(pj.json.expiresInMs) > 0, `expiresInMs > 0（实际 ${pj.json.expiresInMs}）`)

  console.log('\n=== 3. 未刷新时短码稳定；refresh=1 后换码 ===')
  const same = await get('/pair?json=1')
  ok(same.json.shortCode === shortCode, '两次读取返回同一个短码')
  const refreshed = await get('/pair?json=1&refresh=1')
  const activeCode = refreshed.json.shortCode
  ok(/^\d{6}$/.test(String(activeCode)), `刷新后仍为 6 位数字（实际 ${activeCode}）`)

  console.log('\n=== 4. 短码防爆破熔断与交换长期密钥（一次性） ===')
  for (let i = 1; i <= 4; i += 1) {
    const miss = await post('/pair', { code: '000000' })
    ok(miss.status === 200 && miss.json?.ok === false && miss.json?.reason === 'code-mismatch', `第 ${i} 次错短码 → code-mismatch`)
  }
  const fuse = await post('/pair', { code: '000000' })
  ok(fuse.status === 200 && fuse.json?.ok === false && fuse.json?.reason === 'too-many-attempts', '连续第 5 次错短码触发防爆破熔断 → too-many-attempts')
  const afterFuse = await post('/pair', { code: activeCode })
  ok(afterFuse.status === 200 && afterFuse.json?.ok === false && afterFuse.json?.reason === 'no-code', '熔断后即使填原正确短码也已作废 → no-code')
  const reRefreshed = await get('/pair?json=1&refresh=1')
  const freshCode = reRefreshed.json.shortCode
  const goodEx = await post('/pair', { code: freshCode })
  ok(goodEx.status === 200 && goodEx.json?.ok === true, '刷新新短码后正常换回长期密钥')
  const secret = goodEx.json?.secret
  ok(typeof secret === 'string' && secret.length >= 32, `长期密钥长度 ${secret?.length}`)
  ok(JSON.parse(readFileSync(secretPath, 'utf8')).secret === secret, 'secret.json 落盘一致')
  const reuseEx = await post('/pair', { code: freshCode })
  ok(reuseEx.status === 200 && reuseEx.json?.ok === false && reuseEx.json?.reason === 'no-code', '短码一次性用完即作废')

  console.log('\n=== 5. /register 鉴权与落盘 pet-token.json ===')
  const regNoAuth = await post('/register', { token: 'pet-tok-abc' })
  ok(regNoAuth.status === 401, `不带密钥 → 401（实际 ${regNoAuth.status}）`)
  const regOk = await post('/register', { token: 'pet-tok-abc' }, { authorization: 'Bearer ' + secret })
  ok(regOk.status === 200 && regOk.json?.ok === true, '带对密钥 → 200')
  ok(JSON.parse(readFileSync(petTokenPath, 'utf8')).token === 'pet-tok-abc', 'pet-token.json 落盘一致')

  console.log('\n=== 6. /chat 鉴权 ===')
  const noAuth = await post('/chat', { text: '你好' })
  ok(noAuth.status === 401, `不带密钥 → 401（实际 ${noAuth.status}）`, JSON.stringify(noAuth.json))
  ok(noAuth.json?.reason === 'pairing-required', '原因 pairing-required')
  const badAuth = await post('/chat', { text: '你好' }, { authorization: 'Bearer wrong-code-1234567890' })
  ok(badAuth.status === 401, '错密钥 → 401')
  const goodAuth = await post('/chat', { text: '你好' }, { authorization: 'Bearer ' + secret })
  ok(goodAuth.status === 200 && goodAuth.json?.ok === true, `对密钥 → 200（实际 ${goodAuth.status}）`, JSON.stringify(goodAuth.json))
  const headerAuth = await post('/chat', { text: '再来' }, { 'x-pet-bridge-token': secret })
  ok(headerAuth.status === 200 && headerAuth.json?.ok === true, 'x-pet-bridge-token 头写法也能过')

  console.log('\n=== 7. /poke /hear /ready 鉴权 ===')
  const pokeNoAuth = await post('/poke', { count: 1 })
  ok(pokeNoAuth.status === 401, 'poke 不带密钥 → 401')
  const pokeOk = await post('/poke', { count: 1 }, { authorization: 'Bearer ' + secret })
  ok(pokeOk.status === 200 && pokeOk.json?.ok === true, 'poke 对密钥 → 200')
  const hearNoAuth = await post('/hear', { audio: 'AAAA' })
  ok(hearNoAuth.status === 401, 'hear 不带密钥 → 401')
  const hearOk = await post('/hear', { audio: 'AAAA' }, { authorization: 'Bearer ' + secret })
  ok(hearOk.status === 200 && hearOk.json?.text === '你好世界', 'hear 对密钥 → 200')
  const readyNoAuth = await post('/ready', {})
  ok(readyNoAuth.status === 401, 'ready 不带密钥 → 401')
  const readyOk = await post('/ready', {}, { authorization: 'Bearer ' + secret })
  ok(readyOk.status === 200 && readyOk.json?.ok === true, 'ready 对密钥 → 200')

  console.log('\n=== 8. /health 不需要密钥且不泄露服务器路径 ===')
  const health = await get('/health')
  ok(health.status === 200, `health 200（实际 ${health.status}）`)
  ok(health.json?.name === 'dsh-pet-ext-bridge', 'health name 正确')
  ok(typeof health.json?.version === 'string' && health.json.version.length > 0, `health 返回桥插件版本号（${health.json?.version}）`)
  ok(health.json?.bindingPath === undefined, '/health 不再匿名泄露服务器磁盘路径 bindingPath')

  console.log('\n=== 9. DSH 0.3.0+ auth 策略选择器 ===')
  ok(registeredSpec && registeredSpec.auth === bridgeAuthPolicy, 'webServer.register 已传入 auth: bridgeAuthPolicy')
  for (const p of ['/pet-bridge', '/pet-bridge/health', '/pet-bridge/pair', '/pet-bridge/chat', '/pet-bridge/poke', '/pet-bridge/hear', '/pet-bridge/ready', '/pet-bridge/register']) {
    ok(bridgeAuthPolicy({ url: new URL(`http://x${p}`) }) === 'anonymous', `policy ${p} === anonymous`)
  }
  for (const p of ['/pet-bridge/sessions', '/pet-bridge/config', '/pet-bridge/status', '/pet-bridge/unknown', '/pet-bridge/health/extra']) {
    ok(bridgeAuthPolicy({ url: new URL(`http://x${p}`) }) === 'required', `policy ${p} === required`)
  }
  const cfgNoDshAuth = await get('/config')
  ok(cfgNoDshAuth.status === 401, '模拟 DSH 0.3.0+：/config 未登录 → 401')
  const cfgRemoteAuthed = await get('/config', { 'x-fake-dsh-auth': 'ok', 'x-forwarded-for': '203.0.113.10' })
  ok(cfgRemoteAuthed.status === 200 && cfgRemoteAuthed.json?.ok === true, '模拟 DSH 0.3.0+：已登录远程访问 /config → 200')
  const pairRemoteAuthed = await get('/pair?json=1', { 'x-fake-dsh-auth': 'ok', 'x-forwarded-for': '203.0.113.10' })
  ok(pairRemoteAuthed.status === 403, '/pair GET 仍限本机或内网（公网即便带登录态也 403）')
  const emptySessions = await get('/sessions', { 'x-fake-dsh-auth': 'ok' })
  ok(
    emptySessions.status === 200 && emptySessions.json?.ok === true && emptySessions.json?.total === 0 && Array.isArray(emptySessions.json?.sessions),
    `sessions/ 目录不存在时回空列表 200（实际 ${emptySessions.status}）`,
  )

  console.log('\n=== 9.2. /status 绑定优先级口径与实际注入一致（binding.json > 静态 Config） ===')
  const stBefore = await get('/status', { 'x-fake-dsh-auth': 'ok' })
  ok(
    stBefore.status === 200 && stBefore.json?.binding?.exists === false && stBefore.json?.binding?.scope === 'workspace' && stBefore.json?.binding?.workspaceMatch === 'static-qqbot',
    '无 binding.json 时 /status 回退静态 Config',
    JSON.stringify(stBefore.json?.binding),
  )
  const savedCfg = await post('/config', { scope: 'session', workspaceMatch: 'custom-ws', sessionIds: ['a1b2c3d4'] }, { 'x-fake-dsh-auth': 'ok' })
  ok(savedCfg.status === 200 && savedCfg.json?.ok === true, 'POST /config 写入 binding.json 成功')
  const stAfter = await get('/status', { 'x-fake-dsh-auth': 'ok' })
  ok(
    stAfter.status === 200
      && stAfter.json?.binding?.exists === true
      && stAfter.json?.binding?.scope === 'session'
      && stAfter.json?.binding?.workspaceMatch === 'custom-ws'
      && Array.isArray(stAfter.json?.binding?.sessionIds)
      && stAfter.json.binding.sessionIds[0] === 'a1b2c3d4',
    '写入 binding.json 后 /status 优先展示生效的 binding.json 而非旧静态 Config',
    JSON.stringify(stAfter.json?.binding),
  )

  console.log('\n=== 9.5. /pair 防 IP 伪造绕过与畸形 Host XSS ===')
  // 直接测 isPrivateCaller：公网 socket 无论伪造什么转发头一律拒绝
  ok(
    isPrivateCaller({ socket: { remoteAddress: '203.0.113.10' }, headers: { 'x-forwarded-for': '127.0.0.1' } }) === false,
    '公网 socket + 伪造 X-Forwarded-For: 127.0.0.1 → 拒绝',
  )
  ok(
    isPrivateCaller({ socket: { remoteAddress: '203.0.113.10' }, headers: { 'x-real-ip': '127.0.0.1' } }) === false,
    '公网 socket + 伪造 X-Real-IP: 127.0.0.1 → 拒绝',
  )
  ok(
    isPrivateCaller({ socket: { remoteAddress: '::ffff:203.0.113.10' }, headers: { forwarded: 'for=127.0.0.1' } }) === false,
    'IPv4-mapped 公网 socket + 伪造 Forwarded → 拒绝',
  )
  // 本机反代 socket（127.0.0.1）：转发链中只要有一跳公网或非法格式就 403
  const xffSpoof = await get('/pair?json=1', { 'x-forwarded-for': '127.0.0.1, 203.0.113.5' })
  ok(xffSpoof.status === 403, `本机反代 + X-Forwarded-For: 127.0.0.1, 203.0.113.5 → 403（实际 ${xffSpoof.status}）`)
  const xffPubFirst = await get('/pair?json=1', { 'x-forwarded-for': '203.0.113.5, 192.168.50.10' })
  ok(xffPubFirst.status === 403, `本机反代 + X-Forwarded-For: 203.0.113.5, 192.168.50.10 → 403（实际 ${xffPubFirst.status}）`)
  const fwdSpoof = await get('/pair?json=1', { forwarded: 'for=127.0.0.1, for=203.0.113.5' })
  ok(fwdSpoof.status === 403, `本机反代 + Forwarded 含公网跳 → 403（实际 ${fwdSpoof.status}）`)
  const xffGarbage = await get('/pair?json=1', { 'x-forwarded-for': '127.0.0.1, not-an-ip' })
  ok(xffGarbage.status === 403, `本机反代 + 畸形 X-Forwarded-For → 403（实际 ${xffGarbage.status}）`)
  // 纯内网反代链放行
  const xffLan = await get('/pair?json=1', { 'x-forwarded-for': '192.168.50.20, 10.0.0.2' })
  ok(xffLan.status === 200 && xffLan.json?.ok === true, `纯内网反代链 → 200（实际 ${xffLan.status}）`)
  // 畸形 Host 头不得在 /pair HTML 中注入脚本且端口回退 80
  const xssHtml = await new Promise((resolveReq, rejectReq) => {
    const u = new URL(base + '/pair')
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'GET',
        headers: { host: '127.0.0.1:3080"><script>alert(1)</script>' },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolveReq({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('error', rejectReq)
    req.end()
  })
  ok(xssHtml.status === 200, `畸形 Host 请求 /pair → 200（实际 ${xssHtml.status}）`)
  ok(!xssHtml.text.includes('<script>'), '畸形 Host 未在配对页 HTML 中反射 <script>')
  ok(xssHtml.text.includes('http://127.0.0.1:80/pet-bridge'), '畸形 Host 端口安全回退至 80')

  console.log('\n=== 10. 关掉配对则不校验 + /chat 同步秒回不丢回复 + 超时释放句柄 ===')
  await new Promise((r) => server.close(r))
  let releasedCount = 0
  let probeHits = 0
  const fakePet = createServer((req, res) => {
    if (req.url && req.url.startsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ name: 'dsh-pet-standalone', version: '0.4.14', extendedVersion: '0.4.14-ext.6' }))
      return
    }
    if (req.url && req.url.includes('/pose')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ x: 0.2, y: 0.6 }))
      return
    }
    probeHits += 1
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end('{"ok":false}')
  })
  await new Promise((r) => fakePet.listen(0, '127.0.0.1', r))
  const fakePetPort = fakePet.address().port
  const { server: s2, base: base2 } = await startBridge({
    ...deps,
    pairingRequired: false,
    petUrl: `http://127.0.0.1:${fakePetPort}/dsh-pet-7340`,
    releaseAgent: () => { releasedCount += 1 },
    injectUserText: async (text, _img, beforeFollowup) => {
      const sid = 'session-fast1234-0000'
      if (typeof beforeFollowup === 'function') beforeFollowup(sid)
      if (text === 'instant') {
        // 模拟 agent.followup 在同一次微任务/同步栈内秒回
        deliverReply(sid, '秒回不丢！')
      } else if (text === 'force-timeout') {
        // 模拟等待被超时/并发顶掉（令原 waiter 立即以 null 结束）
        setTimeout(() => { void expectReply(sid, 5) }, 15)
      }
      return { ok: true, sessionId: sid }
    },
  })
  try {
    const noGuard = await fetch(base2 + '/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    })
    ok(noGuard.status === 200, `pairingRequired=false 时 200（实际 ${noGuard.status}）`)

    const fastRes = await (await fetch(base2 + '/chat?wait=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'instant', wait: true }),
    })).json()
    ok(fastRes.ok === true && fastRes.text === '秒回不丢！', 'beforeFollowup 同步挂起：followup 同步秒回也不漏接')
    ok(releasedCount >= 1, '正常 wait=1 结束已调用 releaseAgent')

    const beforeTimeoutReleases = releasedCount
    const timeoutRes = await (await fetch(base2 + '/chat?wait=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'force-timeout', wait: true }),
    })).json()
    ok(timeoutRes.ok === false && timeoutRes.reason === 'reply-timeout', '超时/被顶掉返回 reply-timeout')
    ok(releasedCount === beforeTimeoutReleases + 1, 'reply-timeout 分支同样调用 releaseAgent 释放句柄')

    const hA = await (await fetch(base2 + '/health')).json()
    const hB = await (await fetch(base2 + '/health')).json()
    ok(hA.petToken === 'ok' && hB.petToken === 'ok' && probeHits === 1, `/health 3 秒内复用探测缓存（实际探测次数 ${probeHits}）`)

    const stVer = await (await fetch(base2 + '/status')).json()
    ok(
      stVer.version === '0.2.1' && stVer.pet?.online === true && stVer.pet?.version === '0.4.14' && stVer.pet?.extendedVersion === '0.4.14-ext.6',
      '/status 同步返回桥版本号与所连桌宠的本体/加强版版本号',
      JSON.stringify(stVer),
    )
  } finally {
    await new Promise((r) => s2.close(r))
    await new Promise((r) => fakePet.close(r))
  }
} finally {
  if (server.listening) await new Promise((r) => server.close(r))
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`)
process.exitCode = fail === 0 ? 0 : 1
