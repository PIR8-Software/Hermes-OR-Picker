/**
 * F11 — UI race and error-surface behavior tests against the SHIPPED
 * catalog/desktop/plugin.js (real component handlers, mock host API with
 * controlled deferred promises). Synthetic data only.
 *
 * Contract under test:
 *  - rapid duplicate taps on one row produce ONE request (per-id pending);
 *  - concurrent toggles on different rows both proceed;
 *  - a toggle handler snapshotted before a state change decides add-vs-remove
 *    from CURRENT state (no stale closure re-add);
 *  - failed add/remove surface the actual failed request; pending clears
 *    (no stuck pending after failure or unmount);
 *  - file dialog + intervening user selection: import consults current
 *    authoritative + pending state, not the dialog-open snapshot;
 *  - stale (out-of-order) fetch responses cannot clobber newer state;
 *  - ChangelogView distinguishes failure / retry / genuine no-changes;
 *  - accepted live composer invalidation is preserved;
 *  - component cleanup: no state updates after unmount.
 */
import './register.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MockStore, storeWith, mountPicker, flush, findByAria, findAll, textOf, click, buttonByText,
} from './harness.mjs'
import { composerInvalidations, host } from './stubs/plugin-sdk.mjs'

const ROW = { name: 'Row', provider: 'pco', prompt_price: 1, completion_price: 1, context_length: 1000 }

function rowBox(tree, id) {
  return findAll(tree, n => n.type === 'checkbox-mock').find(b => textOf(b.parent).includes(id))
}

function errorBanner(tree) {
  const node = findAll(tree, n => n.type === 'div' && textOf(n).startsWith('⚠'))[0]
  return node ? textOf(node) : ''
}

/** Hold the first matching call; later calls run the real handler. */
function holdFirst(store, method, path, match) {
  const held = []
  const orig = store._handle.bind(store)
  store._handle = (m, p, b) => {
    if (m === method && p === path && match(b) && held.length === 0) {
      return new Promise(res => held.push(() => res(orig(m, p, b))))
    }
    return orig(m, p, b)
  }
  return held
}

// ── duplicate toggles / rapid clicks ─────────────────────────────────────

test('F11: rapid double-tap on one row issues ONE request and no spurious error', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'x/one', ...ROW }]
  const held = holdFirst(store, 'POST', '/models', b => b.id === 'x/one')
  const h = await mountPicker(store)
  await flush()
  const box = rowBox(h.tree, 'x/one')
  assert.ok(box)

  const p1 = box.props.onCheckedChange()
  const p2 = box.props.onCheckedChange() // rapid second tap while first in flight
  await flush()
  assert.equal(store.callsTo('POST', '/models').length, 1,
    'second tap while pending must not issue another request')
  assert.equal(errorBanner(h.tree), '', 'no spurious already-in-list banner')
  assert.equal(rowBox(h.tree, 'x/one').props.disabled, true,
    'honest pending state: row disabled while request in flight')

  held[0]()
  await p1
  await p2
  await flush()
  assert.equal(rowBox(h.tree, 'x/one').props.disabled, false, 'pending cleared after completion')
  assert.equal(store.entries.length, 1)
  assert.ok(textOf(h.tree).includes('1 selected'))
})

test('F11: a stale toggle handler decides from current state (no duplicate add re-add)', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'y/one', ...ROW }]
  const h = await mountPicker(store)
  await flush()
  const staleHandler = rowBox(h.tree, 'y/one').props.onCheckedChange

  await staleHandler() // add completes; component re-renders
  await flush()
  const adds = store.callsTo('POST', '/models').length
  const removes = store.callsTo('POST', '/remove').length

  await staleHandler() // rapid action using the snapshotted closure
  await flush()
  assert.equal(store.callsTo('POST', '/remove').length, removes + 1,
    'snapshotted handler must toggle OFF from current state')
  assert.equal(store.callsTo('POST', '/models').length, adds,
    'snapshotted handler must not re-add')
  assert.equal(errorBanner(h.tree), '')
  assert.equal(store.entries.length, 0)
})

