'use strict'
const { describe, it } = require('node:test')
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const data = require('..')

data.install()

describe('Bedrock data for 1.26.70 (protocol 2259)', () => {
  const mcData = require('minecraft-data')('bedrock_1.26.70')
  const previous = require('minecraft-data')('bedrock_1.26.60')

  it('loads distinct 2259 data and keeps the 2225 registry intact', () => {
    assert.ok(data.versions.includes('1.26.70'))
    assert.strictEqual(mcData.version.version, 2259)
    assert.strictEqual(mcData.version.minecraftVersion, '1.26.70')
    assert.strictEqual(previous.version.version, 2225)
    assert.strictEqual(previous.blocksByName.brittle_ice, undefined)
    assert.strictEqual(previous.itemsByName.music_disc_flurry, undefined)
  })

  it('ships the 2259 winter blocks and matching item registry entries', () => {
    const newBlocks = [
      'brittle_ice', 'packed_ice_bricks', 'packed_ice_brick_slab', 'packed_ice_brick_stairs',
      'chiseled_packed_ice', 'snow_bricks', 'snow_brick_stairs', 'calcite_stairs',
      'polished_calcite_bricks', 'chiseled_soulshale'
    ]
    for (const name of newBlocks) {
      assert.ok(mcData.blocksByName[name], `block ${name}`)
      assert.ok(mcData.itemsByName[name], `item ${name}`)
    }
    assert.ok(mcData.itemsByName.music_disc_flurry)
    assert.strictEqual(mcData.itemsByName.ice_ball.id, 854)
    assert.ok(mcData.blocksArray.length > previous.blocksArray.length)
    assert.ok(mcData.itemsArray.length > previous.itemsArray.length)

    const { blockStates } = mcData
    for (const name of newBlocks) {
      const block = mcData.blocksByName[name]
      assert.strictEqual(blockStates[block.defaultState].name, name, `${name} default state`)
      const item = mcData.itemsByName[name]
      if (item.blockStateId !== undefined) assert.strictEqual(blockStates[item.blockStateId].name, name, `${name} item state`)
    }
  })

  it('keeps the new block-state runtime ids aligned with the pinned Cloudburst palette', () => {
    const fixturePath = path.join(__dirname, 'fixtures', '1.26.70', 'cloudburst-block-hashes.json.gz')
    const fixture = JSON.parse(zlib.gunzipSync(fs.readFileSync(fixturePath)))
    assert.strictEqual(fixture.hashes.length, mcData.blockStates.length)
    const states = new Set(fixture.hashes)
    for (let i = 0; i < mcData.blockStates.length; i++) {
      const hash = mcData.blockStates[i].hash
      assert.ok(Number.isInteger(hash), `state ${i} has an integer runtime id`)
      assert.ok(states.has(hash >>> 0), `state ${i} runtime id is in the Cloudburst palette`)
      assert.strictEqual(hash >>> 0, fixture.hashes[i], `state ${i} (${mcData.blockStates[i].name})`)
    }
  })

  it('includes Frostbite and the new Ice Caves biome from the 1.26.71.1 BDS probe', () => {
    const entity = mcData.entitiesByName.frostbite
    assert.ok(entity)
    assert.strictEqual(entity.type, 'hostile')
    assert.deepStrictEqual([entity.width, entity.height], [0.6, 1.9])
    assert.strictEqual(mcData.entitiesByName.ice_ball.type, 'projectile')
    assert.strictEqual(mcData.biomesByName.dappled_forest.id, 195)
    assert.strictEqual(mcData.biomesByName.ice_caves.id, 196)
    assert.strictEqual(mcData.biomesArray.length, 90)
    const order = require('../scripts/probe/1.26.70.json').biomeOrder
    assert.deepStrictEqual([...mcData.biomesArray].sort((a, b) => a.id - b.id).map(b => b.name), order)
    assert.deepStrictEqual(data.featuresFor('1.26.70'), data.featuresFor('bedrock_1.26.70'))
    assert.strictEqual(data.featuresFor('1.26.70').actionPacketsHaveHand, true)
    assert.strictEqual(data.featuresFor('1.26.60').stackRequestHasCraftReserved, true)
    assert.strictEqual(data.featuresFor('1.26.70').stackRequestHasCraftReserved, false)
    assert.strictEqual(data.featuresFor('1.26.70').stackRequestHasCraftDiscPress, true)
  })
})
