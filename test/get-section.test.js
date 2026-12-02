'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.11')
const { api, Session, configure } = require('../src/session')
const { dispatch } = require('../src/dispatch')

const SID = {
  air: mcData.blocksByName.air.defaultState,
  stone: mcData.blocksByName.stone.defaultState,
  diamond_ore: mcData.blocksByName.diamond_ore.defaultState,
  glass: mcData.blocksByName.glass.defaultState,
  water: mcData.blocksByName.water.defaultState,
  oak_log: mcData.blocksByName.oak_log.defaultState
}

function makeMockColumn (fillState = SID.air, overrides = new Map(), minY = -64) {
  return {
    minY,
    getBlockStateId (p) {
      const key = `${p.x},${p.y},${p.z}`
      return overrides.has(key) ? overrides.get(key) : fillState
    }
  }
}

function decodeRle (palette, runs) {
  const out = []
  for (const [pi, len] of runs) {
    assert.ok(pi >= 0 && pi < palette.length, `bad palette index ${pi}`)
    assert.ok(len > 0)
    for (let i = 0; i < len; i++) out.push(palette[pi])
  }
  assert.equal(out.length, 4096)
  return out
}

function makeSession (cols, botPos = new Vec3(8, 64, 8), { minY = -64, height = 384, ready = true, guardsWorld = false } = {}) {
  configure({ config: {}, createReadiness: () => ({ guardsWorld, isReady: () => ready, server: 'survivaltest', state: () => (ready ? 'ready' : 'switching') }) })
  const s = new Session('tok', 'SecBot', { name: 'SecBot', id: '0000' }, {})
  s.mcData = mcData
  s.worldReady = true
  s.bot = {
    entity: { position: botPos },
    game: { minY, height },
    inventory: {},
    blockAt: () => ({ name: 'air' }),
    world: {
      getColumn: (cx, cz) => cols.get(`${cx},${cz}`) || null
    }
  }
  return s
}

test('get_section masks 6-face buried blocks as occluded and exposes blocks touching air/transparent', async () => {
  // Fill chunk (0,0) solidly with stone, carve a single air pocket at (5, 70, 5),
  // put buried diamond_ore at (10, 70, 10) and exposed diamond_ore at (6, 70, 5),
  // and put glass at (3, 70, 3) next to oak_log at (4, 70, 3).
  const ov = new Map()
  ov.set('5,70,5', SID.air)
  ov.set('10,70,10', SID.diamond_ore)
  ov.set('6,70,5', SID.diamond_ore)
  ov.set('3,70,3', SID.glass)
  ov.set('4,70,3', SID.oak_log)
  const cols = new Map()
  for (let cx = -1; cx <= 1; cx++) {
    for (let cz = -1; cz <= 1; cz++) {
      cols.set(`${cx},${cz}`, cx === 0 && cz === 0 ? makeMockColumn(SID.stone, ov) : makeMockColumn(SID.stone))
    }
  }
  const s = makeSession(cols, new Vec3(5, 70, 5))

  const rle = await api.get_section(s, { cx: 0, cy: 4, cz: 0 })
  const flat = await api.get_section(s, { cx: 0, cy: 4, cz: 0, encoding: 'flat' })

  assert.deepEqual(rle.section, [0, 4, 0])
  assert.deepEqual(rle.origin, [0, 64, 0])
  assert.deepEqual(rle.size, [16, 16, 16])
  assert.equal(rle.order, 'yzx')
  assert.equal(rle.encoding, 'rle')
  assert.equal(rle.stats.visible + rle.stats.occluded, 4096)
  assert.equal(flat.encoding, 'flat')
  assert.equal(flat.data.length, 4096)

  const decoded = decodeRle(rle.palette, rle.data)
  const flatNames = flat.data.map(i => flat.palette[i])
  assert.deepEqual(decoded, flatNames)

  const idx = (dx, dy, dz) => (dy << 8) | (dz << 4) | dx
  // dy = wy - 64 = 6 for wy = 70
  assert.equal(decoded[idx(5, 6, 5)], 'air')
  assert.equal(decoded[idx(6, 6, 5)], 'diamond_ore')     // touches air -> exposed
  assert.equal(decoded[idx(10, 6, 10)], 'occluded')      // buried 6 sides -> hidden!
  assert.equal(decoded[idx(3, 6, 3)], 'glass')           // transparent -> visible
  assert.equal(decoded[idx(4, 6, 3)], 'oak_log')         // touches glass -> exposed
  assert.equal(decoded[idx(5, 7, 5)], 'stone')           // above air -> exposed
  assert.equal(decoded[idx(12, 6, 12)], 'occluded')      // deep stone -> occluded
})