test('F11: concurrent toggles on different rows both proceed', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'a/one', ...ROW }, { id: 'b/two', ...ROW }]
  const heldA = holdFirst(store, 'POST', '/models', b => b.id === 'a/one')
  const heldB = holdFirst(store, 'POST', '/models', b => b.id === 'b/two')
  const h = await mountPicker(store)
  await flush()
  const pA = rowBox(h.tree, 'a/one').props.onCheckedChange()
  const pB = rowBox(h.tree, 'b/two').props.onCheckedChange()
  await flush()
  assert.equal(store.callsTo('POST', '/models').length, 2, 'different rows are not serialized')
  heldA[0](); heldB[0]()
  await pA
  await pB
  await flush()
  assert.deepEqual(store.entries.map(e => e.id).sort(), ['a/one', 'b/two'])
  assert.ok(textOf(h.tree).includes('2 selected'))
})

// ── failure surfaces / pending hygiene ───────────────────────────────────

test('F11: failed add surfaces the actual failed request and clears pending', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'f/one', ...ROW }]
  store.intercept('POST', '/models', () => ({ error: 'quota exceeded' }),
    c => c.body && c.body.id === 'f/one')
  const h = await mountPicker(store)
  await flush()
  await rowBox(h.tree, 'f/one').props.onCheckedChange()
  await flush()
  const banner = errorBanner(h.tree)
  assert.ok(banner.includes('quota exceeded'), `actual error surfaced: ${banner}`)
  assert.ok(!rowBox(h.tree, 'f/one').props.disabled, 'pending cleared after failure')

  // retry works immediately — pending must not be stuck
  const before = store.callsTo('POST', '/models').length
  await rowBox(h.tree, 'f/one').props.onCheckedChange()
  await flush()
  assert.equal(store.callsTo('POST', '/models').length, before + 1, 'retry issues a new request')
  assert.equal(store.entries.length, 1)
})

test('F11: failed remove surfaces the actual failed request and keeps selection', async () => {
  const store = storeWith([{ id: 'r/one', description: 'R' }])
  store.catalog = [{ id: 'r/one', ...ROW }]
  store.intercept('POST', '/remove', () => ({ error: 'write lock timeout' }))
  const h = await mountPicker(store)
  await flush()
  await rowBox(h.tree, 'r/one').props.onCheckedChange()
  await flush()
  const banner = errorBanner(h.tree)
  assert.ok(banner.includes('write lock timeout'), `actual error surfaced: ${banner}`)
  assert.deepEqual(store.entries.map(e => e.id), ['r/one'], 'failed remove changes nothing')
  assert.ok(textOf(h.tree).includes('1 selected'), 'selection state unchanged on failure')
})

test('F11: accepted live composer invalidation still happens on add', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'c/one', ...ROW }]
  const h = await mountPicker(store)
  await flush()
  await rowBox(h.tree, 'c/one').props.onCheckedChange()
  await flush()
  assert.ok(composerInvalidations.some(a => a && a.queryKey && a.queryKey[0] === 'model-options'),
    'queryClient.invalidateQueries({queryKey:[model-options]}) preserved')
})

test('only acknowledged saves refresh composer and Settings once per batch', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'c/one', ...ROW }]
  const h = await mountPicker(store)
  await flush()
  const both = [{ queryKey: ['model-options'] }, { queryKey: ['agent-model-options'] }]
  for (const path of ['/models', '/remove']) {
    store.intercept('POST', path, () => ({ error: 'not saved' }))
    for (const expected of [[], both]) {
      await rowBox(h.tree, 'c/one').props.onCheckedChange()
      await flush()
      assert.deepEqual(composerInvalidations.splice(0), expected)
    }
  }
  store.intercept('POST', '/models', () => ({ error: 'not saved' }))
  await fireFile(await openImport(h), ['c/one'])
  assert.deepEqual(composerInvalidations, [])
  await fireFile(await openImport(h), ['c/one', 'c/two'])
  assert.deepEqual(composerInvalidations.splice(0), both)
  await fireFile(await openImport(h), ['c/one'])
  assert.deepEqual(composerInvalidations, [])
})

