'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Vec3 } = require('vec3')
const { api, Session, configure } = require('../src/session')

test('white_bed uses a stocked manual variant without an ambiguous recipe-book request', async () => {
  configure({ config: {}, createReadiness: () => ({ guardsWorld: false, isReady: () => true }) })
  const wool = { id: 1, name: 'white_wool' }
  const birch = { id: 2, name: 'birch_planks' }
  const bed = { id: 100, name: 'white_bed' }
  const table = { position: new Vec3(1, 64, 0) }
  const recipe = {
    inShape: [[wool, wool, wool], [birch, birch, birch]],
    delta: [{ id: 1, count: -3 }, { id: 2, count: -3 }, { id: 100, count: 1 }]
  }
  const slots = new Array(46).fill(null)
  slots[10] = { type: 1, name: 'white_wool', count: 3 }
  slots[11] = { type: 2, name: 'birch_planks', count: 6 }
  const win = { slots, inventoryStart: 10, inventoryEnd: 46, id: 7, selectedItem: null }
  const recipeBookRequests = []
  let selected = null
  let manuallyPlaced = 0
  const bot = {
    _client: { state: 'play', write: (name, args) => recipeBookRequests.push([name, args]) },
    entity: { position: new Vec3(0, 64, 0) },
    inventory: {
      slots,
      items: () => slots.slice(10).filter(Boolean),
      emptySlotCount: () => slots.slice(10).filter(x => !x).length
    },
    recipeBook: new Map([[42, { display: {
      type: 'crafting_shaped', data: { result: { data: { itemId: 100 } } }
    } }]]),
    recipesAll: (_id, _meta, withTable) => withTable ? [recipe] : [],
    recipesFor: () => [recipe],
    findBlock: () => table,
    openBlock: async () => { bot.currentWindow = win; return win },
    closeWindow: () => { bot.currentWindow = null },
    clickWindow: async (slot, button, mode) => {
      if (slot === 0 && mode === 1) {
        assert.equal(slots[0]?.type, 100)
        slots[12] = { type: 100, name: 'white_bed', count: 1 }
        slots[0] = null
        for (let i = 1; i <= 9; i++) slots[i] = null
        return
      }
      if (mode === 1) return
      if (button === 0) {
        if (selected) {
          if (slots[slot]) slots[slot].count += selected.count
          else slots[slot] = selected
          selected = null
        } else {
          selected = slots[slot]
          slots[slot] = null
        }
      } else if (selected) {
        if (!slots[slot]) slots[slot] = { ...selected, count: 0 }
        slots[slot].count++
        if (--selected.count === 0) selected = null
        manuallyPlaced++
      }
      win.selectedItem = selected
      if (manuallyPlaced === 6) slots[0] = { type: 100, name: 'white_bed', count: 1 }
    }
  }
  const s = new Session('tok', 'TestBot', { name: 'TestBot', id: '0000' }, {})
  s.bot = bot
  s.mcData = { itemsByName: { white_bed: bed }, items: { 1: wool, 2: birch, 100: bed },
    blocksByName: { crafting_table: { id: 15 } } }
  s.worldReady = true
  const outcome = await api.craft(s, { item: 'white_bed', count: 1 })
  assert.equal(outcome.gained, 1)
  assert.equal(outcome.method, 'manual_inventory_recipe')
  assert.equal(manuallyPlaced, 6)
  assert.equal(recipeBookRequests.length, 0)
  assert.equal(slots[12].name, 'white_bed')
})
