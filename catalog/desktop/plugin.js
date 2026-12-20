/**
 * OpenRouter Picker — full catalog browser with all model details.
 *
 * Shows every field the OpenRouter API returns: pricing, benchmarks,
 * context, modality, reasoning, capabilities, etc.
 */

import {
  cn, host,
  ROUTES_AREA, SIDEBAR_NAV_AREA, PALETTE_AREA,
  Checkbox,
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
  queryClient, useValue,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useState, useEffect, useCallback, useMemo, useRef } from 'react'

const ID = 'openrouter-picker'
const PAGE = '/openrouter-picker'

// ── import payload parsing (F-10) ────────────────────────────────────────────
// Accepted shapes: legacy bare-id array, [{id, description}] object array, or
// the documented providers.openrouter.models manifest. Malformed entries are
// rejected with per-entry reasons (never silently dropped); ids are validated
// the same way the backend validates them; dedupe is deterministic (first
// occurrence wins). Description semantics: a provided non-empty description is
// kept verbatim, otherwise the id is used (backend contract: desc or mid).
const VALID_ID = /^~?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.:/-]+$/

function isValidModelId(id) {
  return typeof id === 'string' && !id.includes('..') && !id.includes('//') && VALID_ID.test(id)
}

function parseImportPayload(text) {
  let raw
  try { raw = JSON.parse(text) } catch (e) {
    return { error: `not valid JSON: ${(e && e.message) || e}`, entries: [], rejected: [] }
  }
  let list = null
  if (Array.isArray(raw)) {
    list = raw
  } else if (raw && typeof raw === 'object' && raw.providers && raw.providers.openrouter &&
             Array.isArray(raw.providers.openrouter.models)) {
    list = raw.providers.openrouter.models
  }
  if (!list) {
    return {
      error: 'expected a JSON array of model ids, an array of {id, description} objects, or a providers.openrouter.models manifest',
      entries: [], rejected: [],
    }
  }
  const entries = []
  const rejected = []
  const seen = new Set()
  list.forEach((item, i) => {
    let id = null
    let description = null
    if (typeof item === 'string') {
      id = item.trim()
      description = id
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rawId = item.id
      if (typeof rawId !== 'string' || !rawId.trim()) {
        rejected.push(`entry ${i + 1}: missing id (${JSON.stringify(item)})`)
        return
      }
      id = rawId.trim()
      // description contract (F-10 lossless, review 2810): explicit strings
      // are preserved byte-for-byte (including empty and whitespace); an
      // omitted or null description keeps the legacy id fallback; any other
      // explicit type is malformed and rejected, never silently replaced.
      if (item.description !== undefined && item.description !== null &&
          typeof item.description !== 'string') {
        rejected.push(`entry ${i + 1}: ${id}: description must be a string (${JSON.stringify(item.description)})`)
        return
      }
      description = typeof item.description === 'string' ? item.description : id
    } else {
      rejected.push(`entry ${i + 1}: not a model id or {id, description} object (${JSON.stringify(item)})`)
      return
    }
    if (!isValidModelId(id)) {
      rejected.push(`entry ${i + 1}: invalid model id ${JSON.stringify(id)}`)
      return
    }
    if (seen.has(id)) return // deterministic dedupe: first occurrence wins
    seen.add(id)
    entries.push({ id, description })
  })
  return { entries, rejected, error: null }
}

async function api(ctx, method, path, body) {
  const opts = { method, timeoutMs: 30000 }
  if (body !== undefined) opts.body = body
  return ctx.rest(path, opts)
}

function refreshComposerPicker() {
  // Shared picks can change every profile's Settings and composer lists.
  for (const key of ['model-options', 'agent-model-options']) {
    try { Promise.resolve(queryClient.invalidateQueries({ queryKey: [key] })).catch(() => {}) } catch {}
  }
}

function UiSelect({ value, onChange, options, className }) {
  return jsxs(Select, {
    value,
    onValueChange: onChange,
    children: [
      jsx(SelectTrigger, {
        className: cn('h-8 min-w-0 flex-1 text-xs', className),
        children: jsx(SelectValue, {})
      }),
      jsx(SelectContent, {
        children: options.map(o => jsx(SelectItem, { value: o.value, children: o.label }, o.value))
      })
    ]
  })
}

const SORT_OPTIONS = [
  { value: 'newest', label: 'Newest' },
  { value: 'most-popular', label: 'Most Popular' },
  { value: 'pricing-low-to-high', label: 'Price ↑' },
  { value: 'pricing-high-to-low', label: 'Price ↓' },
  { value: 'context-high-to-low', label: 'Context ↓' },
  { value: 'throughput-high-to-low', label: 'Speed ↓' },
  { value: 'latency-low-to-high', label: 'Latency ↑' },
  { value: 'intelligence-high-to-low', label: 'Intelligence ↓' },
  { value: 'coding-high-to-low', label: 'Coding ↓' },
  { value: 'agentic-high-to-low', label: 'Agentic ↓' },
]

const MODALITY_OPTIONS = [
  { value: 'all', label: 'All modalities' },
  { value: 'text', label: 'Text' },
  { value: 'image', label: 'Image' },
  { value: 'text,image', label: 'Text + Image' },
  { value: 'text,audio', label: 'Text + Audio' },
]

const CONTEXT_OPTIONS = [
  { value: '0', label: 'Any context' },
  { value: '8192', label: '8K+' },
  { value: '32768', label: '32K+' },
  { value: '131072', label: '128K+' },
  { value: '262144', label: '256K+' },
  { value: '524288', label: '512K+' },
  { value: '1048576', label: '1M+' },
]

function formatCtx(ctx) {
  if (!ctx) return '—'
  if (ctx >= 1_000_000) return `${(ctx / 1_000_000).toFixed(1)}M`
  if (ctx >= 1024) return `${Math.round(ctx / 1024)}K`
  return String(ctx)
}

function formatPrice(p) {
  if (p === undefined || p === null) return null
  if (p === 0) return 'free'
  if (p < 0.01) return `$${p.toFixed(4)}`
  return `$${p.toFixed(2)}`
}

function Pill({ children, color, title }) {
  return jsx('span', {
    className: cn(
      'text-[10px] px-1.5 py-0.5 rounded font-medium',
      color === 'green' && 'bg-green-500/15 text-green-400',
      color === 'blue' && 'bg-blue-500/15 text-blue-400',
      color === 'yellow' && 'bg-yellow-500/15 text-yellow-400',
      color === 'red' && 'bg-red-500/15 text-red-400',
      color === 'purple' && 'bg-purple-500/15 text-purple-400',
      !color && 'bg-(--chrome-background-inset) text-(--ui-text-tertiary)',
    ),
    title,
    children
  })
}

function ScoreBar({ value, max = 100, label }) {
  if (value == null) return null
  const pct = Math.min(100, (value / max) * 100)
  const color = pct >= 70 ? 'bg-green-500' : pct >= 40 ? 'bg-yellow-500' : 'bg-red-500'
  return jsxs('div', {
    className: 'flex items-center gap-1',
    children: [
      jsx('span', { className: 'text-[10px] text-(--ui-text-quaternary) w-8 shrink-0', children: label }),
      jsx('div', {
        className: 'flex-1 h-1 rounded bg-(--chrome-background-inset) overflow-hidden',
        children: jsx('div', { className: `h-full rounded ${color}`, style: { width: `${pct}%` } })
      }),
      jsx('span', { className: 'text-[10px] text-(--ui-text-tertiary) w-6 text-right shrink-0', children: String(value) })
    ]
  })
}