test('catalog failure retries without remount; invalid picks cannot erase valid rows', async () => {
  const store = storeWith([{ id: 'x/one' }])
  store.catalog = [{ id: 'x/one', ...ROW }]
  store.intercept('GET', '/catalog', () => ({ error: 'catalog unavailable' }))
  store.intercept('GET', '/models', () => ({ models: [{ id: 'x/one' }, {}, { id: 42 }] }))
  const h = await mountPicker(store)
  await flush()
  assert.match(textOf(h.tree), /catalog unavailable/)
  assert.match(textOf(h.tree), /1 selected/)
  await click(buttonByText(h.tree, 'Retry'))
  assert.ok(rowBox(h.tree, 'x/one').props.checked)
  assert.match(textOf(h.tree), /1 selected/)
  assert.doesNotMatch(textOf(h.tree), /catalog unavailable/)
  assert.equal(store.callsTo('GET', '/catalog').length, 2)
})

test('switching profile refreshes picks and cancels a stale import dialog', async () => {
  const store = storeWith([{ id: 'x/one' }])
  const h = await mountPicker(store)
  await flush()
  const dialog = await openImport(h)
  store.entries = []
  host.state.profile.set('secondary')
  await flush()
  await fireFile(dialog, ['x/two'])
  assert.equal(store.callsTo('POST', '/models').length, 0)
  assert.equal(store.callsTo('GET', '/models').length, 2)
  assert.match(textOf(h.tree), /0 selected/)
  h.root.unmount()
  host.state.profile.set('default')
})

const owner = connectionId => connectionId ? { connectionId, profile: 'default' } : null

for (const dest of ['A', 'B', null]) {
  test(`pending import follows REST owner A → ${dest}, not the ambient gateway`, async t => {
    const store = storeWith([])
    const h = await mountPicker(store)
    t.after(() => { h.root.unmount(); host.state.focusedSessionOwner.set(owner('A')) })
    await flush()
    const dialog = await openImport(h)
    host.state.focusedSessionOwner.set(owner(dest))
    await flush()
    await fireFile(dialog, ['x/two'])
    assert.equal(store.callsTo('POST', '/models').length, Number(dest === 'A'))
  })
}

test('a retained toggle checks the live REST owner before React cleanup', async t => {
  const store = new MockStore()
  store.catalog = [{ id: 'x/one', ...ROW }]
  const h = await mountPicker(store)
  t.after(() => { h.root.unmount(); host.state.focusedSessionOwner.set(owner('A')) })
  await flush()
  const toggle = rowBox(h.tree, 'x/one').props.onCheckedChange
  host.state.focusedSessionOwner.set(owner('B'))
  await toggle()
  assert.equal(store.callsTo('POST', '/models').length, 0)
})

test('analytics draft edits are local; Save requests only activity', async () => {
  const store = new MockStore()
  for (let i = 0; i < 5; i++) store.intercept('GET', '/analytics', () => ({}))
  const h = await mountPicker(store)
  await flush()
  await click(buttonByText(h.tree, 'Analytics'))
  await click(buttonByText(h.tree, 'Change Management Key'))
  const start = store.calls.length
  for (const value of ['a', 'ab', 'abc']) {
    findAll(h.tree, n => n.props?.type === 'password')[0].props.onChange({ target: { value } })
    await flush()
  }
  assert.equal(store.calls.length - start, 0)
  await click(buttonByText(h.tree, 'Save'))
  assert.deepEqual(store.calls.slice(start).map(c => c.path), ['/activity'])
})

test('analytics ignores legacy input, suspends on ambiguity and restores only the original REST owner', async t => {
  const store = new MockStore()
  const h = await mountPicker(store)
  const focus = host.state.focusedSessionOwner
  t.after(() => { h.root.unmount(); focus.set(owner('A')) })
  await flush()
  localStorage.setItem('or-picker-mgmt-key', 'legacy')
  localStorage.setItem('or-picker-mgmt-key:default', 'legacy-profile')
  const open = async () => {
    store.intercept('GET', '/analytics', () => ({}))
    await click(buttonByText(h.tree, 'Analytics'))
    return store.callsTo('POST', '/activity').at(-1).body.mgmt_key
  }
  assert.equal(await open(), '')
  await click(buttonByText(h.tree, 'Change Management Key'))
  findAll(h.tree, n => n.props?.type === 'password')[0].props.onChange({ target: { value: 'fixture' } })
  await flush()
  const save = buttonByText(h.tree, 'Save')
  await click(save)
  const count = store.calls.length
  for (const unresolved of [null, { connectionId: '', profile: 'default' }]) {
    focus.set(unresolved)
    await flush()
    await click(save)
    assert.equal(store.calls.length, count)
  }
  focus.set(owner('B'))
  await flush()
  assert.equal(await open(), '')
  focus.set(owner('A'))
  await flush()
  assert.equal(await open(), 'fixture')
})

