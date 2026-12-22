// nodebb-plugin-user-invitations
// Rewards: a condition for accepted invitations, and a reward that gives invitations.

const plugins = require.main.require('./src/plugins')
const winston = require.main.require('winston')

const invites = require('./invites')

const conditionals = {
  greaterthan: ({ left, right }) => parseInt(left, 10) > parseInt(right, 10),
  greaterorequalthan: ({ left, right }) => parseInt(left, 10) >= parseInt(right, 10),
  lesserthan: ({ left, right }) => parseInt(left, 10) < parseInt(right, 10),
  lesserorequalthan: ({ left, right }) => parseInt(left, 10) <= parseInt(right, 10),
  // The number of invitations against the text typed in the reward.
  string: ({ left, right }) => String(left).trim() === String(right).trim()
}

// nodebb-rewards-essentials provides the same conditionals. Two handlers on one of these
// hooks break each other, so ours are only registered when that plugin is not active.
let ownConditionals = false

exports.init = async () => {
  ownConditionals = !await plugins.isActive('nodebb-rewards-essentials')
  if (!ownConditionals) return

  Object.keys(conditionals).forEach((name) => {
    plugins.hooks.register('nodebb-plugin-user-invitations', {
      hook: `filter:rewards.checkConditional:${name}`,
      method: async data => conditionals[name](data)
    })
  })
}

// Hook: filter:rewards.conditionals
exports.getConditionals = async (list) => {
  if (!ownConditionals) return list

  return list.concat([
    { name: '>', conditional: 'greaterthan' },
    { name: '>=', conditional: 'greaterorequalthan' },
    { name: '<', conditional: 'lesserthan' },
    { name: '<=', conditional: 'lesserorequalthan' },
    { name: 'string:', conditional: 'string' }
  ])
}

// Hook: filter:rewards.conditions
exports.getConditions = async list => list.concat([
  { name: 'Accepted Invitations', condition: 'invite/accepted-invitations' }
])

// Hook: filter:rewards.rewards
exports.getRewards = async list => list.concat([{
  rid: 'invite/give-invitations',
  name: 'Give Invitations',
  inputs: [{ type: 'text', name: 'numInvitations', label: 'Invitations:' }]
}])

// Hook: action:rewards.award:invite/give-invitations
exports.giveInvitations = async ({ uid, reward }) => {
  const amount = parseInt(reward && reward.numInvitations, 10)
  if (!uid || !(amount > 0)) return winston.warn('[user-invitations] Invalid "Give Invitations" reward.')

  await invites.incMax(uid, amount)
}