function CostCalculator({ promptPrice, completionPrice }) {
  const [inputTokens, setInputTokens] = useState(1000)
  const [outputTokens, setOutputTokens] = useState(500)

  const cost = ((inputTokens * promptPrice) + (outputTokens * completionPrice)) / 1_000_000

  return jsxs('div', {
    className: 'pt-1 border-t border-(--ui-stroke-secondary)',
    children: [
      jsx('div', { className: 'text-(--ui-text-quaternary) mb-1', children: 'Cost Calculator' }),
      jsxs('div', {
        className: 'flex gap-2 items-center text-[11px]',
        children: [
          jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Input' }),
          jsx('input', {
            type: 'number',
            value: inputTokens,
            onChange: e => setInputTokens(Number(e.target.value) || 0),
            className: 'w-16 text-[11px] px-1 py-0.5 rounded border border-(--ui-stroke-secondary) bg-(--chrome-background) text-(--ui-text-primary) font-mono'
          }),
          jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Output' }),
          jsx('input', {
            type: 'number',
            value: outputTokens,
            onChange: e => setOutputTokens(Number(e.target.value) || 0),
            className: 'w-16 text-[11px] px-1 py-0.5 rounded border border-(--ui-stroke-secondary) bg-(--chrome-background) text-(--ui-text-primary) font-mono'
          }),
          jsx('span', {
            className: 'font-mono font-medium text-green-400',
            children: cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`
          }),
        ]
      }),
    ]
  })
}

function QuickTest({ modelId, ctx }) {
  const [prompt, setPrompt] = useState('Say hello in one sentence.')
  const [response, setResponse] = useState('')
  const [testing, setTesting] = useState(false)
  const inFlight = useRef(false)

  const runTest = useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    setTesting(true)
    setResponse('')
    try {
      const data = await api(ctx, 'POST', '/test', { model: modelId, prompt })
      if (data.response) {
        setResponse(data.response)
      } else if (data.error) {
        setResponse(`Error: ${data.error}`)
      }
    } catch (e) {
      setResponse(`Error: ${e.message}`)
    }
    inFlight.current = false
    setTesting(false)
  }, [ctx, modelId, prompt])

  return jsxs('div', {
    className: 'pt-1 border-t border-(--ui-stroke-secondary)',
    children: [
      jsx('div', { className: 'text-(--ui-text-quaternary) mb-1', children: 'Quick Test' }),
      jsxs('div', {
        className: 'flex gap-1',
        children: [
          jsx('input', {
            type: 'text',
            value: prompt,
            onChange: e => setPrompt(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter') runTest() },
            placeholder: 'Test prompt…',
            className: 'flex-1 text-[11px] px-2 py-1 rounded border border-(--ui-stroke-secondary) bg-(--chrome-background) text-(--ui-text-primary)',
            disabled: testing
          }),
          jsx('button', {
            className: 'text-[11px] px-2 py-1 rounded bg-(--ui-accent) text-white',
            onClick: runTest,
            disabled: testing,
            children: testing ? '⟳' : '▶'
          })
        ]
      }),
      response && jsx('div', {
        className: 'mt-1 text-[11px] text-(--ui-text-tertiary) p-2 rounded border border-(--ui-stroke-secondary) max-h-24 overflow-y-auto',
        children: response
      })
    ]
  })
}

function ModelDetails({ m, endpoints, onFilterChange, ctx }) {
  const pp = formatPrice(m.prompt_price)
  const cp = formatPrice(m.completion_price)
  const cacheR = formatPrice(m.cache_read_price)
  const cacheW = formatPrice(m.cache_write_price)
  const img = formatPrice(m.image_price)
  const audio = formatPrice(m.audio_price)
  const reasoning = formatPrice(m.reasoning_price)
  const ws = m.web_search_price

  return jsxs('div', {
    className: 'px-2 py-1.5 text-xs space-y-1 border-t border-(--ui-stroke-secondary)',
    children: [
      m.description && jsxs('div', {
        className: 'text-(--ui-text-tertiary) leading-relaxed',
        children: [
          m.description,
          jsx('a', {
            href: `https://openrouter.ai/${m.id}`,
            target: '_blank',
            rel: 'noopener noreferrer',
            className: 'ml-1 text-(--ui-accent, #60a5fa) hover:underline inline-flex items-center gap-0.5',
            children: 'View on OpenRouter ↗'
          })
        ]
      }),
      jsxs('div', {
        className: 'grid grid-cols-2 gap-x-3 gap-y-0.5',
        children: [
          jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Input /M' }),
          jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: pp || '—' }),
          jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Output /M' }),
          jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: cp || '—' }),
          cacheR && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Cache read /M' }),
          cacheR && jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: cacheR }),
          cacheW && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Cache write /M' }),
          cacheW && jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: cacheW }),
          img && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Image /M' }),
          img && jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: img }),
          audio && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Audio /M' }),
          audio && jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: audio }),
          reasoning && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Reasoning /M' }),
          reasoning && jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: reasoning }),
          ws && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Web search' }),
          ws && jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: `$${ws}` }),
        ]
      }),
      jsxs('div', {
        className: 'grid grid-cols-2 gap-x-3 gap-y-0.5 pt-1 border-t border-(--ui-stroke-secondary)',
        children: [
          jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Context' }),
          jsxs('div', {
            children: [
              jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: formatCtx(m.context_length) }),
              jsx('div', {
                className: 'mt-1 h-1.5 rounded overflow-hidden',
                style: { backgroundColor: 'rgba(255,255,255,0.1)' },
                children: jsx('div', {
                  className: 'h-full rounded',
                  style: { width: `${Math.min(100, (m.context_length / 2000000) * 100)}%`, backgroundColor: '#3b82f6' }
                })
              })
            ]
          }),
          m.max_completion_tokens && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Max output' }),
          m.max_completion_tokens && jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: formatCtx(m.max_completion_tokens) }),
          m.tokenizer && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Tokenizer' }),
          m.tokenizer && jsx('span', { className: 'text-(--ui-text-primary)', children: m.tokenizer }),
          m.created && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Added' }),
          m.created && jsx('span', { className: 'text-(--ui-text-primary)', children: m.created }),
          m.expiration_date && jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Expires' }),
          m.expiration_date && jsx('span', { className: 'text-yellow-400', children: m.expiration_date }),
        ]
      }),
      (m.intelligence_index != null || m.coding_index != null || m.agentic_index != null) && jsxs('div', {
        className: 'pt-1 border-t border-(--ui-stroke-secondary)',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) mb-0.5', children: 'Benchmarks' }),
          jsx(ScoreBar, { value: m.intelligence_index, label: 'Int' }),
          jsx(ScoreBar, { value: m.coding_index, label: 'Code' }),
          jsx(ScoreBar, { value: m.agentic_index, label: 'Agent' }),
        ]
      }),
      m.design_arena && m.design_arena.length > 0 && jsxs('div', {
        className: 'pt-1 border-t border-(--ui-stroke-secondary)',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) mb-0.5', children: 'Design Arena' }),
          ...m.design_arena.slice(0, 3).map((a, i) =>
            jsxs('div', {
              key: i,
              className: 'flex items-center gap-1 text-[10px]',
              children: [
                jsx('span', { className: 'text-(--ui-text-quaternary) w-16 truncate', children: a.category }),
                jsx('span', { className: 'text-(--ui-text-primary) font-mono', children: a.elo }),
                jsx('span', { className: 'text-(--ui-text-quaternary)', children: `#${a.rank}` }),
                jsx('span', { className: 'text-green-400', children: `${a.win_rate}%` }),
              ]
            }, i)
          )
        ]
      }),
      jsxs('div', {
        className: 'flex flex-wrap gap-1 pt-1 border-t border-(--ui-stroke-secondary)',
        children: [
          m.has_tools && jsx(Pill, { color: 'blue', children: 'tools' }),
          m.has_vision && jsx(Pill, { color: 'purple', children: 'vision' }),
          m.reasoning_enabled && jsx(Pill, { color: 'yellow', children: m.reasoning_mandatory ? 'reasoning (always)' : 'reasoning' }),
          m.is_moderated && jsx(Pill, { color: 'red', children: 'moderated' }),
          ...m.output_modalities.filter(o => o !== 'text').map(o =>
            jsx(Pill, { key: o, children: o }, o)
          ),
        ]
      }),
      m.supported_parameters && m.supported_parameters.length > 0 && jsx('div', {
        className: 'text-[11px] text-(--ui-text-quaternary)',
        children: `Params: ${m.supported_parameters.join(', ')}`
      }),
      // Cost calculator
      (m.prompt_price > 0 || m.completion_price > 0) && jsx(CostCalculator, { promptPrice: m.prompt_price, completionPrice: m.completion_price }),
      // Quick test
      jsx(QuickTest, { modelId: m.id, ctx }),
      // Batch variant note
      !m.variant && m.id && !m.id.endsWith(':batch') && jsx('div', {
        className: 'text-[10px] text-(--ui-text-quaternary) pt-1 border-t border-(--ui-stroke-secondary)',
        children: jsx('a', {
          href: '#',
          onClick: (e) => { e.preventDefault(); e.stopPropagation(); if (onFilterChange) onFilterChange(m.id + ':batch') },
          className: 'text-(--ui-accent, #60a5fa) hover:underline',
          children: `Search for ${m.id}:batch →`
        })
      }),
      // Provider health
      endpoints && endpoints.length > 0 && jsxs('div', {
        className: 'pt-1 border-t border-(--ui-stroke-secondary)',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) mb-1', children: 'Provider Health' }),
          ...endpoints.slice(0, 3).map((ep, i) => {
            const hasUptime = ep.uptime_last_30m != null
            const hasLatency = ep.latency_last_30m != null
            const hasThroughput = ep.throughput_last_30m != null
            if (!hasUptime && !hasLatency && !hasThroughput) return null
            return jsxs('div', {
              key: i,
              className: 'flex items-center gap-2 text-[10px] mb-0.5',
              children: [
                jsx('span', { className: 'text-(--ui-text-quaternary) w-20 truncate', children: ep.provider_name || 'Unknown' }),
                hasUptime && jsxs('span', {
                  className: 'flex items-center gap-1',
                  children: [
                    jsx('span', {
                      className: 'inline-block w-1.5 h-1.5 rounded-full',
                      style: { backgroundColor: ep.uptime_last_30m >= 99 ? '#4ade80' : ep.uptime_last_30m >= 95 ? '#facc15' : '#f87171' }
                    }),
                    jsx('span', { className: 'font-mono', children: `${ep.uptime_last_30m.toFixed(1)}%` }),
                  ]
                }),
                hasLatency && jsx('span', {
                  className: 'text-(--ui-text-quaternary)',
                  children: `${Math.round(ep.latency_last_30m)}ms`
                }),
                hasThroughput && jsx('span', {
                  className: 'text-(--ui-text-quaternary)',
                  children: `${Math.round(ep.throughput_last_30m)} t/s`
                }),
              ]
            })
          }).filter(Boolean)
        ]
      }),
      jsx('div', { className: 'border-t border-(--ui-stroke-secondary) mt-1' }),
    ]
  })
}