test('a saved analytics input is not replayed in another profile', async () => {
  const store = new MockStore()
  const h = await mountPicker(store)
  await flush()
  for (const profile of ['default', 'secondary']) {
    host.state.profile.set(profile)
    await flush()
    store.intercept('GET', '/analytics', () => ({}))
    await click(buttonByText(h.tree, 'Analytics'))
    if (profile === 'default') {
      await click(buttonByText(h.tree, 'Change Management Key'))
      findAll(h.tree, n => n.props?.type === 'password')[0].props.onChange({ target: { value: 'fixture' } })
      await flush()
      await click(buttonByText(h.tree, 'Save'))
    }
  }
  h.root.unmount()
  host.state.profile.set('default')
  assert.equal(store.callsTo('POST', '/activity').at(-1).body.mgmt_key, '')
})

test('padded filter stays local and comparison follows refreshed catalog', async () => {
  const store = new MockStore()
  store.catalog = ['x/one', 'x/two'].map(id => ({ id, ...ROW }))
  const h = await mountPicker(store)
  await flush()
  const filter = value => findAll(h.tree, n => n.props?.placeholder === 'Filter models…')[0].props.onChange({ target: { value } })
  filter('  x/ONE ')
  await flush()
  assert.ok(rowBox(h.tree, 'x/one'))
  assert.equal(store.callsTo('GET', '/catalog').length, 1)
  filter('')
  await flush()
  for (const b of findAll(h.tree, n => n.props?.title === 'Add to compare')) await click(b)
  assert.ok(buttonByText(h.tree, 'Compare (2)'))
  store.catalog.pop()
  findAll(h.tree, n => n.type === 'select-mock')[0].props.onValueChange('pricing-low-to-high')
  await flush()
  assert.ok(!buttonByText(h.tree, 'Compare (2)'))
  assert.ok(rowBox(h.tree, 'x/one'))
})

test('Quick Test ignores duplicate submits, reports failure and retries offline', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'x/one', output_modalities: ['text'], ...ROW }]
  const h = await mountPicker(store)
  await flush()
  await click(findByAria(h.tree, 'Expand model details'))
  store.intercept('POST', '/test', () => ({ error: 'fixture outage' }))
  const run = buttonByText(h.tree, '▶').props.onClick
  await Promise.all([run(), run()])
  await flush()
  assert.equal(store.callsTo('POST', '/test').length, 1)
  assert.match(textOf(h.tree), /fixture outage/)
  store.intercept('POST', '/test', () => ({ response: 'fixture recovery' }))
  await click(buttonByText(h.tree, '▶'))
  assert.match(textOf(h.tree), /fixture recovery/)
})

// ── file dialog + intervening user selection ─────────────────────────────

async function openImport(h) {
  const btn = findByAria(h.tree, 'Import list')
  assert.ok(btn, 'import button exists')
  await btn.props.onClick({ stopPropagation() {}, preventDefault() {} })
  await flush()
  const input = h.dom.lastFileInput()
  assert.ok(input, 'import opens a file dialog')
  return input
}

function fireFile(input, payload) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return input.onchange({ target: { files: [{ text: async () => json }] } })
}

test('F11: import consults CURRENT state — id removed during dialog is re-added', async () => {
  const store = storeWith([{ id: 'a/one', description: 'A' }])
  store.catalog = [{ id: 'a/one', ...ROW }]
  const h = await mountPicker(store)
  await flush()
  const input = await openImport(h)

  // intervening user selection: remove a/one while the dialog is open
  await rowBox(h.tree, 'a/one').props.onCheckedChange()
  await flush()
  assert.equal(store.entries.length, 0)

  await fireFile(input, [{ id: 'a/one', description: 'A from file' }])
  assert.deepEqual(store.entries, [{ id: 'a/one', description: 'A from file' }],
    'import must consult current state, not the dialog-open snapshot')
  assert.ok(!errorBanner(h.tree).includes('already in list'))
})