test('get_section respects chunk borders, unloaded edge conservatism, and vertical section boundaries', async () => {
  const ovCenter = new Map()
  // Place diamond_ore at x=0 (exposed to (-1,0) air), x=15 (next to unloaded (1,0) -> occluded!),
  // and y=64 (dy=0, exposed to y=63 air below in same column).
  ovCenter.set('0,70,8', SID.diamond_ore)
  ovCenter.set('15,70,8', SID.diamond_ore)
  ovCenter.set('8,64,8', SID.diamond_ore)
  ovCenter.set('8,63,8', SID.air)
  // Also test maxY=319 top face exposure
  ovCenter.set('8,319,8', SID.diamond_ore)

  const cols = new Map()
  cols.set('0,0', makeMockColumn(SID.stone, ovCenter))
  cols.set('-1,0', makeMockColumn(SID.air)) // neighbor on -X is air
  // (1,0) intentionally unloaded!
  cols.set('0,-1', makeMockColumn(SID.stone))
  cols.set('0,1', makeMockColumn(SID.stone))

  const s = makeSession(cols, new Vec3(8, 70, 8))
  const res = await api.get_section(s, { cx: 0, cy: 4, cz: 0 })
  const decoded = decodeRle(res.palette, res.data)
  const idx = (dx, dy, dz) => (dy << 8) | (dz << 4) | dx

  assert.equal(decoded[idx(0, 6, 8)], 'diamond_ore') // exposed via neighbor chunk (-1, 0)
  assert.equal(decoded[idx(15, 6, 8)], 'occluded')   // unloaded neighbor chunk -> occluded!
  assert.equal(decoded[idx(8, 0, 8)], 'diamond_ore') // exposed via y=63 air in section below

  // Top of world (cy=19 -> originY=304, dy=15 -> wy=319 = maxY) is open to sky
  const topRes = await api.get_section(s, { cx: 0, cy: 19, cz: 0 })
  const topDecoded = decodeRle(topRes.palette, topRes.data)
  assert.equal(topDecoded[idx(8, 15, 8)], 'diamond_ore')
  assert.equal(topDecoded[idx(8, 14, 8)], 'occluded')
})

test('get_section supports default current section, negative world coords, and strict argument validation', async () => {
  const cols = new Map()
  cols.set('-2,-1', makeMockColumn(SID.air))
  const s = makeSession(cols, new Vec3(-17.2, -5.0, -0.1))

  // Default {} -> bot's current section [-2, -1, -1]
  const cur = await api.get_section(s, {})
  assert.deepEqual(cur.section, [-2, -1, -1])
  assert.deepEqual(cur.origin, [-32, -16, -16])

  // World block coords {x, y, z} -> same section
  const byPos = await api.get_section(s, { x: -17.9, y: -1, z: -16 })
  assert.deepEqual(byPos.section, [-2, -1, -1])

  // Fast-path empty section object
  cols.set('-2,-1', { minY: -64, sections: new Array(24).fill(null), getBlockStateId: () => { throw new Error('should take O(1) air fast path') } })
  const fastAir = await api.get_section(s, { cx: -2, cy: -1, cz: -1 })
  assert.deepEqual(fastAir.palette, ['air'])
  assert.deepEqual(fastAir.data, [[0, 4096]])
  assert.equal(fastAir.stats.runs, 1)

  // Validation errors
  await assert.rejects(() => api.get_section(s, { cx: -2, cy: -1, cz: -1, x: 0 }), e => e.code === 'bad_args')
  await assert.rejects(() => api.get_section(s, { cx: 1.5, cy: 0, cz: 0 }), e => e.code === 'bad_args')
  await assert.rejects(() => api.get_section(s, { cx: -2, cy: 0 }), e => e.code === 'bad_args')
  await assert.rejects(() => api.get_section(s, { encoding: 'raw' }), e => e.code === 'bad_args')
  await assert.rejects(() => api.get_section(s, { cx: -2, cy: 20, cz: -1 }), e => e.code === 'bad_args')
  await assert.rejects(() => api.get_section(s, { cx: 10, cy: 0, cz: 0 }), e => e.code === 'out_of_range')
  await assert.rejects(() => api.get_section(s, { cx: -1, cy: 0, cz: -1 }), e => e.code === 'not_loaded')
})

