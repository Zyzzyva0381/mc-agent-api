'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Vec3 } = require('vec3')
const mcData = require('minecraft-data')('1.21.11')
const { Recipe } = require('prismarine-recipe')('1.21.11')
const { api, Session, configure } = require('../src/session')

function makeCraftHarness ({ stock, hasTable = true, recipeBookResult = 'table_only', recipeBookIds = [] }) {
  configure({ config: {}, createReadiness: () => ({ guardsWorld: false, isReady: () => true }) })
  const slots = new Array(46).fill(null)
  let nextSlot = 10
  for (const [name, count] of Object.entries(stock)) {
    const it = mcData.itemsByName[name]
    assert.ok(it, `unknown test item ${name}`)
    slots[nextSlot++] = { type: it.id, name: it.name, count }
  }
  const table = hasTable ? { position: new Vec3(1, 64, 0), name: 'crafting_table' } : null
  const tableWin = { slots, inventoryStart: 10, inventoryEnd: 46, id: 7, selectedItem: null }
  const invWin = {
    slots,
    inventoryStart: 9,
    inventoryEnd: 45,
    id: 0,
    selectedItem: null,
    items: () => slots.slice(9, 45).filter(Boolean),
    emptySlotCount: () => slots.slice(9, 45).filter(x => !x).length,
    count: (id) => slots.slice(9, 45).reduce((n, x) => n + (x && x.type === id ? x.count : 0), 0)
  }

  const bookRequests = []
  let tableOpened = 0
  let selected = null
  let manualPlacements = 0

  const recipeBook = new Map()
  for (const [displayId, itemName] of recipeBookIds) {
    const it = mcData.itemsByName[itemName]
    recipeBook.set(displayId, {
      display: { type: 'crafting_shaped', data: { result: { data: { itemId: it.id } } } }
    })
  }

  function requirementsMet (recipe, minResultCount, craftingTable) {
    if (recipe.requiresTable && !craftingTable) return false
    const craftCount = Math.ceil((minResultCount || 1) / recipe.result.count)
    for (const d of recipe.delta) {
      if (invWin.count(d.id) + d.count * craftCount < 0) return false
    }
    return true
  }

  const bot = {
    _client: {
      state: 'play',
      write: (name, args) => {
        bookRequests.push([name, args])
        if (name !== 'craft_recipe_request') return
        const entry = recipeBook.get(args.recipeId)
        if (!entry) return
        const outId = entry.display.data.result.data.itemId
        const outItem = mcData.items[outId]
        if (recipeBookResult === 'empty') return
        if (recipeBookResult === 'table_only' && args.windowId === 0) return
        const rec = Recipe.find(outId).find(r => (!r.requiresTable || args.windowId !== 0))
        slots[0] = { type: outId, name: outItem.name, count: rec?.result?.count || 1 }
      }
    },
    entity: { position: new Vec3(0, 64, 0) },
    inventory: invWin,
    recipeBook,
    recipesAll: (id, meta, craftingTable) => Recipe.find(id, meta).filter(r => !r.requiresTable || craftingTable),
    recipesFor: (id, meta, minCount, craftingTable) => Recipe.find(id, meta).filter(r => requirementsMet(r, minCount, craftingTable)),
    findBlock: () => table,
    openBlock: async () => { tableOpened++; bot.currentWindow = tableWin; return tableWin },
    closeWindow: () => { bot.currentWindow = null; slots[0] = null },
    clickWindow: async (slot, button, mode) => {
      const w = bot.currentWindow || invWin
      if (slot === 0 && mode === 1 && w.slots[0]) {
        const out = w.slots[0]
        const dest = w.slots.findIndex((si, i) => i >= w.inventoryStart && i < w.inventoryEnd && !si)
        w.slots[dest] = { ...out }
        w.slots[0] = null
        for (let i = 1; i <= (w.id ? 9 : 4); i++) w.slots[i] = null
        return
      }
      if (mode === 1) return
      if (button === 0) {
        if (selected) {
          if (w.slots[slot]) w.slots[slot].count += selected.count
          else w.slots[slot] = selected
          selected = null
        } else {
          selected = w.slots[slot]
          w.slots[slot] = null
        }
      } else if (selected) {
        if (!w.slots[slot]) w.slots[slot] = { ...selected, count: 0 }
        w.slots[slot].count++
        if (--selected.count === 0) selected = null
        manualPlacements++
      }
      w.selectedItem = selected
      if (manualPlacements === 6 && w.id === 7) {
        const bed = mcData.itemsByName.white_bed
        w.slots[0] = { type: bed.id, name: bed.name, count: 1 }
      }
    }
  }

  const s = new Session('tok', 'TestBot', { name: 'TestBot', id: '0000' }, {})
  s.bot = bot
  s.mcData = mcData
  s.worldReady = true
  return { s, bot, bookRequests, getTableOpened: () => tableOpened, getManualPlacements: () => manualPlacements }
}