test('F11: import consults CURRENT state — id added during dialog is not duplicated', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'b/one', ...ROW }]
  const h = await mountPicker(store)
  await flush()
  const input = await openImport(h)

  // intervening user selection: add b/one while the dialog is open
  await rowBox(h.tree, 'b/one').props.onCheckedChange()
  await flush()
  const addsAfterToggle = store.callsTo('POST', '/models').length

  await fireFile(input, [{ id: 'b/one', description: 'dup' }, { id: 'c/one', description: 'C' }])
  assert.equal(store.callsTo('POST', '/models').length, addsAfterToggle + 1,
    'no duplicate add for the just-toggled id')
  assert.deepEqual(store.entries.map(e => e.id).sort(), ['b/one', 'c/one'])
  assert.equal(errorBanner(h.tree), '', 'no already-in-list noise from stale snapshot')
})

// ── stale refresh ordering ───────────────────────────────────────────────

test('F11: stale curated refresh cannot clobber newer state (out-of-order fetches)', async () => {
  const store = new MockStore()
  const held = []
  const orig = store._handle.bind(store)
  store._handle = (m, p, b) => {
    if (m === 'GET' && p === '/models') {
      return new Promise(res => held.push(pl => res(pl)))
    }
    return orig(m, p, b)
  }
  const h = await mountPicker(store) // GET /models #1 (held)
  await flush()
  const input = await openImport(h)
  const done = fireFile(input, ['new/one']) // add + authoritative re-fetch GET #2 (held)
  await flush()
  const n = held.length
  assert.ok(n >= 2, `expected at least 2 curated fetches, got ${n}`)

  // resolve NEWEST first, then let the stale response land last
  for (let i = n - 1; i >= 0; i--) {
    held[i]({ models: [{ id: `seq/${i}`, description: `d${i}` }], count: 1 })
    await flush()
  }
  await done
  await flush()

  await findByAria(h.tree, 'Export list').props.onClick({ stopPropagation() {}, preventDefault() {} })
  const payload = JSON.parse(await h.dom.exportedText())
  assert.deepEqual(payload.map(e => e.id), [`seq/${n - 1}`],
    'the newest fetch wins; the stale response is discarded')
})

test('F11: stale catalog refresh cannot clobber newer rows (out-of-order fetches)', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'orig/model', ...ROW }]
  const held = []
  const orig = store._handle.bind(store)
  store._handle = (m, p, b) => {
    if (m === 'GET' && p.startsWith('/catalog')) {
      return new Promise(res => held.push(pl => res(pl)))
    }
    return orig(m, p, b)
  }
  const h = await mountPicker(store) // catalog fetch #1 (held)
  await flush()
  const sortSelect = findAll(h.tree, n => n.type === 'select-mock' && n.props.value === 'newest')[0]
  assert.ok(sortSelect, 'sort select rendered')
  sortSelect.props.onValueChange('most-popular') // fetch #2
  await flush()
  sortSelect.props.onValueChange('pricing-low-to-high') // fetch #3
  await flush()
  const n = held.length
  assert.equal(n, 3, `expected 3 catalog fetches, got ${n}`)

  for (let i = n - 1; i >= 0; i--) {
    held[i]({
      models: [{ id: `cat/${i}`, name: `C${i}`, provider: 'pco', prompt_price: 0, completion_price: 0, context_length: 1000 }],
      count: 1, providers: ['pco'], modalities: [],
    })
    await flush()
  }
  const t = textOf(h.tree)
  assert.ok(t.includes(`cat/${n - 1}`), 'newest catalog response rendered')
  assert.ok(!t.includes('cat/0'), 'stale catalog response discarded')
})

// ── changelog: failure / retry / no-changes distinction ──────────────────

async function openChangelog(h) {
  const btn = findAll(h.tree, n => n.type === 'button' && textOf(n).includes('Changelog'))[0]
  assert.ok(btn, 'changelog nav button exists')
  await btn.props.onClick({ stopPropagation() {}, preventDefault() {} })
  await flush()
}