function CatalogRow({ model, isSelected, onToggle, isDefault, onFilterChange, isComparing, onCompareToggle, ctx, isPending }) {
  const [expanded, setExpanded] = useState(false)
  const [endpoints, setEndpoints] = useState(null)
  const m = model
  const twoWeeksAgo = Math.floor(Date.now() / 1000) - (14 * 24 * 60 * 60)
  const isNew = m.created_ts > twoWeeksAgo

  const loadEndpoints = useCallback(async () => {
    if (endpoints !== null) return
    try {
      // Backend proxy (F-10): ctx.rest only, never raw fetch
      const data = await api(ctx, 'GET', `/endpoints/${m.id}`)
      if (data && data.endpoints) {
        setEndpoints(data.endpoints)
      }
    } catch {}
  }, [m.id, endpoints, ctx])

  const handleExpand = useCallback(() => {
    if (!expanded) loadEndpoints()
    setExpanded(!expanded)
  }, [expanded, loadEndpoints])

  return jsxs('div', {
    className: cn(
      'rounded border transition-colors',
      isSelected
        ? 'border-(--ui-accent) bg-(--ui-accent-subtle, rgba(59,130,246,0.06))'
        : 'border-transparent hover:bg-(--chrome-action-hover)'
    ),
    children: [
      jsxs('div', {
        className: 'flex items-center gap-2 px-2 py-1.5 cursor-pointer',
        onClick: () => onToggle(m.id, m.name),
        children: [
          jsx(Checkbox, {
            checked: isSelected,
            disabled: !!isPending,
            className: 'shrink-0',
            onClick: (e) => e.stopPropagation(),
            onCheckedChange: () => onToggle(m.id, m.name),
          }),
          jsxs('div', {
            className: 'flex-1 min-w-0',
            children: [
              jsxs('div', {
                className: 'flex items-center gap-1.5',
                children: [
                  jsx('span', {
                    className: 'text-[13px] font-mono text-(--ui-text-primary) truncate',
                    title: m.id,
                    children: m.id
                  }),
                  isNew && jsx('span', {
                    className: 'text-[9px] px-1 py-0 rounded font-medium',
                    style: { backgroundColor: 'rgba(34, 197, 94, 0.2)', color: '#4ade80' },
                    children: 'NEW'
                  }),
                  isDefault && jsx(Pill, { color: 'blue', title: 'Already in Hermes default OpenRouter list', children: 'DEFAULT' }),
                  m.variant === 'free' && jsx(Pill, { color: 'green', title: 'Free tier', children: 'FREE' }),
                  m.variant === 'batch' && jsx(Pill, { color: 'blue', title: 'Batch processing (lower cost, slower)', children: 'BATCH' }),
                  m.reasoning_mandatory && jsx(Pill, { color: 'yellow', title: 'Reasoning always enabled', children: 'R' }),
                  m.is_moderated && jsx(Pill, { color: 'red', title: 'Content moderated', children: 'M' }),
                  m.has_tools && jsx(Pill, { color: 'blue', title: 'Supports tool calling', children: '🔧' }),
                  m.has_vision && jsx(Pill, { color: 'purple', title: 'Supports vision (image input)', children: '👁' }),
                  m.input_modalities && m.input_modalities.includes('audio') && jsx(Pill, { color: 'yellow', title: 'Supports audio input', children: '🎤' }),
                  m.output_modalities && m.output_modalities.includes('image') && jsx(Pill, { color: 'purple', title: 'Generates images', children: '🖼' }),
                  // Auto-categories
                  m.has_tools && m.has_vision && jsx(Pill, { color: 'green', title: 'Good for agents (tools + vision)', children: 'agent' }),
                  m.reasoning_enabled && jsx(Pill, { color: 'yellow', title: 'Reasoning/thinking model', children: 'reasoning' }),
                  m.context_length >= 500000 && jsx(Pill, { color: 'blue', title: 'Long context (500K+)', children: 'long-ctx' }),
                ]
              }),
              m.name !== m.id && jsx('div', {
                className: 'text-xs text-(--ui-text-tertiary) truncate',
                children: m.name
              })
            ]
          }),
          jsxs('div', {
            className: 'flex gap-1.5 shrink-0 items-center text-xs',
            children: [
              m.prompt_price === 0 && jsx('span', { className: 'text-green-400', children: 'free' }),
              m.prompt_price > 0 && jsx('span', {
                className: 'text-(--ui-text-tertiary) font-mono',
                title: `Input: $${m.prompt_price.toFixed(2)}/M  Output: $${m.completion_price.toFixed(2)}/M`,
                children: `$${m.prompt_price.toFixed(2)}→$${m.completion_price.toFixed(2)}`
              }),
              jsx('span', {
                className: 'text-(--ui-text-tertiary)',
                title: `Context: ${formatCtx(m.context_length)}  Max output: ${formatCtx(m.max_completion_tokens)}`,
                children: formatCtx(m.context_length)
              }),
            ]
          }),
          jsx('button', {
            className: 'text-xs text-(--ui-text-quaternary) hover:text-(--ui-text-primary) px-0.5',
            onClick: (e) => { e.stopPropagation(); handleExpand() },
            title: expanded ? 'Hide model details' : 'Show model details',
            'aria-label': 'Expand model details',
            'aria-expanded': expanded,
            children: expanded ? '▾' : '▸'
          }),
          onCompareToggle && jsx('button', {
            className: 'text-[10px] px-1 rounded transition-colors',
            style: { backgroundColor: isComparing ? 'rgba(59, 130, 246, 0.2)' : 'transparent', color: isComparing ? '#60a5fa' : 'var(--ui-text-quaternary)' },
            onClick: (e) => { e.stopPropagation(); onCompareToggle(m.id) },
            title: isComparing ? 'Remove from compare' : 'Add to compare',
            'aria-label': 'Add to compare',
            children: '⚖'
          })
        ]
      }),
      expanded && jsx(ModelDetails, { m, endpoints, onFilterChange, ctx })
    ]
  }, m.id)
}

// Hermes 1.0.3 pluginRest reads focusedSessionOwner at dispatch, not the
// window's gateway. Never fall back to ambient routing for an ambiguous owner.
function ownerKey(owner) {
  const { connectionId, profile } = owner || {}
  if (typeof connectionId !== 'string' || !connectionId.trim() ||
      typeof profile !== 'string' || !profile.trim()) return null
  return JSON.stringify([connectionId, profile])
}

function ProfilePicker({ ctx }) {
  const scope = ownerKey(useValue(host.state.focusedSessionOwner))
  if (!scope) return jsx('div', { role: 'status', children: 'Waiting for a connection and profile…' })
  return jsx(PickerPage, { client: ctx, scope }, scope)
}

