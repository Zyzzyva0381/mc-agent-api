'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.11')
const { api, Session, configure, selectDigTool } = require('../src/session')

function makeItem (name, slot, { enchants = [], durabilityUsed = 0, maxDurability = 250 } = {}) {
  const it = mcData.itemsByName[name]
  assert.ok(it, `unknown item ${name}`)
  return {
    type: it.id,
    name: it.name,
    slot,
    count: 1,
    maxDurability,
    durabilityUsed,
    enchants: enchants.map(([en, lvl]) => ({ name: en, lvl }))
  }
}

function makeDigHarness ({ blockName = 'iron_ore', items = [], heldItem = null, emptySlots = 10 }) {
  configure({ config: {}, createReadiness: () => ({ guardsWorld: false, isReady: () => true }) })
  const bDef = mcData.blocksByName[blockName]
  assert.ok(bDef, `unknown block ${blockName}`)
  const pos = new Vec3(2, 64, 0)
  const block = {
    name: bDef.name,
    type: bDef.id,
    stateId: bDef.defaultState,
    position: pos,
    boundingBox: bDef.boundingBox,
    diggable: true,
    harvestTools: bDef.harvestTools,
    digTime (toolType, _creative, _inWater, _notOnGround, enchants) {
      const it = toolType ? mcData.items[toolType] : null
      let base = 1500
      if (it && /diamond_pickaxe/.test(it.name)) base = 400
      else if (it && /iron_pickaxe/.test(it.name)) base = 500
      else if (it && /stone_pickaxe/.test(it.name)) base = 750
      else if (it && /wooden_pickaxe/.test(it.name)) base = 1200
      else if (it && /shears/.test(it.name) && /leaves|wool|cobweb/.test(bDef.name)) base = 150
      const eff = (enchants || []).find(e => e.name === 'efficiency')
      return eff ? Math.max(50, base - eff.lvl * 60) : base
    }
  }

  const client = new EventEmitter()
  const equipped = []
  let unequipped = 0
  let moved = 0

  const bot = {
    _client: client,
    entity: { position: new Vec3(0, 64, 0), onGround: true, eyeHeight: 1.62 },
    player: { ping: 10 },
    heldItem,
    inventory: {
      items: () => items,
      emptySlotCount: () => emptySlots
    },
    pathfinder: { setGoal: () => { moved++ } },
    blockAt: (p) => (p.equals(pos) ? block : null),
    canDigBlock: () => true,
    supportFeature: () => false,
    equip: async (it) => { equipped.push(it); bot.heldItem = it },
    unequip: async () => { unequipped++; bot.heldItem = null },
    dig: async () => {
      // Simulate server confirming air (stateId 0) immediately after dig finishes
      setTimeout(() => client.emit('block_change', { location: { x: pos.x, y: pos.y, z: pos.z }, type: 0 }), 5)
    },
    stopDigging: () => {},
    _updateBlockState: () => {}
  }

  const s = new Session('tok', 'DigBot', { name: 'DigBot', id: '0000' }, {})
  s.bot = bot
  s.mcData = mcData
  s.worldReady = true
  return { s, bot, block, pos, equipped, getUnequipped: () => unequipped, getMoved: () => moved }
}

test('dig tool=auto picks fastest harvest tool and preserves equal-speed held tool (e.g. silk_touch)', async () => {
  const plainPick = makeItem('diamond_pickaxe', 9)
  const silkPick = makeItem('diamond_pickaxe', 36, { enchants: [['silk_touch', 1]] })
  const h = makeDigHarness({ blockName: 'iron_ore', items: [plainPick, silkPick], heldItem: silkPick })

  // Tie-breaker keeps held silkPick instead of switching to earlier-slot plainPick
  const chosen = selectDigTool(h.bot, h.block, 'auto')
  assert.equal(chosen.item, silkPick)
  assert.equal(chosen.equip, false)

  const res = await api.dig(h.s, { x: 2, y: 64, z: 0, collect: false })
  assert.equal(res.dug, 'iron_ore')
  assert.equal(res.tool, 'diamond_pickaxe')
  assert.equal(res.warning, undefined)
  assert.equal(h.equipped.length, 0)
})

