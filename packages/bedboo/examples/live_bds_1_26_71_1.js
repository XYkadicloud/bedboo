'use strict'

// Local BDS 1.26.71.1 / protocol 2259 smoke probe. No remote host or command is used.
const readline = require('node:readline')
const { Vec3 } = require('vec3')
const bedboo = require('bedboo')

const bot = bedboo.createBot({
  host: '127.0.0.1',
  port: 19133,
  username: process.env.BEDBOO_LIVE_NAME || 'BedbooLive',
  auth: 'offline',
  version: '1.26.71.1',
  transport: 'nethernet',
  nethernet: { signalling: 'http' },
  viewDistance: 6,
  logErrors: false
})
let ready = false
let walking = false
let closed = false

function report (event, value = {}) {
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...value }, (_, field) => typeof field === 'bigint' ? String(field) : field))
}

function inventory () {
  return bot.inventory.items().map(({ name, count, slot }) => ({ name, count, slot }))
}

bot.on('error', err => report('error', { message: err.message, stack: err.stack }))
bot.on('kicked', reason => report('kicked', { reason: String(reason) }))
bot.on('messagestr', (message, position, json, sender) => {
  if (position === 'chat' || position === 'system') report('message', { message, position, sender })
})
bot._client.on('biome_definition_list', packet => {
  report('biomes', { count: packet.biome_definitions?.length ?? null })
})
bot._client.on('add_entity', packet => {
  const entityType = packet.entity_type ?? packet.entityType ?? null
  if (!String(entityType).includes('frostbite')) return
  const metadata = (packet.metadata ?? []).filter(item => ['boundingbox_width', 'boundingbox_height'].includes(item.key))
  report('raw-entity', {
    runtimeEntityId: String(packet.runtime_id ?? packet.runtime_entity_id ?? ''),
    entityType,
    metadata
  })
})
bot.once('login', () => report('login', {
  version: bot.version,
  protocol: bot.protocolVersion,
  dimension: bot.game.dimension,
  blocks: ['snow_bricks', 'brittle_ice', 'chiseled_soulshale'].map(name => ({
    name, id: bot.registry.blocksByName[name]?.id ?? null
  })),
  items: ['snow_bricks', 'music_disc_flurry', 'ice_ball'].map(name => ({
    name, id: bot.registry.itemsByName[name]?.id ?? null
  }))
}))
bot.once('spawn', async () => {
  report('spawn', { position: bot.entity.position })
  try {
    await bot.waitForChunksToLoad()
    const before = bot.entity.position.clone()
    bot.setControlState('forward', true)
    await bot.waitForTicks(24)
    bot.clearControlStates()
    walking = true
    report('walk', { from: before, to: bot.entity.position, moved: before.distanceTo(bot.entity.position) })
  } catch (err) {
    bot.clearControlStates()
    report('walk-error', { message: err.message })
  }
  ready = true
  report('ready', { position: bot.entity.position, inventory: inventory() })
})

function findPlacement (target) {
  const directions = [
    new Vec3(0, 1, 0), new Vec3(0, -1, 0),
    new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1), new Vec3(0, 0, -1)
  ]
  for (const face of directions) {
    const reference = bot.blockAt(target.minus(face))
    const destination = bot.blockAt(target)
    if (reference && reference.boundingBox === 'block' && destination?.name === 'air') return { reference, face }
  }
  throw new Error(`No loaded solid neighbor and air target for ${target}`)
}

async function executeLine (line) {
  const [command, ...args] = line.trim().split(/\s+/)
  if (command === 'inspect') {
    const p = new Vec3(...args.slice(0, 3).map(Number))
    const radius = Number(args[3] ?? 4)
    const nearby = []
    for (let x = -radius; x <= radius; x++) {
      for (let y = -2; y <= 2; y++) {
        for (let z = -radius; z <= radius; z++) {
          const block = bot.blockAt(p.offset(x, y, z))
          if (block && block.name !== 'air') {
            nearby.push({
              name: block.name,
              position: block.position,
              distance: block.position.distanceTo(p)
            })
          }
        }
      }
    }
    report('inspect', { nearby: nearby.sort((a, b) => a.distance - b.distance).slice(0, 50) })
    return
  }
  if (command === 'chat') {
    bot.chat(args.join(' '))
    report('chat-sent', { message: args.join(' ') })
    return
  }
  if (command === 'inventory') {
    report('inventory', { items: inventory() })
    return
  }
  if (command === 'mine') {
    const target = new Vec3(...args.slice(0, 3).map(Number))
    const block = bot.blockAt(target)
    if (!block || block.name === 'air') throw new Error(`No mineable block at ${target}`)
    await bot.dig(block)
    report('mine-complete', { position: target, name: block.name, inventory: inventory() })
    return
  }
  if (command === 'place') {
    const target = new Vec3(...args.slice(0, 3).map(Number))
    const name = args[3]
    const item = bot.inventory.items().find(entry => entry.name === name)
    if (!item) throw new Error(`Item ${name} is not in inventory`)
    const { reference, face } = findPlacement(target)
    await bot.equip(item, 'hand')
    await bot.placeBlock(reference, face)
    report('place-complete', { position: target, name, block: bot.blockAt(target)?.name, inventory: inventory() })
    return
  }
  if (command === 'quit') {
    bot.quit('local BDS smoke probe completed')
    return
  }
  throw new Error('Commands: inspect x y z [radius], chat text, inventory, mine x y z, place x y z item, quit')
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  if (!ready) return report('command-error', { message: 'Wait for ready event first' })
  executeLine(line).catch(err => report('command-error', { message: err.message, stack: err.stack }))
})
bot.on('end', reason => {
  if (closed) return
  closed = true
  report('end', { reason })
  process.exit(0)
})
setTimeout(() => {
  if (!closed) {
    report('timeout', { ready, walking })
    bot.quit('local BDS smoke probe timed out')
  }
}, 300000).unref()