function PickerPage({ client, scope }) {
  const [view, setView] = useState('picker')
  const [compareIds, setCompareIds] = useState(new Set())
  const [showCompare, setShowCompare] = useState(false)
  const [catalog, setCatalog] = useState([])
  const [curated, setCurated] = useState([]) // [{id, description}] in stored order (F-10)
  const curatedIds = useMemo(() => new Set(curated.map(m => m.id)), [curated])
  const [providers, setProviders] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [loadingCatalog, setLoadingCatalog] = useState(false)
  const [pendingIds, setPendingIds] = useState(new Set()) // in-flight toggle ids (F-11)
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState('newest')
  const [freeOnly, setFreeOnly] = useState(false)
  const [selectedOnly, setSelectedOnly] = useState(false)
  const [providerFilter, setProviderFilter] = useState('')
  const [minContext, setMinContext] = useState(0)
  const [modalityFilter, setModalityFilter] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [hasNewPosts, setHasNewPosts] = useState(false)
  const [credits, setCredits] = useState(null)
  const [defaultModelIds, setDefaultModelIds] = useState(new Set())

  const aliveRef = useRef(true)
  const curatedRef = useRef([])          // latest authoritative curated entries (F-11)
  const pendingRef = useRef(new Set())   // in-flight toggle ids, mirrors pendingIds
  const fetchSeqRef = useRef({ curated: 0, catalog: 0 }) // out-of-order write guard (F-11)
  const mutEpochRef = useRef(0)         // acknowledged-mutation fence for reads (review 2810)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])
  // React cleanup can lag an owner change. Check synchronously at every
  // dispatch, including follow-up calls from dialogs and multi-row imports.
  const ctx = useMemo(() => {
    const current = () => aliveRef.current && ownerKey(host.state.focusedSessionOwner.get()) === scope
    return {
      current,
      rest(path, opts) {
        if (!current()) throw new Error('Picker connection or profile changed')
        return client.rest(path, opts)
      },
    }
  }, [client, scope])

  const loadCurated = useCallback(async () => {
    const seq = ++fetchSeqRef.current.curated
    const epoch = mutEpochRef.current
    try {
      const data = await api(ctx, 'GET', '/models')
      // a stale (earlier-issued) response must never clobber a newer one (F-11)
      if (!aliveRef.current || seq !== fetchSeqRef.current.curated) return null
      // read/mutation fence (review 2810): a response issued before an
      // acknowledged write may not reflect it — never overwrite mutations
      if (epoch !== mutEpochRef.current) return null
      // application-error envelope (review 2813): surface the real failure
      // and keep current/acknowledged entries — never normalize an error
      // response into an empty list
      if (data && data.error) {
        const msg = String(data.error)
        setError(msg)
        return msg
      }
      if (!Array.isArray(data?.models)) throw new Error('Invalid picks response')
      const list = data.models.filter(m => typeof m?.id === 'string' && m.id.trim())
      curatedRef.current = list
      setCurated(list)
      return null
    } catch (e) {
      if (aliveRef.current && seq === fetchSeqRef.current.curated) {
        const msg = String(e)
        setError(msg)
        return msg
      }
      return null
    }
  }, [ctx])

  const loadCatalog = useCallback(async () => {
    const seq = ++fetchSeqRef.current.catalog
    setLoadingCatalog(true)
    try {
      const params = new URLSearchParams()
      if (sort) params.set('sort', sort)
      if (modalityFilter) params.set('output_modalities', modalityFilter)
      if (minContext > 0) params.set('min_context_length', String(minContext))
      const qs = params.toString()
      const data = await api(ctx, 'GET', `/catalog${qs ? '?' + qs : ''}`)
      if (!aliveRef.current || seq !== fetchSeqRef.current.catalog) return
      if (data && data.error) { setError(data.error); return }
      if (!Array.isArray(data?.models)) throw new Error('Invalid catalog response')
      const models = data.models
      setCatalog(models)
      setCompareIds(prev => {
        if (!prev.size) return prev
        const present = new Set(models.map(m => m.id))
        return new Set([...prev].filter(id => present.has(id)))
      })
      setShowCompare(false)
      setProviders((data && data.providers) || [])
    } catch (e) {
      if (aliveRef.current && seq === fetchSeqRef.current.catalog) setError(String(e))
    }
    finally {
      if (aliveRef.current && seq === fetchSeqRef.current.catalog) {
        setLoading(false)
        setLoadingCatalog(false)
      }
    }
  }, [ctx, sort, modalityFilter, minContext])

  useEffect(() => { loadCurated() }, [loadCurated])
  useEffect(() => { loadCatalog() }, [loadCatalog])

  const loadBlog = useCallback(async () => {
    try {
      const data = await api(ctx, 'GET', '/blog?limit=1')
      if (data && data.posts && data.posts.length > 0) {
        const lastSeen = localStorage.getItem('or-picker-blog-last')
        if (!lastSeen || lastSeen !== data.posts[0].link) {
          setHasNewPosts(true)
        } else {
          setHasNewPosts(false)
        }
      }
    } catch {}
  }, [ctx])

  useEffect(() => { loadBlog() }, [loadBlog])

  const loadCredits = useCallback(async () => {
    try {
      const data = await api(ctx, 'GET', '/credits')
      if (data && data.remaining != null) setCredits(data)
    } catch {}
  }, [ctx])

  useEffect(() => { loadCredits() }, [loadCredits])

  const loadDefaultModels = useCallback(async () => {
    try {
      const data = await api(ctx, 'GET', '/default-models')
      if (data && data.ids) setDefaultModelIds(new Set(data.ids))
    } catch {}
  }, [ctx])

  useEffect(() => { loadDefaultModels() }, [loadDefaultModels])


  const applyCurated = useCallback((next) => {
    // acknowledged mutation: fence older in-flight GET responses (review 2810)
    mutEpochRef.current += 1
    curatedRef.current = next
    if (aliveRef.current) setCurated(next)
  }, [])

  const toggle = useCallback(async (id, name) => {
    // per-id pending: a rapid duplicate tap while this id's request is in
    // flight is dropped, not queued behind a stale snapshot (F-11)
    if (pendingRef.current.has(id)) return
    pendingRef.current.add(id)
    if (aliveRef.current) setPendingIds(new Set(pendingRef.current))
    // decide add-vs-remove from CURRENT authoritative state, never from a
    // render-time closure snapshot (F-11)
    const removing = curatedRef.current.some(m => m.id === id)
    try {
      const data = removing
        ? await api(ctx, 'POST', '/remove', { id })
        : await api(ctx, 'POST', '/models', { id, description: name || id })
      if (!data?.ok) throw new Error(data?.error || 'Save not confirmed')
      refreshComposerPicker()
      if (!aliveRef.current) return
      applyCurated(removing
        ? curatedRef.current.filter(m => m.id !== id)
        : [...curatedRef.current, { id, description: name || id }])
    } catch (e) {
      if (aliveRef.current) setError(String(e))
    } finally {
      pendingRef.current.delete(id)
      if (aliveRef.current) setPendingIds(new Set(pendingRef.current))
    }
  }, [ctx, applyCurated])

  const filtered = useMemo(() => {
    let list = catalog
    if (freeOnly) list = list.filter(m => m.variant === 'free' || m.prompt_price === 0)
    if (selectedOnly) list = list.filter(m => curatedIds.has(m.id))
    if (providerFilter) list = list.filter(m => m.provider === providerFilter)
    if (filter.trim()) {
      const q = filter.trim().toLowerCase()
      list = list.filter(m =>
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.provider.toLowerCase().includes(q) ||
        (m.description && m.description.toLowerCase().includes(q))
      )
    }
    return list
  }, [catalog, filter, freeOnly, selectedOnly, providerFilter, curatedIds])

  const selectedCount = curatedIds.size

  return jsxs('div', {
    className: 'text-[15px]',
    // Keep the whole caption band empty. The floor must survive even a
    // unitless host zero, which invalidates length math in the margin below.
    style: {
      display: 'flex', flexDirection: 'column', height: '100%', boxSizing: 'border-box',
      paddingTop: 'max(52px, 3.25rem)',
    },
    children: [
      jsxs('div', {
        className: 'or-picker-header border-b border-(--ui-stroke-secondary)',
        style: {
          marginTop: 'max(0px, var(--window-native-top, 0px) - max(52px, 3.25rem))',
          display: 'flex', flexWrap: 'wrap', flexShrink: 0, alignItems: 'center',
          justifyContent: 'flex-start', gap: 8, padding: '8px 12px', overflowWrap: 'anywhere',
        },
        children: [
          jsxs('div', {
            style: { display: 'contents' },
            children: [
              jsx('span', { className: 'font-medium', children: 'OpenRouter Picker' }),
              credits && credits.remaining != null && jsxs('span', {
                className: 'text-[13px] font-mono font-medium',
                style: { color: credits.remaining >= 5 ? '#4ade80' : '#f87171' },
                children: [
                  jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Balance: ' }),
                  `$${credits.remaining.toFixed(2)}`
                ]
              })
            ]
          }),
          jsxs('div', {
            style: { display: 'contents' },
            children: [
              loadingCatalog && jsx('span', { className: 'text-xs text-(--ui-text-quaternary)', children: '⟳' }),
              jsx('span', { className: 'text-[13px] text-(--ui-text-tertiary)', children: `${selectedCount} selected` }),
              view === 'picker' && jsx('button', {
                className: 'text-[11px] px-1.5 py-0.5 rounded text-(--ui-text-quaternary) hover:text-(--ui-text-primary) hover:bg-(--chrome-action-hover)',
                onClick: () => {
                  // lossless export (F-10): {id, description} in stored order
                  const data = JSON.stringify(curatedRef.current.map(m => ({
                    id: m.id,
                    description: m.description == null ? m.id : m.description,
                  })), null, 2)
                  const blob = new Blob([data], { type: 'application/json' })
                  const url = URL.createObjectURL(blob)
                  const a = document.createElement('a')
                  a.href = url; a.download = 'or-picker-list.json'; a.click()
                  URL.revokeObjectURL(url)
                },
                title: 'Export curated list as JSON',
                'aria-label': 'Export list',
                children: '📤'
              }),
              view === 'picker' && jsx('button', {
                className: 'text-[11px] px-1.5 py-0.5 rounded text-(--ui-text-quaternary) hover:text-(--ui-text-primary) hover:bg-(--chrome-action-hover)',
                onClick: () => {
                  const input = document.createElement('input')
                  input.type = 'file'; input.accept = '.json'
                  input.onchange = async (e) => {
                    const file = e.target.files[0]
                    if (!file) return
                    try {
                      const text = await file.text()
                      // the page may have closed while the dialog/file read
                      // was in flight — never start writes after cleanup
                      if (!ctx.current()) return
                      const parsed = parseImportPayload(text)
                      if (parsed.error) {
                        setError(`Import failed: ${parsed.error}`)
                        return
                      }
                      // no file-chosen snapshot (review 2813): every entry's
                      // decision consults the CURRENT authoritative selection
                      // and shared pending ownership immediately before its
                      // reservation — ids picked by a completed intervening
                      // toggle are never re-sent (their stored description is
                      // never overwritten), ids removed meanwhile are eligible
                      // again
                      const have = new Set()
                      const failed = []
                      const skipped = []
                      let saved = false
                      for (const entry of parsed.entries) {
                        // stop future entries once the page is gone (review 2810)
                        if (!ctx.current()) break
                        if (have.has(entry.id)) continue
                        // a per-id owner (toggle or another import) holds this
                        // id; importing it now would race the pending request
                        if (pendingRef.current.has(entry.id)) {
                          skipped.push(`${entry.id}: request already in flight`)
                          have.add(entry.id)
                          continue
                        }
                        // additive merge: an id already picked is never
                        // re-sent, so its stored description cannot be
                        // silently overwritten (F-10)
                        if (curatedRef.current.some(m => m.id === entry.id)) {
                          have.add(entry.id)
                          continue
                        }
                        // reserve the id for the duration of this write so no
                        // concurrent toggle/import can duplicate it
                        pendingRef.current.add(entry.id)
                        if (aliveRef.current) setPendingIds(new Set(pendingRef.current))
                        try {
                          const res = await api(ctx, 'POST', '/models', { id: entry.id, description: entry.description })
                          // "already in list" is benign — partial re-import
                          if (!res?.ok) {
                            if (!/already in list/.test(res?.error)) failed.push(`${entry.id}: ${res?.error || 'Save not confirmed'}`)
                            have.add(entry.id)
                            continue
                          }
                          have.add(entry.id)
                          saved = true
                          applyCurated([...curatedRef.current, { id: entry.id, description: entry.description }])
                        } catch (err) {
                          // transport rejection: the write may or may not have
                          // landed — report per-entry and reconcile below
                          failed.push(`${entry.id}: ${(err && err.message) || err}`)
                        } finally {
                          pendingRef.current.delete(entry.id)
                          if (aliveRef.current) setPendingIds(new Set(pendingRef.current))
                        }
                      }
                      if (saved) refreshComposerPicker()
                      // always reconcile successful/possibly successful writes
                      // against the authoritative store (review 2810)
                      if (!ctx.current()) return
                      const reconErr = await loadCurated()
                      if (!aliveRef.current) return
                      const problems = []
                      // keep the reconciliation failure visible even when
                      // entries also failed — never discard it (review 2813)
                      if (reconErr) problems.push(`Import reconciliation failed: ${reconErr}`)
                      if (parsed.rejected.length) {
                        problems.push(`Import rejected ${parsed.rejected.length} malformed entr${parsed.rejected.length === 1 ? 'y' : 'ies'}: ${parsed.rejected.join('; ')}`)
                      }
                      if (failed.length) {
                        problems.push(`Import: ${failed.length} id(s) failed (${failed.join('; ')})`)
                      }
                      if (skipped.length) {
                        problems.push(`Import: ${skipped.length} id(s) skipped — request already in flight (${skipped.join('; ')})`)
                      }
                      if (problems.length) setError(problems.join(' '))
                    } catch (err) {
                      if (aliveRef.current) setError(`Import failed: ${(err && err.message) || err}`)
                    }
                  }
                  input.click()
                },
                title: 'Import curated list from JSON',
                'aria-label': 'Import list',
                children: '📥'
              }),
              view === 'picker' && jsx('button', {
                className: 'text-xs px-2 py-1 rounded transition-colors',
                style: { backgroundColor: 'transparent', color: 'var(--ui-text-tertiary)' },
                onClick: () => setView('analytics'),
                children: '📊 Analytics'
              }),
              view === 'picker' && jsx('button', {
                className: 'text-xs px-2 py-1 rounded transition-colors',
                style: { backgroundColor: 'transparent', color: 'var(--ui-text-tertiary)' },
                onClick: () => { setView('news'); setHasNewPosts(false) },
                children: '📰 News'
              }),
              view === 'picker' && jsx('button', {
                className: 'text-xs px-2 py-1 rounded transition-colors',
                style: { backgroundColor: 'transparent', color: 'var(--ui-text-tertiary)' },
                onClick: () => setView('changelog'),
                children: '📋 Changelog'
              }),
              view === 'picker' && compareIds.size >= 2 && jsx('button', {
                className: 'text-xs px-2 py-1 rounded transition-colors',
                style: { backgroundColor: 'rgba(59, 130, 246, 0.2)', color: '#60a5fa' },
                onClick: () => setShowCompare(true),
                children: `⚖ Compare (${compareIds.size})`
              }),
              hasNewPosts && view === 'picker' && jsx('span', {
                className: 'text-[8px] px-1 py-0 rounded font-medium',
                style: { backgroundColor: 'rgba(34, 197, 94, 0.2)', color: '#4ade80' },
                children: 'NEW'
              }),
              view !== 'picker' && jsx('button', {
                className: 'text-xs px-2 py-1 rounded transition-colors',
                style: { backgroundColor: 'rgba(59, 130, 246, 0.2)', color: '#60a5fa' },
                onClick: () => setView('picker'),
                children: '← Picker'
              })
            ]
          })
        ]
      }),
      error && jsxs('div', {
        className: 'px-3 py-1 text-xs text-red-400 bg-red-400/10 cursor-pointer',
        onClick: () => setError(''),
        children: [`⚠ ${error}`, view === 'picker' && jsx('button', {
          className: 'ml-2 underline',
          disabled: loadingCatalog,
          onClick: e => {
            e.stopPropagation()
            setError('')
            loadCurated()
            loadCatalog()
          },
          children: 'Retry loading'
        })]
      }),
      view === 'analytics' ? jsx(AnalyticsPage, { ctx, scope }) :
      view === 'news' ? jsx(BlogPage, { ctx }) :
      view === 'changelog' ? jsx(ChangelogView, { ctx, onClose: () => setView('picker') }) :
      showCompare ? jsx(CompareView, { models: catalog.filter(m => compareIds.has(m.id)), onClose: () => setShowCompare(false) }) :
      jsxs('div', {
        className: 'flex-1 flex flex-col min-h-0',
        children: [
      jsxs('div', {
        className: 'px-3 py-2 flex flex-col gap-1.5 border-b border-(--ui-stroke-secondary)',
        children: [
          jsx('input', {
            type: 'text',
            value: filter,
            onChange: e => setFilter(e.target.value),
            placeholder: 'Filter models…',
            className: 'w-full text-[13px] px-2.5 py-1.5 rounded border border-(--ui-stroke-secondary) bg-(--chrome-background) text-(--ui-text-primary) placeholder:text-(--ui-text-quaternary)'
          }),
          jsxs('div', {
            className: 'flex gap-1.5 items-center',
            children: [
              jsx('span', { className: 'text-xs text-(--ui-text-quaternary) shrink-0', children: 'Sort' }),
              jsx(UiSelect, {
                value: sort,
                onChange: setSort,
                options: SORT_OPTIONS,
              })
            ]
          }),
          jsxs('div', {
            className: 'flex gap-1.5 items-center',
            children: [
              jsx('span', { className: 'text-xs text-(--ui-text-quaternary) shrink-0', children: 'Provider' }),
              jsx(UiSelect, {
                value: providerFilter || 'all',
                onChange: v => setProviderFilter(v === 'all' ? '' : v),
                options: [{ value: 'all', label: 'All providers' }, ...providers.map(p => ({ value: p, label: p }))],
              })
            ]
          }),
          jsxs('div', {
            className: 'flex gap-1 flex-wrap',
            children: [
              jsx('button', {
                onClick: () => setFreeOnly(!freeOnly),
                className: cn('text-xs px-2 py-1 rounded transition-colors', freeOnly ? 'bg-green-500/20 text-green-400' : 'bg-(--chrome-background-inset) text-(--ui-text-tertiary) hover:text-(--ui-text-primary)'),
                children: 'Free'
              }),
              jsx('button', {
                onClick: () => setSelectedOnly(!selectedOnly),
                className: cn('text-xs px-2 py-1 rounded transition-colors', selectedOnly ? 'bg-(--ui-accent) text-white' : 'bg-(--chrome-background-inset) text-(--ui-text-tertiary) hover:text-(--ui-text-primary)'),
                children: `Selected (${selectedCount})`
              }),
              jsx('button', {
                onClick: () => setShowAdvanced(!showAdvanced),
                className: cn('text-xs px-2 py-1 rounded transition-colors', showAdvanced ? 'bg-(--ui-accent) text-white' : 'bg-(--chrome-background-inset) text-(--ui-text-tertiary) hover:text-(--ui-text-primary)'),
                children: showAdvanced ? '▾ Advanced' : '▸ Advanced'
              })
            ]
          }),
          showAdvanced && jsxs('div', {
            className: 'flex flex-col gap-1.5 pt-1 border-t border-(--ui-stroke-secondary)',
            children: [
              jsxs('div', {
                className: 'flex gap-1.5 items-center',
                children: [
                  jsx('span', { className: 'text-xs text-(--ui-text-quaternary) shrink-0', children: 'Output' }),
                  jsx(UiSelect, {
                    value: modalityFilter || 'all',
                    onChange: v => setModalityFilter(v === 'all' ? '' : v),
                    options: MODALITY_OPTIONS,
                  })
                ]
              }),
              jsxs('div', {
                className: 'flex gap-1.5 items-center',
                children: [
                  jsx('span', { className: 'text-xs text-(--ui-text-quaternary) shrink-0', children: 'Min Ctx' }),
                  jsx(UiSelect, {
                    value: String(minContext),
                    onChange: v => setMinContext(Number(v)),
                    options: CONTEXT_OPTIONS,
                  })
                ]
              })
            ]
          })
        ]
      }),
      loading
        ? jsx('div', { className: 'flex-1 flex items-center justify-center text-(--ui-text-quaternary)', children: 'Loading catalog…' })
        : filtered.length === 0
          ? jsx('div', { className: 'flex-1 flex items-center justify-center text-(--ui-text-quaternary) text-[13px]', children: catalog.length === 0 ? 'Failed to load catalog' : 'No models match filters' })
          : jsx('div', {
              className: 'flex-1 overflow-y-auto py-1',
              children: filtered.map(m => jsx(CatalogRow, {
                key: m.id,
                model: m,
                isSelected: curatedIds.has(m.id),
                isDefault: defaultModelIds.has(m.id),
                isComparing: compareIds.has(m.id),
                isPending: pendingIds.has(m.id),
                onToggle: toggle,
                onCompareToggle: (id) => {
                  setCompareIds(prev => {
                    const next = new Set(prev)
                    if (next.has(id)) next.delete(id)
                    else if (next.size < 5) next.add(id)
                    return next
                  })
                },
                onFilterChange: setFilter,
                ctx
              }))
            }),
      jsx('div', {
        className: 'px-3 py-1.5 text-xs text-(--ui-text-quaternary) border-t border-(--ui-stroke-secondary) flex justify-between',
        children: [
          jsx('span', { children: `${filtered.length} of ${catalog.length} shown` }),
          jsx('span', { children: `${selectedCount} selected` })
        ]
      })
        ]
      })
    ]
  })
}