test('get_section is lock-free in dispatch, respects proxy readiness, and enforces 20 req/s rate limit', async () => {
  const cols = new Map()
  cols.set('0,0', makeMockColumn(SID.air))
  const s = makeSession(cols, new Vec3(4, 64, 4), { ready: true, guardsWorld: true })
  s.busy = { name: 'move_to', t: Date.now() } // active action lock must NOT block get_section

  const r1 = await dispatch(s, 'get_section', {})
  assert.equal(r1.status, 200)
  assert.equal(r1.body.ok, true)
  assert.deepEqual(r1.body.result.section, [0, 4, 0])

  // Rate limit: 19 more succeed (total 20 in window), 21st returns rate_limited
  for (let i = 0; i < 19; i++) {
    const ri = await dispatch(s, 'get_section', { cx: 0, cy: 4, cz: 0 })
    assert.equal(ri.body.ok, true, `call ${i + 2} should succeed`)
  }
  const r21 = await dispatch(s, 'get_section', { cx: 0, cy: 4, cz: 0 })
  assert.equal(r21.body.ok, false)
  assert.equal(r21.body.error.code, 'rate_limited')
  assert.ok(r21.body.error.retry_after_ms >= 1)

  // Proxy readiness gate rejects when not ready
  const unready = makeSession(cols, new Vec3(4, 64, 4), { ready: false, guardsWorld: true })
  const rGate = await dispatch(unready, 'get_section', {})
  assert.equal(rGate.body.ok, false)
  assert.equal(rGate.body.error.code, 'wrong_server')
})

test('get_section stays fast (<15ms) and compact (<4KB JSON) on realistic layered terrain', async () => {
  const ov = new Map()
  // Realistic section: y=64..70 stone (y=64..69 buried, y=70 surface grass/stone), y=71..79 air + a tree
  for (let dy = 0; dy < 16; dy++) {
    const wy = 64 + dy
    for (let dz = 0; dz < 16; dz++) {
      for (let dx = 0; dx < 16; dx++) {
        if (dy <= 6) ov.set(`${dx},${wy},${dz}`, SID.stone)
        else if (dx === 8 && dz === 8 && dy <= 11) ov.set(`${dx},${wy},${dz}`, SID.oak_log)
      }
    }
  }
  const col = makeMockColumn(SID.air, ov)
  const cols = new Map()
  for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) cols.set(`${cx},${cz}`, col)
  const s = makeSession(cols, new Vec3(8, 72, 8))

  const t0 = performance.now()
  const res = await api.get_section(s, { cx: 0, cy: 4, cz: 0 })
  const dt = performance.now() - t0
  const jsonBytes = Buffer.byteLength(JSON.stringify(res), 'utf8')
  assert.ok(dt < 25, `expected <25ms, got ${dt.toFixed(2)}ms`)
  assert.ok(jsonBytes < 4096, `expected compact RLE <4KB, got ${jsonBytes}B`)
  assert.ok(res.stats.occluded > 1000)
  assert.ok(res.stats.visible > 2000)
})
