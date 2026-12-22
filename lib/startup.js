// nodebb-plugin-user-invitations
// Runs the startup tasks in one NodeBB process at a time. A slow process could otherwise work with
// a list it read before another one finished, and bring back invitations withdrawn since.

const crypto = require('node:crypto')

const winston = require.main.require('winston')

const db = require.main.require('./src/database')

const LOCK = 'invitation:startup-lock'
// The lock is renewed while the tasks run, and ends soon after a crash.
const LOCK_TTL = 30 * 1000
// How long to wait for another process before checking whether it is still running.
exports.MAX_WAIT = 5 * 60 * 1000
exports.RETRY = 500

exports.exclusive = async (fn) => {
  const id = crypto.randomUUID()
  let checkAt = Date.now() + exports.MAX_WAIT
  while (parseInt(await db.incrObjectField(LOCK, 'count'), 10) !== 1) {
    if (Date.now() > checkAt) {
      // A running process keeps renewing its lock. One without an end time was left by a process
      // that stopped right after taking it.
      if (await db.pttl(LOCK) > 0) {
        winston.warn('[user-invitations] Still waiting for the startup tasks of another NodeBB process.')
      } else {
        await db.delete(LOCK)
      }
      checkAt = Date.now() + exports.MAX_WAIT
    }
    await new Promise(resolve => setTimeout(resolve, exports.RETRY))
  }

  const renew = () => db.pexpireAt(LOCK, Date.now() + LOCK_TTL)
  await renew()
  await db.setObjectField(LOCK, 'owner', id)
  const timer = setInterval(() => {
    renew().catch(err => winston.warn(`[user-invitations] Could not renew the startup lock: ${err.message}`))
  }, LOCK_TTL / 3)
  try {
    return await fn()
  } finally {
    clearInterval(timer)
    // If this process stalled so long that the lock ended, another one may hold it now.
    if (await db.getObjectField(LOCK, 'owner') === id) await db.delete(LOCK)
  }
}