function AnalyticsPage({ ctx, scope }) {
  const storageKey = `or-picker-owner-mgmt-key:${scope}`
  const [analytics, setAnalytics] = useState(null)
  const [credits, setCredits] = useState(null)
  const [activity, setActivity] = useState([])
  const [activityTotals, setActivityTotals] = useState(null)
  const [priceAlerts, setPriceAlerts] = useState(null)
  const [loading, setLoading] = useState(true)
  const [mgmtKey, setMgmtKey] = useState(() => {
    try { return localStorage.getItem(storageKey) || '' } catch { return '' }
  })
  const [showKeyInput, setShowKeyInput] = useState(false)
  const initialKey = useRef(mgmtKey)
  const activitySeq = useRef(0)

  const loadAnalytics = useCallback(async () => {
    try {
      const data = await api(ctx, 'GET', '/analytics')
      setAnalytics(data)
    } catch (e) { setAnalytics({ error: String(e) }) }
    finally { setLoading(false) }
  }, [ctx])

  const loadCredits = useCallback(async () => {
    try {
      const data = await api(ctx, 'GET', '/credits')
      if (data && !data.error) setCredits(data)
    } catch {}
  }, [ctx])

  const loadActivity = useCallback(async (key) => {
    const seq = ++activitySeq.current
    setActivity([])
    setActivityTotals(null)
    try {
      // Management key travels in the POST body, never in the URL (F-2)
      const data = await api(ctx, 'POST', '/activity', { mgmt_key: key })
      if (seq === activitySeq.current && data && data.models) {
        setActivity(data.models)
        setActivityTotals(data.totals || null)
      }
    } catch {}
  }, [ctx])

  const loadPriceAlerts = useCallback(async () => {
    try {
      const data = await api(ctx, 'GET', '/price-alerts')
      // surface errors instead of silently dropping them (F-1)
      setPriceAlerts(data || { error: 'No response' })
    } catch (e) {
      setPriceAlerts({ error: String(e) })
    }
  }, [ctx])

  useEffect(() => { loadAnalytics(); loadCredits(); loadActivity(initialKey.current); loadPriceAlerts() }, [loadAnalytics, loadCredits, loadActivity, loadPriceAlerts])

  const saveKey = useCallback(() => {
    if (!ctx.current()) return
    try { localStorage.setItem(storageKey, mgmtKey) } catch {}
    setShowKeyInput(false)
    loadActivity(mgmtKey)
  }, [ctx, mgmtKey, loadActivity, storageKey])

  if (loading) return jsx('div', { className: 'flex items-center justify-center h-full text-(--ui-text-quaternary)', children: 'Loading analytics…' })
  if (!analytics || analytics.error) return jsx('div', { className: 'flex items-center justify-center h-full text-red-400', children: analytics?.error || 'Failed to load' })

  const fmt = (v) => v != null ? `$${v.toFixed(2)}` : '—'

  return jsxs('div', {
    className: 'flex-1 overflow-y-auto p-4 space-y-4',
    children: [
      // Key info
      jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between mb-2',
            children: [
              jsx('span', { className: 'text-(--ui-text-quaternary) text-xs', children: 'API Key' }),
              jsx('button', {
                className: 'text-[10px] px-1.5 py-0.5 rounded text-(--ui-text-quaternary) hover:text-(--ui-text-primary) hover:bg-(--chrome-action-hover)',
                onClick: () => setShowKeyInput(!showKeyInput),
                children: '🔑 Change Management Key'
              })
            ]
          }),
          showKeyInput && jsxs('div', {
            className: 'flex gap-2 items-center mb-3',
            children: [
              jsx('input', {
                type: 'password',
                value: mgmtKey,
                onChange: e => setMgmtKey(e.target.value),
                placeholder: 'sk-or-mgmt-...',
                className: 'flex-1 text-[12px] px-2 py-1 rounded border border-(--ui-stroke-secondary) bg-(--chrome-background) text-(--ui-text-primary) placeholder:text-(--ui-text-quaternary)',
                onKeyDown: e => { if (e.key === 'Enter') saveKey() }
              }),
              jsx('button', {
                className: 'text-xs px-2 py-1 rounded bg-(--ui-accent) text-white',
                onClick: saveKey,
                children: 'Save'
              }),
              jsx('button', {
                className: 'text-xs px-2 py-1 rounded text-(--ui-text-tertiary)',
                onClick: () => setShowKeyInput(false),
                children: 'Cancel'
              }),
            ]
          }),
          jsxs('div', {
            className: 'grid grid-cols-2 gap-x-8 gap-y-2 text-sm',
            children: [
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Label' }),
              jsx('span', { className: 'font-mono', children: analytics.label || '—' }),
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Tier' }),
              jsx('span', { children: analytics.is_free_tier ? jsx(Pill, { color: 'yellow', children: 'Free Tier' }) : jsx(Pill, { color: 'green', children: 'Paid' }) }),
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'BYOK in Limit' }),
              jsx('span', { children: analytics.include_byok_in_limit ? 'Yes' : 'No' }),
            ]
          }),
        ]
      }),
      // Balance card
      jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) text-xs mb-2', children: 'Balance' }),
          jsxs('div', {
            className: 'grid grid-cols-2 gap-4',
            children: [
              jsxs('div', { children: [
                jsx('div', { className: 'text-(--ui-text-quaternary) text-xs', children: 'Remaining' }),
                jsx('div', { className: 'text-2xl font-mono font-bold', style: { color: (analytics.limit_remaining || 0) >= 5 ? '#4ade80' : '#f87171' }, children: fmt(analytics.limit_remaining) }),
              ]}),
              jsxs('div', { children: [
                jsx('div', { className: 'text-(--ui-text-quaternary) text-xs', children: 'Limit' }),
                jsx('div', { className: 'text-2xl font-mono', children: analytics.limit != null ? fmt(analytics.limit) : 'Unlimited' }),
              ]}),
            ]
          }),
          analytics.limit_reset && jsx('div', { className: 'text-xs text-(--ui-text-quaternary) mt-2', children: `Resets: ${analytics.limit_reset}` }),
        ]
      }),
      // Account-level credits
      credits && jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) text-xs mb-3', children: 'Account Credits (All Keys)' }),
          jsxs('div', {
            className: 'grid grid-cols-2 gap-x-8 gap-y-2 text-sm',
            children: [
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Total Credits' }),
              jsx('span', { className: 'font-mono text-right', children: fmt(credits.total_credits) }),
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Total Used' }),
              jsx('span', { className: 'font-mono text-right', children: fmt(credits.total_usage) }),
              jsx('span', { className: 'text-(--ui-text-quaternary) border-t border-(--ui-stroke-secondary) pt-2', children: 'Remaining' }),
              jsx('span', { className: 'font-mono text-right border-t border-(--ui-stroke-secondary) pt-2 font-bold', style: { color: (credits.remaining || 0) >= 5 ? '#4ade80' : '#f87171' }, children: fmt(credits.remaining) }),
            ]
          }),
        ]
      }),
      // Per-key usage breakdown
      jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsxs('div', { className: 'text-(--ui-text-quaternary) text-xs mb-3', children: [
            'This Key Only ',
            jsx('span', { className: 'text-[10px]', children: analytics.label ? `(${analytics.label})` : '' })
          ]}),
          jsxs('div', {
            className: 'grid grid-cols-2 gap-x-8 gap-y-2 text-sm',
            children: [
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Today' }),
              jsx('span', { className: 'font-mono text-right', children: fmt(analytics.usage_daily) }),
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'This Week' }),
              jsx('span', { className: 'font-mono text-right', children: fmt(analytics.usage_weekly) }),
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'This Month' }),
              jsx('span', { className: 'font-mono text-right', children: fmt(analytics.usage_monthly) }),
              jsx('span', { className: 'text-(--ui-text-quaternary) border-t border-(--ui-stroke-secondary) pt-2', children: 'All Time' }),
              jsx('span', { className: 'font-mono text-right border-t border-(--ui-stroke-secondary) pt-2', children: fmt(analytics.usage) }),
            ]
          }),
        ]
      }),
      // BYOK usage
      jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsxs('div', { className: 'text-(--ui-text-quaternary) text-xs mb-3', children: [
            'BYOK Usage ',
            jsx('span', { className: 'text-[10px]', children: '(5% platform fee)' })
          ]}),
          jsxs('div', {
            className: 'grid grid-cols-2 gap-x-8 gap-y-2 text-sm',
            children: [
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'Today' }),
              jsx('span', { className: 'font-mono text-right', children: fmt(analytics.byok_usage_daily) }),
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'This Week' }),
              jsx('span', { className: 'font-mono text-right', children: fmt(analytics.byok_usage_weekly) }),
              jsx('span', { className: 'text-(--ui-text-quaternary)', children: 'This Month' }),
              jsx('span', { className: 'font-mono text-right', children: fmt(analytics.byok_usage_monthly) }),
              jsx('span', { className: 'text-(--ui-text-quaternary) border-t border-(--ui-stroke-secondary) pt-2', children: 'All Time' }),
              jsx('span', { className: 'font-mono text-right border-t border-(--ui-stroke-secondary) pt-2', children: fmt(analytics.byok_usage) }),
            ]
          }),
        ]
      }),
      // Activity totals
      activityTotals && jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) text-xs mb-3', children: 'Total Spend' }),
          jsxs('div', {
            className: 'grid grid-cols-4 gap-4 text-center',
            children: [
              jsxs('div', { children: [
                jsx('div', { className: 'text-[10px] text-(--ui-text-quaternary)', children: 'Today' }),
                jsx('div', { className: 'font-mono text-lg font-bold', children: fmt(activityTotals.today) }),
              ]}),
              jsxs('div', { children: [
                jsx('div', { className: 'text-[10px] text-(--ui-text-quaternary)', children: 'This Week' }),
                jsx('div', { className: 'font-mono text-lg font-bold', children: fmt(activityTotals.week) }),
              ]}),
              jsxs('div', { children: [
                jsx('div', { className: 'text-[10px] text-(--ui-text-quaternary)', children: 'This Month' }),
                jsx('div', { className: 'font-mono text-lg font-bold', children: fmt(activityTotals.month) }),
              ]}),
              jsxs('div', { children: [
                jsx('div', { className: 'text-[10px] text-(--ui-text-quaternary)', children: 'All Time' }),
                jsx('div', { className: 'font-mono text-lg font-bold', children: fmt(activityTotals.all) }),
              ]}),
            ]
          }),
        ]
      }),
      // Usage forecast
      activityTotals && jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) text-xs mb-3', children: 'Monthly Forecast' }),
          jsxs('div', {
            className: 'grid grid-cols-3 gap-4 text-center',
            children: [
              jsxs('div', { children: [
                jsx('div', { className: 'text-[10px] text-(--ui-text-quaternary)', children: 'Today × 30' }),
                jsx('div', { className: 'font-mono text-lg font-bold text-blue-400', children: fmt(activityTotals.today > 0 ? activityTotals.today * 30 : 0) }),
              ]}),
              jsxs('div', { children: [
                jsx('div', { className: 'text-[10px] text-(--ui-text-quaternary)', children: 'This week × 4.3' }),
                jsx('div', { className: 'font-mono text-lg font-bold text-blue-400', children: fmt(activityTotals.week > 0 ? activityTotals.week * (30/7) : 0) }),
              ]}),
              jsxs('div', { children: [
                jsx('div', { className: 'text-[10px] text-(--ui-text-quaternary)', children: 'Month to date' }),
                jsx('div', { className: 'font-mono text-lg font-bold text-blue-400', children: fmt(activityTotals.month) }),
              ]}),
            ]
          }),
          jsx('div', { className: 'text-[10px] text-(--ui-text-quaternary) mt-2 text-center', children: 'Rough extrapolations from partial periods (today / this week / month so far) — not true averages' }),
        ]
      }),
      // Price drop alerts
      priceAlerts && priceAlerts.error && jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) text-xs mb-1', children: 'Price Drop Alerts' }),
          jsx('div', { className: 'text-xs text-red-400', children: `⚠ ${priceAlerts.error}` }),
        ]
      }),
      priceAlerts && !priceAlerts.error && priceAlerts.total_alerts > 0 && jsxs('div', {
        className: 'rounded-lg border border-green-500/30 p-4',
        children: [
          jsx('div', { className: 'text-green-400 text-xs mb-3', children: `💰 ${priceAlerts.total_alerts} Price Drop${priceAlerts.total_alerts > 1 ? 's' : ''} in Your Models!` }),
          ...priceAlerts.alerts.map((a, i) =>
            jsxs('div', {
              key: i,
              className: 'text-xs py-1 border-b border-(--ui-stroke-secondary) last:border-b-0',
              children: [
                jsx('div', { className: 'font-mono', children: a.id }),
                a.prompt_drop > 0 && jsx('div', { className: 'text-green-400', children: `Input: $${a.old_prompt.toFixed(2)} → $${a.new_prompt.toFixed(2)} (−$${a.prompt_drop.toFixed(2)})` }),
                a.completion_drop > 0 && jsx('div', { className: 'text-green-400', children: `Output: $${a.old_completion.toFixed(2)} → $${a.new_completion.toFixed(2)} (−$${a.completion_drop.toFixed(2)})` }),
              ]
            })
          )
        ]
      }),
      // Model usage breakdown
      activity.length > 0 ? jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) text-xs mb-3', children: 'Usage by Model' }),
          jsxs('div', {
            className: 'space-y-2',
            children: activity.slice(0, 15).map((m, i) =>
              jsxs('div', {
                key: i,
                className: 'py-2 border-b border-(--ui-stroke-secondary) last:border-b-0',
                children: [
                  jsxs('div', {
                    className: 'flex items-center gap-2 mb-1',
                    children: [
                      jsx('span', { className: 'flex-1 min-w-0 truncate font-mono text-[12px]', title: m.model, children: m.model }),
                      m.provider && jsx('span', { className: 'text-[10px] text-(--ui-text-quaternary)', children: m.provider }),
                    ]
                  }),
                  jsxs('div', {
                    className: 'grid grid-cols-4 gap-2 text-center text-[11px]',
                    children: [
                      jsxs('div', { children: [
                        jsx('div', { className: 'text-[9px] text-(--ui-text-quaternary)', children: 'Today' }),
                        jsx('div', { className: 'font-mono', children: fmt(m.cost_today) }),
                      ]}),
                      jsxs('div', { children: [
                        jsx('div', { className: 'text-[9px] text-(--ui-text-quaternary)', children: 'Week' }),
                        jsx('div', { className: 'font-mono', children: fmt(m.cost_week) }),
                      ]}),
                      jsxs('div', { children: [
                        jsx('div', { className: 'text-[9px] text-(--ui-text-quaternary)', children: 'Month' }),
                        jsx('div', { className: 'font-mono', children: fmt(m.cost_month) }),
                      ]}),
                      jsxs('div', { children: [
                        jsx('div', { className: 'text-[9px] text-(--ui-text-quaternary)', children: 'All' }),
                        jsx('div', { className: 'font-mono', children: fmt(m.cost_all) }),
                      ]}),
                    ]
                  }),
                ]
              }, i)
            )
          }),
        ]
      }) : jsxs('div', {
        className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
        children: [
          jsx('div', { className: 'text-(--ui-text-quaternary) text-xs mb-2', children: 'Usage by Model' }),
          jsx('div', { className: 'text-xs text-(--ui-text-tertiary) mb-3', children: 'Requires a management key for per-model breakdown.' }),
          showKeyInput ? jsxs('div', {
            className: 'flex gap-2 items-center',
            children: [
              jsx('input', {
                type: 'password',
                value: mgmtKey,
                onChange: e => setMgmtKey(e.target.value),
                placeholder: 'sk-or-mgmt-...',
                className: 'flex-1 text-[12px] px-2 py-1 rounded border border-(--ui-stroke-secondary) bg-(--chrome-background) text-(--ui-text-primary) placeholder:text-(--ui-text-quaternary)',
                onKeyDown: e => { if (e.key === 'Enter') saveKey() }
              }),
              jsx('button', {
                className: 'text-xs px-2 py-1 rounded bg-(--ui-accent) text-white',
                onClick: saveKey,
                children: 'Save'
              }),
              jsx('button', {
                className: 'text-xs px-2 py-1 rounded text-(--ui-text-tertiary)',
                onClick: () => setShowKeyInput(false),
                children: 'Cancel'
              }),
            ]
          }) : jsxs('div', {
            className: 'flex gap-2 items-center justify-center',
            children: [
              jsx('button', {
                className: 'text-xs px-3 py-1.5 rounded border border-(--ui-stroke-secondary) text-(--ui-text-tertiary) hover:text-(--ui-text-primary) hover:bg-(--chrome-action-hover)',
                onClick: () => setShowKeyInput(true),
                children: mgmtKey ? '🔑 Change Key' : '🔑 Add Management Key'
              }),
              jsx('a', {
                href: 'https://openrouter.ai/settings/management-keys',
                target: '_blank',
                rel: 'noopener noreferrer',
                className: 'text-xs text-(--ui-accent, #60a5fa) hover:underline',
                children: 'Get one →'
              }),
            ]
          }),
        ]
      }),
    ]
  })
}

