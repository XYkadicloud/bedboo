'use strict'

/**
 * `supportFeature` table for bedrock_1.26.51: an explicit Bedrock value for
 *   - every minecraft-data Bedrock feature (bedrock/common/features.json), equal to what minecraft-data
 *     computes for 1.26.51 (a unit test checks it), and
 *   - every Java feature name used by mineflayer 4.39.0 lib/ and examples/, its tests, the ecosystem plugins
 *     (pathfinder, pvp, collectblock, tool, armor-manager, auto-eat) and the prismarine-* modules that call
 *     `registry.supportFeature` (a unit test greps them and fails on any name missing here).
 *
 * How values were chosen:
 *   1. GAME / DATA FACTS (names, world shape, commands, entity identifiers, item/block scheme): the Bedrock
 *      truth, so reused code and ported tests take the Bedrock-correct branch (e.g. itemsAreNotBlocks,
 *      blockSchemeIsFlat, tallWorld, hasExecuteCommand, enderCrystalNameEndsInErNoCaps, fireworkNamePlural).
 *      Command facts were checked on BDS 1.26.51.1 (`/effect <target> <effect>` takes no namespace and has no
 *      `give`, `/replaceitem … slot.hotbar 1`, no `/item`, no `/data`, `/gamerule` without namespace,
 *      `noteblock`).
 *   2. JAVA PACKET LAYOUTS (which Java packet/field to read or write): false. On Bedrock those plugins are
 *      reimplemented on Bedrock packets, and false keeps a vendored Java code path from being taken by
 *      accident (e.g. stateIdUsed, blockPlaceHas*, dimensionIsA*, titleUses*, updatedParticlesPacket).
 *   Values that are not booleans keep the type minecraft-data uses for them (e.g. fishingBiteDelayMaxTicks).
 */

const fs = require('fs')
const path = require('path')

/** minecraft-data `bedrock/common/features.json`, values for 1.26.51 */
const BEDROCK = {
  blockHashes: true,
  compressorInPacketHeader: true,
  defaultTransportIsNethernet: true,
  explicitMaxDurability: true,
  itemRegistryPacket: true,
  itemSerializeUsesAuxValue: false,
  nbtNameForEnchant: 'ench',
  newLoginIdentityFields: true,
  newRecipeSchema: true,
  smallWorld: false,
  spawnEggsHaveSpawnedEntityInName: true,
  spawnEggsUseInternalIdInNbt: true,
  tallWorld: true,
  typeOfValueForEnchantLevel: 'short',
  usesBlockStates: true,
  usesPalettedChunks: true,
  whereDurabilityIsSerialized: 'Damage'
}