test('white_bed with 3 white_wool + 6 birch_planks opens crafting table despite 2x2 dye recipe', async () => {
  const h = makeCraftHarness({
    stock: { white_wool: 3, birch_planks: 6 },
    hasTable: true,
    recipeBookResult: 'table_only',
    recipeBookIds: [[42, 'white_bed']]
  })
  const res = await api.craft(h.s, { item: 'white_bed', count: 1 })
  assert.equal(res.gained, 1)
  assert.equal(res.used_table, true)
  assert.equal(h.getTableOpened(), 1)
  assert.equal(h.bookRequests.length, 1)
  assert.equal(h.bookRequests[0][1].windowId, 7)
})

test('white_bed falls back to manual crafting when recipe-book request places no result', async () => {
  const h = makeCraftHarness({
    stock: { white_wool: 3, birch_planks: 6 },
    hasTable: true,
    recipeBookResult: 'empty',
    recipeBookIds: [[42, 'white_bed']]
  })
  const res = await api.craft(h.s, { item: 'white_bed', count: 1 })
  assert.equal(res.gained, 1)
  assert.equal(res.used_table, true)
  assert.equal(res.method, 'manual')
  assert.equal(h.getManualPlacements(), 6)
  assert.equal(h.getTableOpened(), 2)
})

test('white_bed with stocked 3x3 ingredients and no crafting table reports need_crafting_table', async () => {
  const h = makeCraftHarness({
    stock: { white_wool: 3, birch_planks: 6 },
    hasTable: false,
    recipeBookIds: [[42, 'white_bed']]
  })
  await assert.rejects(
    () => api.craft(h.s, { item: 'white_bed', count: 1 }),
    (err) => err.code === 'need_crafting_table'
  )
})

test('white_bed with mixed planks opportunistically opens nearby crafting table for tag recipe', async () => {
  const h = makeCraftHarness({
    stock: { white_wool: 3, oak_planks: 2, birch_planks: 1 },
    hasTable: true,
    recipeBookResult: 'table_only',
    recipeBookIds: [[42, 'white_bed']]
  })
  const res = await api.craft(h.s, { item: 'white_bed', count: 1 })
  assert.equal(res.gained, 1)
  assert.equal(res.used_table, true)
  assert.equal(h.bookRequests[0][1].windowId, 7)
})

test('netherite_ingot with 4 netherite_scrap + 4 gold_ingot opens crafting table despite 2x2 block recipe', async () => {
  const h = makeCraftHarness({
    stock: { netherite_scrap: 4, gold_ingot: 4 },
    hasTable: true,
    recipeBookResult: 'table_only',
    recipeBookIds: [[77, 'netherite_ingot']]
  })
  const res = await api.craft(h.s, { item: 'netherite_ingot', count: 1 })
  assert.equal(res.gained, 1)
  assert.equal(res.used_table, true)
  assert.equal(h.bookRequests[0][1].windowId, 7)
})

test('gold_ingot from gold_block crafts directly in 2x2 without needing a crafting table', async () => {
  const h = makeCraftHarness({
    stock: { gold_block: 1 },
    hasTable: false,
    recipeBookResult: 'always',
    recipeBookIds: [[88, 'gold_ingot']]
  })
  const res = await api.craft(h.s, { item: 'gold_ingot', count: 1 })
  assert.equal(res.gained, 9)
  assert.equal(res.used_table, false)
  assert.equal(h.getTableOpened(), 0)
  assert.equal(h.bookRequests[0][1].windowId, 0)
})