function ChangelogView({ ctx, onClose }) {
  const [changelog, setChangelog] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [showHistory, setShowHistory] = useState(false)
  const aliveRef = useRef(true)
  useEffect(() => () => { aliveRef.current = false }, [])

  const loadChangelog = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await api(ctx, 'GET', '/changelog')
      if (!aliveRef.current) return
      // an error payload is a failure, not "no changes" (F-11)
      if (data && data.error) {
        setError(String(data.error))
        setChangelog(null)
      } else {
        setChangelog(data)
      }
    } catch (e) {
      if (!aliveRef.current) return
      // surface the actual failed request — never swallow into "No changes" (F-11)
      setError(String((e && e.message) || e))
      setChangelog(null)
    }
    if (aliveRef.current) setLoading(false)
  }, [ctx])

  useEffect(() => { loadChangelog() }, [loadChangelog])

  if (loading) return jsx('div', { className: 'flex items-center justify-center h-full text-(--ui-text-quaternary)', children: 'Loading changelog…' })

  const hasChanges = changelog && (changelog.total_added > 0 || changelog.total_removed > 0 || changelog.total_price_changed > 0)
  const history = changelog?.history || []

  return jsxs('div', {
    className: 'flex-1 overflow-y-auto p-4 space-y-4',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between',
        children: [
          jsx('span', { className: 'font-medium', children: 'Model Changelog' }),
          jsxs('div', {
            className: 'flex gap-2',
            children: [
              error && jsx('button', {
                className: 'text-xs px-2 py-1 rounded text-(--ui-text-tertiary) hover:text-(--ui-text-primary)',
                onClick: () => loadChangelog(),
                children: '↻ Retry'
              }),
              history.length > 0 && jsx('button', {
                className: 'text-xs px-2 py-1 rounded text-(--ui-text-tertiary) hover:text-(--ui-text-primary)',
                onClick: () => setShowHistory(!showHistory),
                children: showHistory ? '📋 Current' : `📋 History (${history.length})`
              }),
              jsx('button', {
                className: 'text-xs px-2 py-1 rounded text-(--ui-text-tertiary) hover:text-(--ui-text-primary)',
                onClick: onClose,
                children: '✕ Close'
              })
            ]
          })
        ]
      }),
      error && jsx('div', {
        className: 'text-xs text-red-400 bg-red-400/10 rounded-lg border border-red-400/30 p-3',
        children: `⚠ Failed to load changelog: ${error}`
      }),
      // Current changes
      !showHistory && jsxs('div', {
        className: 'space-y-4',
        children: [
          !error && !hasChanges && jsx('div', {
            className: 'text-(--ui-text-quaternary) text-center py-8',
            children: 'No changes since last check. This will track new models, removed models, and price changes.'
          }),
          changelog && changelog.total_added > 0 && jsxs('div', {
            className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
            children: [
              jsx('div', { className: 'text-green-400 text-xs mb-2', children: `+ ${changelog.total_added} New Models` }),
              ...changelog.added.slice(0, 20).map((m, i) =>
                jsx('div', { key: i, className: 'text-xs py-0.5', children: `${m.id} — ${m.name}` })
              ),
              changelog.total_added > 20 && jsx('div', { className: 'text-xs text-(--ui-text-quaternary) mt-1', children: `…and ${changelog.total_added - 20} more` })
            ]
          }),
          changelog && changelog.total_removed > 0 && jsxs('div', {
            className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
            children: [
              jsx('div', { className: 'text-red-400 text-xs mb-2', children: `− ${changelog.total_removed} Removed Models` }),
              ...changelog.removed.slice(0, 20).map((m, i) =>
                jsx('div', { key: i, className: 'text-xs py-0.5', children: `${m.id} — ${m.name}` })
              )
            ]
          }),
          changelog && changelog.total_price_changed > 0 && jsxs('div', {
            className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
            children: [
              jsx('div', { className: 'text-yellow-400 text-xs mb-2', children: `~ ${changelog.total_price_changed} Price Changes` }),
              ...changelog.price_changed.slice(0, 20).map((m, i) => {
                const promptDir = m.new_prompt > m.old_prompt ? '↑' : m.new_prompt < m.old_prompt ? '↓' : ''
                const compDir = m.new_completion > m.old_completion ? '↑' : m.new_completion < m.old_completion ? '↓' : ''
                return jsx('div', {
                  key: i,
                  className: 'text-xs py-0.5',
                  children: `${m.id}: in $${m.old_prompt.toFixed(2)}→$${m.new_prompt.toFixed(2)}${promptDir}  out $${m.old_completion.toFixed(2)}→$${m.new_completion.toFixed(2)}${compDir}`
                })
              })
            ]
          }),
          changelog && jsx('div', {
            className: 'text-[10px] text-(--ui-text-quaternary) text-center',
            children: `Snapshot: ${changelog.snapshot_size} models tracked`
          })
        ]
      }),
      // History
      showHistory && jsxs('div', {
        className: 'space-y-4',
        children: [
          history.length === 0 && jsx('div', {
            className: 'text-(--ui-text-quaternary) text-center py-8',
            children: 'No history yet. Changes will be recorded here over time.'
          }),
          ...history.slice().reverse().map((entry, i) =>
            jsxs('div', {
              key: i,
              className: 'rounded-lg border border-(--ui-stroke-secondary) p-4',
              children: [
                jsx('div', { className: 'text-xs text-(--ui-text-quaternary) mb-2', children: new Date(entry.date).toLocaleString() }),
                entry.total_added > 0 && jsx('div', { className: 'text-green-400 text-xs', children: `+ ${entry.total_added} added` }),
                entry.total_removed > 0 && jsx('div', { className: 'text-red-400 text-xs', children: `− ${entry.total_removed} removed` }),
                entry.total_price_changed > 0 && jsx('div', { className: 'text-yellow-400 text-xs', children: `~ ${entry.total_price_changed} price changes` }),
                entry.added && entry.added.length > 0 && jsx('div', {
                  className: 'text-[10px] text-(--ui-text-quaternary) mt-1',
                  children: entry.added.slice(0, 5).map(m => m.id).join(', ') + (entry.added.length > 5 ? ` +${entry.added.length - 5} more` : '')
                }),
              ]
            })
          )
        ]
      })
    ]
  })
}

