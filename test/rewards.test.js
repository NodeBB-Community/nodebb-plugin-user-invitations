// lib/rewards.js

const { test } = require('node:test')
const assert = require('node:assert/strict')

const { loadReady } = require('./helpers/nodebb')

test('registers its own conditionals when nodebb-rewards-essentials is not active', async () => {
  const { lib, nodebb } = await loadReady()
  await lib.rewards.init()

  const names = (await lib.rewards.getConditionals([])).map(c => c.conditional)
  assert.deepEqual(names, ['greaterthan', 'greaterorequalthan', 'lesserthan', 'lesserorequalthan', 'string'])
  assert.deepEqual(
    nodebb.registeredHooks.map(h => h.hook),
    names.map(name => `filter:rewards.checkConditional:${name}`)
  )

  const check = name => nodebb.registeredHooks.find(h => h.hook.endsWith(`:${name}`)).method
  assert.equal(await check('greaterthan')({ left: '3', right: '2' }), true)
  assert.equal(await check('greaterthan')({ left: '2', right: '2' }), false)
  assert.equal(await check('greaterorequalthan')({ left: '2', right: '2' }), true)
  assert.equal(await check('lesserthan')({ left: '1', right: '2' }), true)
  assert.equal(await check('lesserorequalthan')({ left: '3', right: '2' }), false)
  assert.equal(await check('string')({ left: 'a', right: 'a' }), true)
})

test('leaves the conditionals to nodebb-rewards-essentials when it is active', async () => {
  const { lib, nodebb } = await loadReady({ activePlugins: ['nodebb-rewards-essentials'] })
  await lib.rewards.init()

  assert.deepEqual(nodebb.registeredHooks, [])
  assert.deepEqual(await lib.rewards.getConditionals(['theirs']), ['theirs'])
})

test('adds its condition and reward', async () => {
  const { lib } = await loadReady()
  assert.deepEqual((await lib.rewards.getConditions([])).map(c => c.condition), ['invite/accepted-invitations'])
  assert.deepEqual((await lib.rewards.getRewards([])).map(r => r.rid), ['invite/give-invitations'])
})

test('the Give Invitations reward raises the user\'s maximum', async () => {
  const { lib, nodebb } = await loadReady()
  nodebb.addUser(1)

  await lib.rewards.giveInvitations({ uid: 1, reward: { numInvitations: '3' } })
  assert.equal(await lib.invites.getMax(1), 13)

  await lib.rewards.giveInvitations({ uid: 1, reward: { numInvitations: '0' } })
  await lib.rewards.giveInvitations({ uid: 0, reward: { numInvitations: '3' } })
  assert.equal(await lib.invites.getMax(1), 13)
  assert.equal(nodebb.logs.warn.length, 2)
})
