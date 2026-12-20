// Offline: node tests/js/tile-layout.mjs [screenshot-directory]
// Requires a built Desktop checkout (HERMES_DESKTOP) and Chrome (CHROME).
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const desktop = process.env.HERMES_DESKTOP || join(homedir(), '.hermes/hermes-agent/apps/desktop')
const require = createRequire(join(desktop, 'package.json'))
const { chromium } = require('@playwright/test')
const assets = join(desktop, 'dist/assets')
const output = process.argv[2]
if (output) mkdirSync(output, { recursive: true })
const bundle = await require('esbuild').build({
  plugins: [{ name: 'react-sdk-stubs', setup(build) {
    build.onResolve({ filter: /runtime\.mjs$/ }, () => ({ path: 'hooks', namespace: 'fixture' }))
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
      contents: `export { useState, useEffect } from 'react'; export { jsx } from 'react/jsx-runtime'`, resolveDir: desktop,
    }))
  } }],
  absWorkingDir: fileURLToPath(new URL('../../', import.meta.url)),
  nodePaths: [join(desktop, 'node_modules')],
  bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: fileURLToPath(new URL('../../', import.meta.url)), contents: `
    import { createRoot } from 'react-dom/client'
    import picker from './catalog/desktop/plugin.js'
    const models = ['one', 'two'].map(name => ({ id: 'test/' + name, name, provider: 'test', context_length: 1000 }))
    picker.register({
      registerMany(items) { createRoot(document.querySelector('#mount')).render(items.find(i => i.id === 'page').render()) },
      async rest(path) {
        switch (path.split('?')[0]) {
          case '/catalog': return { models, providers: ['test'], modalities: [] }
          case '/models': return { models: [] }
          case '/credits': return { remaining: 12345678.90 }
          case '/blog': return { posts: [{ link: 'new' }] }
          default: return {}
        }
      }
    })` },
  alias: { '@hermes/plugin-sdk': './tests/js/stubs/plugin-sdk.mjs' },
})
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  const html = `<!doctype html><html data-shell="portal"><meta charset="utf-8"><body>
    <div data-tree-group="test" data-window-top data-window-end class="relative flex flex-col overflow-hidden" style="height:800px">
      <div class="portal-simple-panel-toggle-wrap"><button class="portal-simple-panel-toggle">◫</button></div>
      <div class="relative flex-1 min-h-0"><div id="mount" data-route-tile class="h-full min-h-0 w-full"></div></div>
      <div id="caption" style="position:absolute;top:0;right:0;z-index:100;background:#aaa">
        <button class="flex-1">◫</button><button class="flex-1">⋯</button>
        <button class="flex-1">−</button><button class="flex-1">□</button><button class="flex-1">×</button>
      </div>
    </div></body></html>`
  await page.route('**/*', route => route.request().isNavigationRequest() ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort())
  await page.goto('https://fixture.invalid/')
  for (const prefix of ['entry-', 'main-']) {
    const css = readdirSync(assets).filter(f => f.startsWith(prefix) && f.endsWith('.css'))
    assert.equal(css.length, 1)
    await page.addStyleTag({ path: join(assets, css[0]) })
  }
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  const compare = page.locator('[title="Add to compare"]')
  await compare.first().waitFor({ timeout: 4000 })
  const header = page.locator('#mount > div > div').first()
  const failures = []
  let cases = 0
  for (const state of ['picker', 'compare', 'open', 'analytics', 'news', 'changelog']) {
    if (state === 'compare') for (let i = 0; i < 2; i++) await compare.first().evaluate(el => el.click())
    if (state === 'open') {
      await header.getByText(/Compare/).click()
      await page.getByText('Comparing 2 Models').waitFor()
    }
    const tab = ['analytics', 'news', 'changelog'].includes(state)
    if (tab) await header.getByText(new RegExp(state, 'i')).click()
    await header.getByText(tab ? /← Picker/ : state === 'picker' ? /Changelog/ : /Compare \(2\)/).waitFor({ timeout: 3000 })
    for (const [width, zoom, mode] of [
      [1100, 1, 'absent'], [352, 1, 'absent'], [352, 1, 'zero'], [1920, 1, 'zero'], [900, 0.8, 'large'],
      [320, 1, 'mobile'], [390, 1.25, 'mobile'], [352, 1, 'caption'], [480, 1.5, 'caption'],
      [640, 1, 'simple'], [768, 1.25, 'native'], [1100, 1, 'caption'], [1200, 1, 'plain'],
    ]) {
      await page.setViewportSize({ width: mode === 'mobile' ? width : Math.max(width, 1440), height: 900 })
      const result = await header.evaluate((el, { width, zoom, mode, state }) => {
        const root = document.documentElement
        root.style.zoom = zoom
        const group = document.querySelector('[data-tree-group]')
        group.style.width = `${width / zoom}px`
        const caption = !['mobile', 'plain'].includes(mode)
        root.toggleAttribute('data-window-controls-end', caption)
        const alternate = ['zero', 'absent', 'large'].includes(mode)
        document.querySelector('#mount').toggleAttribute('data-route-tile', !alternate)
        const unstyled = mode === 'absent' && width === 352 ? [el.parentElement, el, ...el.querySelectorAll('[class]')] : []
        const classes = unstyled.map(node => node.className)
        for (const node of unstyled) node.className = ''
        root.style.setProperty('--window-controls-right', mode === 'absent' ? 'initial' : mode === 'large' ? '300px' : alternate || !caption ? '0px' : '144px')
        root.style.setProperty('--window-native-top', mode === 'absent' ? 'initial' : mode === 'large' ? '72px' : alternate || !caption ? '0px' : '36px')
        if (mode === 'zero' && width === 352) root.style.setProperty('--window-native-top', '0')
        // Independent overlay: include adjacent tile actions even with no host hints.
        const overlay = document.querySelector('#caption')
        Object.assign(overlay.style, { display: caption ? 'flex' : 'none',
          // Simple mode supplies its own adjacent panel toggle beside native buttons.
          width: mode === 'simple' ? '144px' : mode === 'large' ? '416px' : '260px',
          height: mode === 'large' ? '72px' : '52px' })
        window.toggleWrap ??= document.querySelector('.portal-simple-panel-toggle-wrap')
        if (mode === 'simple') group.prepend(window.toggleWrap)
        else window.toggleWrap.remove()
        const buttons = [...el.querySelectorAll('button')]
        // Stress an unbroken translated action, then restore it for the next size.
        const last = buttons.at(-1)
        if (width === 390) {
          last.dataset.original = last.textContent
          last.textContent += 'LongActionLabel'.repeat(3)
        }
        const problems = []
        if (buttons.length !== ({ picker: 5, compare: 6, open: 6 }[state] ?? 1)) problems.push('missing action')
        const bounds = el.getBoundingClientRect()
        const pane = group.getBoundingClientRect()
        if (bounds.left < pane.left || bounds.right > pane.right + 1 || bounds.bottom > pane.bottom) problems.push('header outside pane')
        const zone = overlay.getBoundingClientRect()
        let previous
        if (!['OpenRouter Picker', 'Balance:', 'selected'].every(label => el.textContent.includes(label))) problems.push('missing info')
        const items = [...el.querySelectorAll('button, span:not(span span)'),
          ...document.querySelectorAll('#caption button, .portal-simple-panel-toggle')]
        const seen = []
        for (const n of items) {
          const r = n.getBoundingClientRect()
          const label = n.ariaLabel || n.textContent
          if (!el.contains(n) && !r.width) continue
          if (el.contains(n)) {
            if (r.right > Math.min(pane.right - 260 * zoom, caption ? zone.left : Infinity) &&
                r.top < Math.max(pane.top + 52 * zoom, zone.bottom)) problems.push('unsafe ' + label)
            const sameRow = previous && r.top < previous.bottom && previous.top < r.bottom
            const gap = (r.left - (sameRow ? previous.right : pane.left)) / zoom
            if (gap < -1 || gap > (sameRow ? 10 : 16)) problems.push('not left packed ' + label + ': ' + gap)
            if (r.top < bounds.top || n.scrollHeight > n.clientHeight + 1) problems.push('vertical clip ' + label)
            previous = r
          }
          if (el.contains(n) && (!r.width || !r.height || r.left < bounds.left || r.right > bounds.right || r.bottom > bounds.bottom || n.scrollWidth > n.clientWidth + 1)) problems.push('clipped ' + label)
          if (n.tagName === 'BUTTON' && !n.contains(document.elementFromPoint(r.left + r.width/2, r.top + r.height/2))) problems.push('blocked ' + label)
          for (const [other, b, node] of seen) if (!node.contains(n) && r.left < b.right && b.left < r.right && r.top < b.bottom && b.top < r.bottom) problems.push(other + ' overlaps ' + label)
          seen.push([label, r, n])
        }
        unstyled.forEach((node, i) => { node.className = classes[i] })
        return { height: Math.ceil(bounds.bottom), problems }
      }, { width, zoom, mode, state })
      cases++
      const id = `${state}-${width}-${zoom}-${mode}`
      if (result.problems.length) failures.push([id, result.problems])
      console.log(id, result.height, result.problems.join('; ') || 'OK')
      if (output && state === 'compare') await page.screenshot({ path: join(output, id + '.png'), clip: { x:0, y:0, width, height:result.height + 50 } })
      if (width === 390) await header.locator('[data-original]').evaluate(button => {
        button.textContent = button.dataset.original
        delete button.dataset.original
      })
    }
    if (state === 'open') await page.getByText('✕ Close').click()
    if (tab) await header.getByText(/← Picker/).click()
  }
  console.log(`${failures.length}/${cases} failed`)
  assert.deepEqual(errors, [])
  assert.equal(failures.length, 0)
} finally { await browser.close() }