function CompareView({ models, onClose }) {
  if (!models || models.length < 2) return null

  const rows = [
    { label: 'Name', get: m => m.name },
    { label: 'Input /M', get: m => m.prompt_price ? `$${m.prompt_price.toFixed(2)}` : '—' },
    { label: 'Output /M', get: m => m.completion_price ? `$${m.completion_price.toFixed(2)}` : '—' },
    { label: 'Context', get: m => m.context_length >= 1000000 ? `${(m.context_length/1000000).toFixed(1)}M` : m.context_length >= 1024 ? `${Math.round(m.context_length/1024)}K` : String(m.context_length) },
    { label: 'Max Output', get: m => m.max_completion_tokens ? (m.max_completion_tokens >= 1000000 ? `${(m.max_completion_tokens/1000000).toFixed(1)}M` : `${Math.round(m.max_completion_tokens/1024)}K`) : '—' },
    { label: 'Tools', get: m => m.has_tools ? '✅' : '❌' },
    { label: 'Vision', get: m => m.has_vision ? '✅' : '❌' },
    { label: 'Reasoning', get: m => m.reasoning_enabled ? '✅' : '❌' },
    { label: 'Intelligence', get: m => m.intelligence_index != null ? m.intelligence_index.toFixed(0) : '—' },
    { label: 'Coding', get: m => m.coding_index != null ? m.coding_index.toFixed(0) : '—' },
    { label: 'Agentic', get: m => m.agentic_index != null ? m.agentic_index.toFixed(0) : '—' },
    { label: 'Provider', get: m => m.provider || '—' },
    { label: 'Batch', get: m => m.variant === 'batch' ? '✅' : '❌' },
    { label: 'Moderated', get: m => m.is_moderated ? '✅' : '❌' },
  ]

  const cols = models.length + 1

  return jsxs('div', {
    className: 'flex-1 overflow-y-auto p-4',
    children: [
      jsxs('div', {
        className: 'flex items-center justify-between mb-4',
        children: [
          jsx('span', { className: 'font-medium', children: `Comparing ${models.length} Models` }),
          jsx('button', {
            className: 'text-xs px-2 py-1 rounded text-(--ui-text-tertiary) hover:text-(--ui-text-primary)',
            onClick: onClose,
            children: '✕ Close'
          })
        ]
      }),
      jsx('div', {
        className: 'overflow-x-auto',
        children: jsx('table', {
          className: 'w-full text-xs border-collapse',
          children: [
            jsx('thead', {
              children: jsx('tr', {
                children: [
                  jsx('th', { className: 'text-left py-1.5 px-2 text-(--ui-text-quaternary) border-b border-(--ui-stroke-secondary) w-24', children: '' }),
                  ...models.map((m, i) =>
                    jsx('th', {
                      key: i,
                      className: 'text-center py-1.5 px-2 font-mono font-medium text-[12px] border-b border-(--ui-stroke-secondary) truncate max-w-[180px]',
                      title: m.id,
                      children: m.id.length > 30 ? m.id.slice(-30) : m.id
                    })
                  )
                ]
              })
            }),
            jsx('tbody', {
              children: rows.map((row, ri) =>
                jsx('tr', {
                  key: ri,
                  className: ri % 2 === 0 ? 'bg-(--chrome-background)' : '',
                  children: [
                    jsx('td', { className: 'py-1.5 px-2 text-(--ui-text-quaternary) font-medium whitespace-nowrap', children: row.label }),
                    ...models.map((m, ci) =>
                      jsx('td', {
                        key: ci,
                        className: 'py-1.5 px-2 text-center font-mono',
                        children: row.get(m)
                      })
                    )
                  ]
                })
              )
            })
          ]
        })
      })
    ]
  })
}