test('F11: changelog fetch rejection shows the failure — not "No changes"', async () => {
  const store = new MockStore()
  store.intercept('GET', '/changelog', () => Promise.reject(new Error('gateway timeout')))
  const h = await mountPicker(store)
  await flush()
  await openChangelog(h)
  const t = textOf(h.tree)
  assert.ok(t.includes('gateway timeout'), `actual failure surfaced: ${t.slice(0, 300)}`)
  assert.ok(!t.includes('No changes since last check'), 'a failure must not masquerade as no-changes')
})

test('F11: changelog error-dict response shows the failure — not "No changes"', async () => {
  const store = new MockStore()
  store.intercept('GET', '/changelog', () => ({ error: 'changelog backend down' }))
  const h = await mountPicker(store)
  await flush()
  await openChangelog(h)
  const t = textOf(h.tree)
  assert.ok(t.includes('changelog backend down'), `actual failure surfaced: ${t.slice(0, 300)}`)
  assert.ok(!t.includes('No changes since last check'), 'an error response must not masquerade as no-changes')
})

test('F11: changelog retry re-fetches and then distinguishes no-changes from data', async () => {
  const store = new MockStore()
  store.intercept('GET', '/changelog', () => Promise.reject(new Error('boom')))
  const h = await mountPicker(store)
  await flush()
  await openChangelog(h)
  assert.ok(textOf(h.tree).includes('boom'))

  const retry = findAll(h.tree, n => n.type === 'button' && textOf(n).toLowerCase().includes('retry'))[0]
  assert.ok(retry, 'failure view offers a retry action')
  const fetches = store.callsTo('GET', '/changelog').length

  store.intercept('GET', '/changelog', () => ({
    total_added: 0, total_removed: 0, total_price_changed: 0,
    added: [], removed: [], price_changed: [], history: [], snapshot_size: 5,
  }))
  await retry.props.onClick({ stopPropagation() {}, preventDefault() {} })
  await flush()
  assert.equal(store.callsTo('GET', '/changelog').length, fetches + 1, 'retry re-fetches')
  const t = textOf(h.tree)
  assert.ok(t.includes('No changes since last check'), 'genuine empty success reads as no-changes')
  assert.ok(!t.includes('boom'), 'stale failure message cleared after successful retry')
})

test('F11: changelog success with data shows the changes', async () => {
  const store = new MockStore()
  store.intercept('GET', '/changelog', () => ({
    total_added: 1, total_removed: 0, total_price_changed: 0,
    added: [{ id: 'shiny/new', name: 'Shiny' }], removed: [], price_changed: [],
    history: [], snapshot_size: 12,
  }))
  const h = await mountPicker(store)
  await flush()
  await openChangelog(h)
  const t = textOf(h.tree)
  assert.ok(t.includes('shiny/new'), 'changes rendered')
  assert.ok(!t.includes('No changes since last check'))
})

// ── component cleanup ────────────────────────────────────────────────────

test('F11: unmount during in-flight toggle leaves no state updates / no stuck pending', async () => {
  const store = new MockStore()
  store.catalog = [{ id: 'u/one', ...ROW }]
  const held = holdFirst(store, 'POST', '/models', b => b.id === 'u/one')
  const h = await mountPicker(store)
  await flush()
  const p = rowBox(h.tree, 'u/one').props.onCheckedChange()
  await flush()
  h.root.unmount()
  held[0]() // response lands after unmount
  await p
  await flush()
  assert.deepEqual(h.violations, [], 'no setState after unmount')
})

test('F11: unmount during in-flight changelog fetch leaves no state updates', async () => {
  const store = new MockStore()
  const held = []
  const orig = store._handle.bind(store)
  store._handle = (m, p, b) => {
    if (m === 'GET' && p === '/changelog') {
      return new Promise(res => held.push(pl => res(pl)))
    }
    return orig(m, p, b)
  }
  const h = await mountPicker(store)
  await flush()
  await openChangelog(h)
  assert.equal(held.length, 1, 'changelog fetch issued')
  h.root.unmount()
  held[0]({ total_added: 0, total_removed: 0, total_price_changed: 0, added: [], removed: [], price_changed: [], history: [], snapshot_size: 0 })
  await flush()
  assert.deepEqual(h.violations, [], 'no setState after unmount')
})
