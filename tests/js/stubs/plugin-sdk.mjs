/**
 * Stub for '@hermes/plugin-sdk': only what catalog/desktop/plugin.js imports.
 * Components render as plain host elements so the behavior harness can find and
 * click them like any other node. queryClient.invalidateQueries is recorded so
 * tests can prove the accepted live composer invalidation still happens.
 */
import { jsx, useState, useEffect } from '../runtime.mjs'

function atom(current) {
  const listeners = new Set()
  return {
    get: () => current,
    set(value) { current = value; for (const fn of listeners) fn(value) },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
}

const focusedSessionOwner = atom({ connectionId: 'A', profile: 'default' })
const profile = atom('default')
profile.subscribe(value => focusedSessionOwner.set({ ...focusedSessionOwner.get(), profile: value }))

export function useValue(atom) {
  const [value, set] = useState(atom.get())
  useEffect(() => atom.subscribe(set), [atom])
  return value
}

export const composerInvalidations = []

export function cn(...args) {
  return args.filter(Boolean).join(' ')
}

export const host = {
  state: { profile, focusedSessionOwner, connectionId: atom('A'), gatewayProfile: atom('default') },
  navigations: [],
  navigate(path) { host.navigations.push(path) },
}

export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar-nav'
export const PALETTE_AREA = 'palette'

export function Checkbox(props) {
  return jsx('checkbox-mock', props)
}
export function Select(props) {
  return jsx('select-mock', props)
}
export function SelectContent(props) {
  return jsx('select-content-mock', props)
}
export function SelectItem(props) {
  return jsx('select-item-mock', props)
}
export function SelectTrigger(props) {
  return jsx('select-trigger-mock', props)
}
export function SelectValue(props) {
  return jsx('select-value-mock', props)
}

export const queryClient = {
  invalidateQueries(args) {
    composerInvalidations.push(args)
  },
}
