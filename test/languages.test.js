// public/language: the language files (#91).

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const LANGUAGES = path.join(ROOT, 'public', 'language')

const read = lang => JSON.parse(fs.readFileSync(path.join(LANGUAGES, lang, 'invite.json'), 'utf8'))

// Every text file the plugin's strings can be used from.
function sources (dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) return sources(file)
    return /\.(js|tpl)$/.test(entry.name) ? [fs.readFileSync(file, 'utf8')] : []
  })
}

test('every language file is valid and has no keys en-GB lacks', () => {
  const keys = Object.keys(read('en-GB'))
  for (const lang of fs.readdirSync(LANGUAGES)) {
    const extra = Object.keys(read(lang)).filter(key => !keys.includes(key))
    assert.deepEqual(extra, [], lang)
  }
})

test('en-US has every en-GB key', () => {
  const us = read('en-US')
  assert.deepEqual(Object.keys(read('en-GB')).filter(key => !(key in us)), [])
})

test('every en-GB key is used', () => {
  const text = sources(path.join(ROOT, 'lib')).concat(sources(path.join(ROOT, 'public'))).join('\n')
  // The expiry choices are used as invite:expiry-<seconds>.
  const unused = Object.keys(read('en-GB'))
    .filter(key => !key.startsWith('expiry-'))
    .filter(key => !text.includes(`invite:${key}`))
  assert.deepEqual(unused, [])
})
