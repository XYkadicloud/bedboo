'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { chooseFood, installFoodPolicy } = require('../src/food')

function food (name, type) {
  return { name, type, count: 1 }
}

describe('food selection', () => {
  const foods = {
    cookie: { foodPoints: 2, saturation: 0.4 },
    apple: { foodPoints: 4, saturation: 2.4 },
    bread: { foodPoints: 5, saturation: 6 },
    cooked_beef: { foodPoints: 8, saturation: 12.8 },
    golden_carrot: { foodPoints: 6, saturation: 14.4 },
    poisonous_potato: { foodPoints: 2, saturation: 1.2 }
  }

  it('fills the current deficit with the smallest sufficient safe portion', () => {
    const bot = {
      food: 15,
      health: 20,
      registry: { foodsByName: foods },
      inventory: { items: () => [food('cooked_beef', 1), food('bread', 2), food('poisonous_potato', 3)] }
    }
    assert.equal(chooseFood(bot).name, 'bread')
    bot.food = 18
    assert.equal(chooseFood({ ...bot, inventory: { items: () => [food('cooked_beef', 1), food('cookie', 1)] } }).name, 'cookie')
  })

  it('keeps high-saturation foods for urgent low-health recovery', () => {
    const bot = {
      food: 8,
      health: 4,
      registry: { foodsByName: foods },
      inventory: { items: () => [food('bread', 1), food('golden_carrot', 1)] }
    }
    assert.equal(chooseFood(bot, { urgent: true }).name, 'golden_carrot')
  })

  it('lets callers pick explicitly and applies the adaptive picker to automatic eating', async () => {
    const calls = []
    const plugin = {
      isEating: false,
      eat: async options => calls.push(options),
      enableAuto: () => {}
    }
    const bot = {
      autoEat: plugin,
      food: 18,
      health: 20,
      registry: { foodsByName: foods },
      inventory: { items: () => [food('apple', 1), food('cooked_beef', 1)] }
    }
    assert.equal(installFoodPolicy(bot), true)
    await plugin.eat({})
    assert.equal(calls[0].food.name, 'apple')
    const explicit = food('cooked_beef', 1)
    await plugin.eat({ food: explicit })
    assert.equal(calls[1].food, explicit)
    assert.equal(installFoodPolicy(bot), false)
  })
})