function BlogPage({ ctx }) {
  const [blogPosts, setBlogPosts] = useState([])
  const [loading, setLoading] = useState(true)

  const loadBlog = useCallback(async () => {
    try {
      const data = await api(ctx, 'GET', '/blog?limit=15')
      if (data && data.posts) {
        setBlogPosts(data.posts)
        // Mark as seen
        if (data.posts.length > 0) {
          try { localStorage.setItem('or-picker-blog-last', data.posts[0].link) } catch {}
        }
      }
    } catch {}
    setLoading(false)
  }, [ctx])

  useEffect(() => { loadBlog() }, [loadBlog])

  if (loading) return jsx('div', { className: 'flex items-center justify-center h-full text-(--ui-text-quaternary)', children: 'Loading news…' })

  return jsxs('div', {
    className: 'flex-1 overflow-y-auto p-4 space-y-3',
    children: blogPosts.length === 0
      ? jsx('div', { className: 'text-(--ui-text-quaternary) text-center py-8', children: 'No posts found' })
      : blogPosts.map((post, i) =>
          jsxs('div', {
            key: i,
            className: 'rounded-lg border border-(--ui-stroke-secondary) p-4 hover:bg-(--chrome-action-hover) transition-colors',
            children: [
              jsx('a', {
                href: post.link,
                target: '_blank',
                rel: 'noopener noreferrer',
                className: 'text-sm font-medium text-(--ui-accent, #60a5fa) hover:underline',
                children: post.title
              }),
              post.description && jsx('div', {
                className: 'text-xs text-(--ui-text-tertiary) leading-relaxed mt-1',
                children: post.description
              }),
              post.pubDate && jsx('div', {
                className: 'text-[10px] text-(--ui-text-quaternary) mt-2',
                children: post.pubDate.replace(/ \d{2}:\d{2}:\d{2} GMT/, '')
              })
            ]
          }, i)
        )
  })
}

export default {
  id: ID,
  name: 'OpenRouter Picker',
  defaultEnabled: true,
  register(ctx) {
    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: PAGE },
        render: () => jsx(ProfilePicker, { ctx })
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        data: { path: PAGE, label: 'OR Picker', codicon: 'list-unordered' }
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: ID + '.open',
          label: 'Open OpenRouter Picker',
          keywords: ['openrouter', 'models', 'picker'],
          run: () => host.navigate(PAGE)
        }
      }
    ])
  }
}
