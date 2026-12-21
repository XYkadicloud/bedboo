'use strict'

/** Choose a safe food that fills the current hunger deficit while preserving higher-value food when possible. */
function chooseFood (bot, { target = 20, urgent = false, banned = [] } = {}) {
  const table = bot.registry?.foodsByName ?? {}
  const bannedNames = new Set([
    'rotten_flesh',
    'pufferfish',
    'chorus_fruit',
    'poisonous_potato',
    'spider_eye',
    'chicken',
    'golden_apple',
    'enchanted_golden_apple',
    'suspicious_stew',
    ...banned
  ])
  const need = Math.max(1, Math.min(20, target - (Number(bot.food) || 0)))
  const items = bot.inventory?.items?.() ?? []
  const choices = []
  for (const item of items) {
    const data = table[item.name]
    if (!data || bannedNames.has(item.name) || item.count < 1) continue
    const points = Number(data.foodPoints)
    const saturation = Number(data.saturation)
    if (!Number.isFinite(points) || points <= 0) continue
    const fills = points >= need
    choices.push({
      item,
      points,
      saturation: Number.isFinite(saturation) ? saturation : 0,
      tier: fills ? 0 : 1,
      overshoot: fills ? points - need : 0
    })
  }
  choices.sort((a, b) => {
    if (urgent && a.saturation !== b.saturation) return b.saturation - a.saturation
    if (a.tier !== b.tier) return a.tier - b.tier
    if (a.tier === 0 && a.overshoot !== b.overshoot) return a.overshoot - b.overshoot
    if (a.tier === 1 && a.points !== b.points) return b.points - a.points
    if (urgent && a.saturation !== b.saturation) return b.saturation - a.saturation
    return b.saturation - a.saturation || b.points - a.points || a.item.name.localeCompare(b.item.name)
  })
  return choices[0]?.item ?? null
}

function installFoodPolicy (bot, { urgentHealth = 8 } = {}) {
  const autoEat = bot.autoEat
  if (!autoEat || typeof autoEat.eat !== 'function' || autoEat.__bedbooFoodPolicy) return false
  const eat = autoEat.eat.bind(autoEat)
  autoEat.eat = (options = {}) => {
    if (options.food !== undefined || Number(bot.food) >= 20) return eat(options)
    const selected = chooseFood(bot, { urgent: Number(bot.health) < urgentHealth })
    return eat(selected ? { ...options, food: selected } : options)
  }
  Object.defineProperty(autoEat, '__bedbooFoodPolicy', { value: true })
  return true
}

module.exports = { chooseFood, installFoodPolicy }
