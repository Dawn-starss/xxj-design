import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AI_APPEARANCE_DEFAULTS_VERSION,
  appearanceDirectionConstraints,
  appearanceNegativeTags,
  appearanceReviewHints,
  getAppearanceDefault,
  listAppearanceDefaults,
} from '../src/strategy/appearanceDefaults.ts'

test('the appearance catalogue is versioned and every entry carries a counter example', () => {
  assert.equal(AI_APPEARANCE_DEFAULTS_VERSION, 1)
  const entries = listAppearanceDefaults()
  assert.ok(entries.length >= 8)
  for (const entry of entries) {
    assert.equal(entry.status, 'active')
    assert.ok(entry.counterExample.trim().length > 0, entry.id + ' must carry a counter example')
    assert.ok(entry.negativeTags.length > 0, entry.id + ' must carry negative tags')
    assert.equal(entry.since, 1)
  }
  assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length)
  assert.equal(getAppearanceDefault('perfect-gradient-backdrop')?.label, '完美渐变背景')
  assert.equal(getAppearanceDefault('missing-entry'), undefined)
})

test('deprecated entries stay readable but are excluded from active guidance', () => {
  const active = listAppearanceDefaults()
  const all = listAppearanceDefaults({ includeDeprecated: true })
  assert.deepEqual(all, active, 'the initial catalogue has no deprecated entries yet')
})

test('direction constraints, negative tags and review hints derive from the catalogue', () => {
  const constraints = appearanceDirectionConstraints()
  assert.equal(constraints.length, listAppearanceDefaults().length)
  assert.ok(constraints.some((line) => line.includes('完美渐变背景')))
  const tags = appearanceNegativeTags()
  assert.ok(tags.includes('perfect gradient backdrop'))
  assert.equal(new Set(tags).size, tags.length, 'negative tags must be unique')
  const hints = appearanceReviewHints()
  assert.equal(hints.length, listAppearanceDefaults().length)
  assert.ok(hints.every((hint) => hint.code.startsWith('APPEARANCE_DEFAULT_')))
  assert.ok(hints.some((hint) => hint.message.includes('常见 AI 默认外观')))
})