/** Java feature names → Bedrock value */
const JAVA = {
  // --- world, blocks, items (facts) -------------------------------------------------------------------
  tallWorld: true, // overworld -64..320 (flat world ground at y=-60)
  itemsAreNotBlocks: true, // separate item and block registries (grass_block, not grass)
  itemsAreAlsoBlocks: false,
  blockSchemeIsFlat: true, // flattened names: birch_log, birch_planks
  oneBlockForSeveralVariations: false,
  blockStateId: true, // Block.stateId is a state id (index into registry.blockStates)
  blockMetadata: false,
  doesntHaveChestType: true, // Bedrock chests have no `type` state; pairing lives in the block entity
  doesntHaveOffHandSlot: false, // Bedrock has an off-hand slot
  shieldSlot: true, // 46-slot Java-layout player window (slot 45 = off-hand)
  // prismarine-windows: false selects its legacy window table, whose player inventory has 46 slots
  // (shieldSlot). The 1.14+ branch it guards calls `registry.version['>=']('1.20.3')`, a Java version
  // comparison that throws a RangeError for bedrock_1.26.51. Bedrock windows are not Java protocol
  // windows anyway: bedboo registers every Bedrock container type itself (bot._bedrock.windows) and builds a
  // 46-slot Java-layout player inventory.
  'village&pillageInventoryWindows': false,
  // Only read inside prismarine-windows' 1.14+ branch (adds minecraft:smithing), which Bedrock never takes
  // (see above), so the value has no effect there; true records that Bedrock has the 1.16+ containers.
  netherUpdateInventoryWindows: true,
  mobSpawner: true, // the spawner block is `mob_spawner` on Bedrock (mineflayer examples/block_entity.js)
  spawner: false,
  noteBlockNameIsNoteBlock: false, // Bedrock block/item is `noteblock`
  hasElytraFlying: true,
  creativeSleepNearMobs: true, // creative players may sleep with monsters nearby
  furnaceNbtUsesSnakeCase: false, // furnace block entity NBT: CookTime, BurnTime (PascalCase)
  multiSidedSigns: true, // signs have a front and a back text (FrontText / BackText)
  // --- items (facts; prismarine-item reads these through registry.supportFeature) ---------------------
  itemsWithComponents: false, // Bedrock items carry NBT (`ench`, `Damage`), not Java data components
  enchantmentsComponentIsFlat: false,
  booksUseStoredEnchantments: false, // Bedrock enchanted books keep their enchantments in `ench`
  itemLoreIsAString: false, // display.Lore is a list of strings
  itemSerializationAllowsPresent: false,
  itemSerializationUsesBlockId: false,
  itemSerializationWillOnlyUsePresent: false,
  spawnEggsUseEntityTagInNbt: false, // spawn eggs are named after their entity (bat_spawn_egg)
  metadataIxOfItem: false, // no Java metadata index; dropped items come from add_item_entity
  // --- entity identifiers (facts) -----------------------------------------------------------------------
  entityNameUpperCaseNoUnderscore: false, // boat, armor_stand, zombie
  entityNameLowerCaseNoUnderscore: false,
  enderCrystalNameEndsInErNoCaps: true, // minecraft:ender_crystal
  enderCrystalNameNoCapsWithUnderscore: false,
  fireworkNamePlural: true, // entity minecraft:fireworks_rocket (the item is firework_rocket)
  fireworkNameSingular: false,
  fishingBobberCorrectlyNamed: false, // entity minecraft:fishing_hook
  fishingBiteDelayMaxTicks: 600, // same 100..600 tick wait window as Java (not measured on BDS)
  mcDataHasEntityMetadata: false, // minecraft-data has no Bedrock metadata keys (bedrock-protocol names them)
  // --- commands (facts, checked on BDS 1.26.51.1) -----------------------------------------------------------
  hasExecuteCommand: true, // `execute in overworld run teleport …` works
  hasItemCommand: false, // no /item; /replaceitem is used
  replaceItemSlotIsPrefixed: true, // /replaceitem … slot.container <n> / slot.hotbar <n> (slot index is its own argument)
  hasDataCommand: false, // no /data or /blockdata
  gameRuleUsesResourceLocation: false, // /gamerule doDaylightCycle (no namespace)
  effectAreNotPrefixed: true, // /effect <target> hunger … (no namespace; Bedrock has no `effect give`)
  effectAreMinecraftPrefixed: false,
  playsoundUsesResourceLocation: false, // /playsound note.harp
  setBlockUsesMetadataNumber: false, // /setblock … bed ["direction"=0] (no data values)
  indexesVillagerRecipes: false,
  // --- chat / UI -------------------------------------------------------------------------------------------
  lessCharsInChat: false, // 256-character chat chunks (below the Bedrock client limit)
  clientsideChatFormatting: false, // BDS sends formatted text / translation keys
  chatPacketsUseNbtComponents: false,
  chatCommandsQueuedToMainThread: false,
  tabCompleteHasAToolTip: true, // bot.tabComplete keeps the mineflayer ≥1.13 shape [{ match, tooltip }]
  tabCompleteHasNoToolTip: false,
  teamUsesChatComponents: false, // no teams on Bedrock
  teamUsesScoreboard: false,
  selectingTradeMovesItems: false, // Bedrock has no select_trade: the client moves the trade inputs itself
  // --- Java packet layouts: never taken on Bedrock (plugins are reimplemented on Bedrock packets) -----------
  actionIdUsed: false,
  armAnimationBeforeUse: false,
  attackUsesOwnPacket: false,
  blockPlaceHasHandAndFloatCursor: false,
  blockPlaceHasHandAndIntCursor: false,
  blockPlaceHasHeldItem: false,
  blockPlaceHasInsideBlock: false,
  chainedChatWithHashing: false, // (this and the next names: mineflayer internalTest.js, a fake Java server)
  consolidatedEntitySpawnPacket: false,
  positionPacketHasBitflags: false,
  signedChat: false, // Bedrock chat is not signed
  unifiedPlayerAndEntitySpawnPacket: false,
  useChatSessions: false,
  usesLoginPacket: false,
  clientUpdateBookIdWhenSign: false,
  customChannelIdentifier: false,
  customChannelMCPrefixed: false,
  dimensionDataInCodec: false,
  dimensionDataIsAvailable: false,
  dimensionIsAString: false,
  dimensionIsAWorld: false,
  dimensionIsAnInt: false,
  doublePosition: false,
  editBookIsPluginChannel: false,
  editBookPacketUsesNbt: false,
  entityActionUsesStringMapper: false,
  entityMetadataHasLong: false,
  fireworkMetadataOptVarInt8: false,
  fireworkMetadataOptVarInt9: false,
  fireworkMetadataVarInt7: false,
  fixedPointDelta: false,
  fixedPointDelta128: false,
  fixedPointPosition: false,
  hasConfigurationState: false,
  hasEditBookPacket: false, // Bedrock has book_edit, but not Java's edit_book item packet
  incrementedChatType: false,
  newLightingDataFormat: false, // Bedrock sends no light data
  newPlayerInputPacket: false,
  noAckOnCreateSetSlotPacket: false,
  playerInfoActionIsBitfield: false,
  positionUpdateSentEveryTick: true, // player_auth_input is sent every tick (CONTRIBUTING: input queue)
  quickMoveClickSendsEmptyItem: false,
  resourcePackUsesHash: false,
  resourcePackUsesUUID: false,
  respawnIsPayload: false,
  segmentedRegistryCodecData: false,
  sendStringifiedSignText: false,
  sendsPlayerLoadedPacket: false,
  setSlotAsTransaction: false,
  spawnPositionIsGlobal: false,
  spawnRespawnWorldDataField: false,
  stateIdUsed: false,
  teleportUsesOwnPacket: false,
  titleUsesLegacyPackets: false,
  titleUsesNewPackets: false,
  transactionPacketExists: false,
  updatedParticlesPacket: false,
  useItemWithBlockPlace: false,
  useItemWithOwnPacket: false,
  useMCItemName: false,
  useMCTrList: false,
  useMCTrSel: false,
  usesAdvCdm: false,
  usesAdvCmd: false,
  usesMultiblock3DChunkCoords: false,
  usesMultiblockSingleLong: false,
  usetraderlist: false
}

