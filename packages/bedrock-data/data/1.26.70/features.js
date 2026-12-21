'use strict'

/**
 * Feature values observed on the 2259 wire. It keeps the action hand field and replaces
 * 1.26.60 craft_reserved with craft_disc_press in item stack requests.
 */
module.exports = {
  actionPacketsHaveHand: true,
  stackRequestHasCraftDiscPress: true
}