test('dig tool=hand preserves currently held item or bare hand without equipping/unequipping and reports accurate harvest warning', async () => {
  const diamondPick = makeItem('diamond_pickaxe', 9)
  const silkAxe = makeItem('iron_axe', 36, { enchants: [['silk_touch', 1]] })

  // 1) Holding silkAxe with diamondPick in backpack -> tool="hand" MUST keep silkAxe (no equip!)
  const h1 = makeDigHarness({ blockName: 'bee_nest', items: [diamondPick, silkAxe], heldItem: silkAxe })
  const r1 = await api.dig(h1.s, { x: 2, y: 64, z: 0, collect: false, tool: 'hand' })
  assert.equal(r1.tool, 'iron_axe')
  assert.equal(h1.equipped.length, 0)
  assert.equal(h1.getUnequipped(), 0)

  // 2) Bare hand digging iron_ore even though diamondPick is in backpack -> stays bare hand AND reports warning!
  const h2 = makeDigHarness({ blockName: 'iron_ore', items: [diamondPick], heldItem: null })
  const r2 = await api.dig(h2.s, { x: 2, y: 64, z: 0, collect: false, tool: 'hand' })
  assert.equal(r2.tool, 'hand')
  assert.equal(h2.equipped.length, 0)
  assert.match(r2.warning, /no proper tool/)
})

test('dig tool=<item_name> equips requested tool, prefers held/best instance, and rejects missing or invalid tool', async () => {
  const stonePick = makeItem('stone_pickaxe', 9)
  const shears = makeItem('shears', 10)
  const effPick = makeItem('diamond_pickaxe', 11, { enchants: [['efficiency', 4]] })
  const plainPick = makeItem('diamond_pickaxe', 12)

  // Explicit shears on oak_leaves
  const h1 = makeDigHarness({ blockName: 'oak_leaves', items: [stonePick, shears], heldItem: stonePick })
  const r1 = await api.dig(h1.s, { x: 2, y: 64, z: 0, collect: false, tool: 'shears' })
  assert.equal(r1.tool, 'shears')
  assert.deepEqual(h1.equipped, [shears])

  // Multiple diamond_pickaxes -> picks Efficiency IV one when not holding diamond_pickaxe
  const h2 = makeDigHarness({ blockName: 'iron_ore', items: [plainPick, effPick], heldItem: stonePick })
  const r2 = await api.dig(h2.s, { x: 2, y: 64, z: 0, collect: false, tool: 'diamond_pickaxe' })
  assert.equal(r2.tool, 'diamond_pickaxe')
  assert.deepEqual(h2.equipped, [effPick])

  // Already holding plainPick (e.g. equipped specifically) -> tool="diamond_pickaxe" keeps held instance!
  const h3 = makeDigHarness({ blockName: 'iron_ore', items: [effPick, plainPick], heldItem: plainPick })
  const r3 = await api.dig(h3.s, { x: 2, y: 64, z: 0, collect: false, tool: 'diamond_pickaxe' })
  assert.equal(r3.tool, 'diamond_pickaxe')
  assert.equal(h3.equipped.length, 0)

  // Missing item fails with missing_item BEFORE walking
  const h4 = makeDigHarness({ blockName: 'iron_ore', items: [stonePick], heldItem: stonePick })
  await assert.rejects(
    () => api.dig(h4.s, { x: 2, y: 64, z: 0, collect: false, tool: 'netherite_pickaxe' }),
    e => e.code === 'missing_item'
  )
  assert.equal(h4.getMoved(), 0)

  // Invalid tool arg -> bad_args
  await assert.rejects(() => api.dig(h4.s, { x: 2, y: 64, z: 0, tool: '' }), e => e.code === 'bad_args')
  await assert.rejects(() => api.dig(h4.s, { x: 2, y: 64, z: 0, tool: 123 }), e => e.code === 'bad_args')
  await assert.rejects(() => api.dig(h4.s, { x: 2, y: 64, z: 0, tool: null }), e => e.code === 'bad_args')
})