/**
 * Bedrock wire / server facts that differ between the supported families (bedboo's own names: neither minecraft-data
 * nor Java has them). The values here are the default version's; a family that differs overrides the name in
 * data/<version>/features.js.
 */
const PROTOCOL = {
  // 1.26.40 / 1.26.45 (protocols 2168 / 2169) write some optionals as double optionals (an extra outer presence bool in
  // player_auth_input, transaction actions, item_stack_response): bedboo lib/bedrock/presence.js
  optionalsHavePresenceFlag: false,
  // 1.26.60 (protocol 2225) added the hand ('main_hand' | 'off_hand', u8) to animate and to the item_use_on_entity
  // and item_release transactions (item_use has had it all along): bedboo lib/bedrock/transactions.js, entities plugin
  actionPacketsHaveHand: false,
  // 1.26.60 inserted craft_reserved (legacy id 18) before non_implemented and results_deprecated.
  // 1.26.70 replaces that wire action at id 16 with craft_disc_press (also legacy id 18). The following
  // non_implemented / results_deprecated actions still carry legacy ids 19 / 20 in both families.
  stackRequestHasCraftReserved: false,
  stackRequestHasCraftDiscPress: false
}
for (const name of Object.keys(PROTOCOL)) {
  if (name in BEDROCK || name in JAVA) throw new Error(`feature ${name}: a bedboo protocol feature must not reuse a minecraft-data or Java name`)
}
for (const name of Object.keys(JAVA)) {
  if (name in BEDROCK && BEDROCK[name] !== JAVA[name]) throw new Error(`feature ${name}: Java table disagrees with minecraft-data`)
}

/** Java feature name → Bedrock value (frozen); the 1.26.51 table and the base of every other version */
const FEATURES = Object.freeze({ ...BEDROCK, ...JAVA, ...PROTOCOL })
const BEDROCK_FEATURES = Object.freeze({ ...BEDROCK })

/**
 * Per-version tables. Every data version (data/<version>/) starts from the base table above; a version whose
 * server behaves differently lists only the differing names in `data/<version>/features.js`
 * (`module.exports = { featureName: value }`, a comment per name with the observed BDS behaviour). An override
 * of a minecraft-data Bedrock feature name changes that version's `bedrockFeaturesFor()` too.
 */
const { versions } = require('./install')
const tables = new Map()

function tablesFor (version) {
  const v = String(version).replace(/^(bedrock|pe)_/, '')
  if (!versions.includes(v)) throw new Error(`@bedboo/bedrock-data has no data for Bedrock ${version} (known: ${versions.join(', ')})`)
  if (!tables.has(v)) {
    const file = path.join(__dirname, 'data', v, 'features.js')
    const overrides = fs.existsSync(file) ? require(file) : {}
    for (const name of Object.keys(overrides)) {
      if (!Object.hasOwn(FEATURES, name)) throw new Error(`data/${v}/features.js: unknown feature ${name} (add it to features.js first)`)
    }
    const bedrock = {}
    for (const name of Object.keys(BEDROCK)) if (name in overrides) bedrock[name] = overrides[name]
    tables.set(v, {
      features: Object.keys(overrides).length ? Object.freeze({ ...FEATURES, ...overrides }) : FEATURES,
      bedrock: Object.keys(bedrock).length ? Object.freeze({ ...BEDROCK, ...bedrock }) : BEDROCK_FEATURES
    })
  }
  return tables.get(v)
}

/** Java feature name → Bedrock value for one data version ('1.26.51' or 'bedrock_1.26.51'); throws for a version without data */
const featuresFor = version => tablesFor(version).features
/** minecraft-data's own Bedrock feature names with their values for one data version */
const bedrockFeaturesFor = version => tablesFor(version).bedrock

module.exports = { FEATURES, BEDROCK_FEATURES, featuresFor, bedrockFeaturesFor }
