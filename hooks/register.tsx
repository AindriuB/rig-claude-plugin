import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, Register } from 'claude-code'

import type {
  Detail,
  Finding,
  Move,
  NextItem,
  Row,
  Snapshot,
  StateInfo,
  TaskDetail,
  TimelineEvent,
  View,
  WorkflowMove,
} from '../types'

const PANE = 'rig-tasks'
const TITLE = 'Rig'
const REFRESH_MS = 20_000

// Change a tag when that value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const repoAtom = atom({ plugin: 'rig-tasks', key: 'repo' } as const, null, { shape: 'repo-1' })
const snapAtom = atom({ plugin: 'rig-tasks', key: 'snapshot' } as const, null, { shape: 'snapshot-3' })
const showDoneAtom = atom({ plugin: 'rig-tasks', key: 'showDone' } as const, false, { shape: 'show-done-1' })
const viewAtom = atom({ plugin: 'rig-tasks', key: 'view' } as const, 'tasks' as View, { shape: 'view-1' })
const selectedAtom = atom({ plugin: 'rig-tasks', key: 'selected' } as const, null, { shape: 'selected-1' })
const detailAtom = atom({ plugin: 'rig-tasks', key: 'detail' } as const, null, { shape: 'detail-2' })

// ---- reading rig ---------------------------------------------------------

type Ran = { exitCode: number; stdout: string; stderr: string }

// Runs rig, falling back to a login shell when the host's PATH lacks it.
async function rig($: Engine, args: string[], cwd: string): Promise<Ran> {
  try {
    return await $.process.run(['rig', ...args], { cwd, timeoutMs: 15_000 })
  } catch {
    return $.process.run(['/bin/sh', '-lc', 'exec rig "$@"', 'rig', ...args], { cwd, timeoutMs: 15_000 })
  }
}

function firstLine(r: Ran) {
  return (r.stderr || r.stdout).trim().split('\n')[0] || `rig exited ${r.exitCode}`
}

function json<T>(r: Ran, fallback: T): T {
  if (r.exitCode !== 0) return fallback
  try {
    return JSON.parse(r.stdout) as T
  } catch {
    return fallback
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : [])

type RawTask = {
  id: string
  short: string
  slug: string
  title: string
  state: string
  branch?: string
  body?: string
  parent?: string
  pr?: number
  openFindings?: number
  updated?: string
  counters?: Record<string, number>
  fields?: Record<string, unknown>
  workflow?: { name?: string }
}

type RawExplain = {
  name?: string
  initial?: string
  states?: (StateInfo & { name: string })[]
  moves?: { from?: string[]; to: string; gates?: { sentence?: string }[] }[]
}

type RawNext = {
  items?: {
    short: string
    slug: string
    state: string
    action?: string
    who?: string
    transitions?: { to: string; ok: boolean; failing?: unknown[] }[]
  }[]
}

type RawFinding = {
  short: string
  severity: string
  status: string
  summary: string
  path?: string
  fields?: { by?: string }
}

type RawEvent = { time: string; actor: string; kind: string; data?: Record<string, unknown> }

// Workflow states in the order a task walks them: breadth-first from the
// initial state along the moves, final states last.
function stateOrder(initial: string | undefined, states: Record<string, StateInfo>, moves: WorkflowMove[]) {
  const order: string[] = []
  const queue = initial ? [initial] : []
  while (queue.length > 0) {
    const s = queue.shift() as string
    if (order.includes(s)) continue
    order.push(s)
    for (const m of moves) if (m.from.includes(s) && !order.includes(m.to)) queue.push(m.to)
  }
  for (const s of Object.keys(states)) if (!order.includes(s)) order.push(s)
  return [...order.filter(s => !states[s]?.final), ...order.filter(s => states[s]?.final)]
}

// rig's --tree output is already in tree order; depth follows from parents.
function toRows(tasks: RawTask[]): Row[] {
  const depth = new Map<string, number>()
  return tasks.map(t => {
    const d = t.parent && depth.has(t.parent) ? (depth.get(t.parent) as number) + 1 : 0
    depth.set(t.id, d)
    return {
      id: t.id,
      short: t.short,
      slug: t.slug,
      title: t.title,
      state: t.state,
      depth: d,
      openFindings: t.openFindings ?? 0,
      depends: strings(t.fields?.depends),
      pr: t.pr,
      updated: t.updated ?? '',
    }
  })
}

function toNext(raw: RawNext): NextItem[] {
  return (raw.items ?? []).map(i => ({
    short: i.short,
    slug: i.slug,
    state: i.state,
    action: i.action ?? '',
    who: i.who ?? 'agent',
    moves: (i.transitions ?? []).map(
      (t): Move => ({
        to: t.to,
        ok: t.ok,
        failing: (t.failing ?? []).map(f =>
          typeof f === 'string' ? f : String((f as { sentence?: unknown })?.sentence ?? JSON.stringify(f)),
        ),
      }),
    ),
  }))
}

function toEvent(e: RawEvent): TimelineEvent {
  const d = e.data ?? {}
  const s = (k: string) => (d[k] === undefined ? '' : String(d[k]))
  const base = { time: e.time, actor: e.actor, kind: e.kind }
  switch (e.kind) {
    case 'created':
      return { ...base, text: 'created' }
    case 'transition':
      return {
        ...base,
        from: s('from'),
        to: s('to'),
        text: [d.pr ? `PR #${s('pr')}` : '', d.sha ? s('sha').slice(0, 8) : '', s('reason')].filter(Boolean).join(' · '),
      }
    case 'finding':
      return { ...base, text: `${s('short')} ${s('severity')} ${s('summary')}`.trim() }
    case 'finding-status':
      return { ...base, text: `${s('finding').slice(-4)} → ${s('status')}` }
    case 'note':
      return { ...base, text: s('text') }
    case 'count':
      return { ...base, text: `${s('counter')} +${s('by') || '1'}` }
    default:
      return { ...base, text: Object.keys(d).length > 0 ? JSON.stringify(d).slice(0, 120) : '' }
  }
}

async function repoOf($: Engine) {
  return (await read($, repoAtom)) ?? (await $.session.cwd())
}

async function refreshDetail($: Engine) {
  const short = await read($, selectedAtom)
  if (!short) return
  const repo = await repoOf($)
  const [show, findings, log] = await Promise.all([
    rig($, ['task', 'show', short, '--json'], repo),
    rig($, ['finding', 'list', short, '--json'], repo),
    rig($, ['task', 'log', short, '--json'], repo),
  ])
  const at = await $.clock.now()
  let detail: Detail
  const t = json<RawTask | null>(show, null)
  if (!t) {
    detail = { short, findings: [], timeline: [], error: firstLine(show), at }
  } else {
    const f = t.fields ?? {}
    const task: TaskDetail = {
      short: t.short,
      slug: t.slug,
      title: t.title,
      state: t.state,
      branch: t.branch ?? '',
      body: t.body ?? '',
      pr: t.pr,
      spec: typeof f.spec === 'string' ? f.spec : undefined,
      acceptance: strings(f.acceptance),
      owns: strings(f.owns),
      counters: t.counters ?? {},
    }
    detail = {
      short,
      task,
      findings: json<RawFinding[]>(findings, []).map(
        (x): Finding => ({
          short: x.short,
          severity: x.severity,
          status: x.status,
          summary: x.summary,
          path: x.path,
          by: x.fields?.by,
        }),
      ),
      timeline: json<RawEvent[]>(log, []).map(toEvent),
      at,
    }
  }
  await update($, detailAtom, () => detail)
}

async function refresh($: Engine): Promise<Snapshot> {
  const repo = await repoOf($)
  const at = await $.clock.now()
  const [list, ex, nx] = await Promise.all([
    rig($, ['task', 'list', '--tree', '--all', '--json'], repo),
    rig($, ['workflow', 'explain', '--json'], repo),
    rig($, ['next', '--json'], repo),
  ])
  const empty: Snapshot = { repo, workflow: '', order: [], states: {}, rows: [], next: [], moves: [], at }
  let snap: Snapshot
  if (list.exitCode !== 0) {
    snap = { ...empty, error: firstLine(list) }
  } else {
    const tasks = json<RawTask[] | null>(list, null)
    if (!tasks) {
      snap = { ...empty, error: 'could not read rig task list output' }
    } else {
      const w = json<RawExplain>(ex, {})
      const states: Record<string, StateInfo> = {}
      for (const s of w.states ?? []) {
        const { name, ...info } = s
        states[name] = info
      }
      const moves: WorkflowMove[] = (w.moves ?? []).map(m => ({
        from: m.from ?? [],
        to: m.to,
        gates: (m.gates ?? []).map(g => g.sentence ?? '').filter(Boolean),
      }))
      snap = {
        ...empty,
        workflow: w.name ?? tasks[0]?.workflow?.name ?? '',
        order: stateOrder(w.initial, states, moves),
        states,
        moves,
        rows: toRows(tasks),
        next: toNext(json<RawNext>(nx, {})),
      }
    }
  }
  await update($, snapAtom, () => snap)
  await refreshDetail($)
  return snap
}

async function openTask($: Engine, short: string) {
  await update($, selectedAtom, () => short)
  await update($, viewAtom, (): View => 'task')
  await refreshDetail($)
}

// ---- look ----------------------------------------------------------------

type Kind = 'queued' | 'active' | 'review' | 'human' | 'done' | 'dropped'

function kindOf(name: string, info: StateInfo | undefined): Kind {
  if (info?.final) return info.drop ? 'dropped' : 'done'
  if (info?.who === 'human') return 'human'
  if (info?.shaBound) return 'review'
  if (info?.initial || name === 'planned' || name === 'intake') return 'queued'
  return 'active'
}

const LOOK: Record<Kind, { color: string; hex: string; glyph: string }> = {
  queued: { color: 'subtle', hex: '#8b949e', glyph: '○' },
  active: { color: 'suggestion', hex: '#4c8df6', glyph: '◐' },
  review: { color: 'permission', hex: '#a371f7', glyph: '◑' },
  human: { color: 'warning', hex: '#d29922', glyph: '◆' },
  done: { color: 'success', hex: '#3fb950', glyph: '●' },
  dropped: { color: 'inactive', hex: '#6e7681', glyph: '✕' },
}

const SEVERITY: Record<string, string> = { P1: 'error', P2: 'warning', P3: 'suggestion', STYLE: 'permission', SPEC: 'permission' }

function basename(p: string) {
  return p.replace(/\/+$/, '').split('/').pop() ?? p
}

function clockTime(ms: number) {
  const d = new Date(ms)
  return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')
}

function ago(iso: string, now: number) {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return ''
  const s = Math.max(0, Math.round((now - t) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

// Tree guides for rows already in tree order.
function guides(rows: Row[]): { lead: string; cont: string }[] {
  const isLast = rows.map((r, i) => {
    for (let j = i + 1; j < rows.length; j++) {
      const d = rows[j]?.depth ?? 0
      if (d < r.depth) return true
      if (d === r.depth) return false
    }
    return true
  })
  return rows.map((r, i) => {
    let lead = ''
    let cont = ''
    let need = r.depth - 1
    for (let j = i - 1; j >= 0 && need >= 1; j--) {
      const up = rows[j]
      if (up && up.depth === need) {
        lead = (isLast[j] ? '   ' : '│  ') + lead
        need--
      }
    }
    cont = lead
    if (r.depth > 0) {
      lead += isLast[i] ? '└─ ' : '├─ '
      cont += isLast[i] ? '   ' : '│  '
    }
    return { lead, cont }
  })
}

function barSvg(parts: { n: number; hex: string }[], total: number) {
  let x = 0
  const rects = parts
    .filter(p => p.n > 0)
    .map(p => {
      const w = (p.n / total) * 1000
      const r = `<rect x="${x.toFixed(1)}" y="0" width="${Math.max(0, w - 4).toFixed(1)}" height="10" rx="3" fill="${p.hex}"/>`
      x += w
      return r
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="10" viewBox="0 0 1000 10" preserveAspectRatio="none">${rects}</svg>`
}

// ---- the mod -------------------------------------------------------------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'rig-tasks',
      description: 'Show rig tasks and workflow in a pane (optional: a repository path)',
    })
    await $.command.register({
      name: 'rig-task',
      description: 'Inspect one rig task in the pane: /rig-task <task>',
    })
    const snap = await refresh($).catch(() => null)
    if (snap && !snap.error && snap.rows.length > 0) void $.ui.open({ id: PANE, title: TITLE })
    $.clock.every(REFRESH_MS, () => refresh($).then(() => undefined))

    return next(e)
  })

  on('command.run', { command: 'rig-tasks' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg) {
      const cwd = await $.session.cwd()
      const path = arg.startsWith('/') ? arg : `${cwd.replace(/\/+$/, '')}/${arg}`
      await update($, repoAtom, () => path)
      await update($, selectedAtom, () => null)
      await update($, detailAtom, () => null)
    }
    await update($, viewAtom, (): View => 'tasks')
    const snap = await refresh($)
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: snap.error ? `Rig: ${snap.error}` : `Rig pane opened for ${snap.repo}.` }
  })

  on('command.run', { command: 'rig-task' }, async ($, e) => {
    const short = e.args.trim()
    if (!short) return { text: 'Usage: /rig-task <task id, short id or slug>' }
    await openTask($, short)
    await $.ui.open({ id: PANE, title: TITLE })
    const d = await read($, detailAtom)
    return { text: d?.error ? `Rig: ${d.error}` : `Showing ${short} in the Rig pane.` }
  })

  // A rig command may move a task: redraw once it has run.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (/(^|[\s;&|(/])rig\s/.test(e.command)) void refresh($).catch(() => undefined)
    return ran
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button, Markdown, Progress } = els
    const Svg = 'Svg' in els ? els.Svg : undefined
    const snap = await read($, snapAtom)
    const view = await read($, viewAtom)
    const showDone = await read($, showDoneAtom)
    const selected = await read($, selectedAtom)
    const columns = Math.max(20, ((e.props as { bodyColumns?: number }).bodyColumns ?? 60) - 6)

    const look = (s: string) => LOOK[kindOf(s, snap?.states[s])]
    const pill = (key: string, text: string, color: string) => (
      <Text key={key} backgroundColor={color} color="inverseText">
        {` ${text} `}
      </Text>
    )
    const label = (text: string) => (
      <Text dimColor bold size="caption">
        {text.toUpperCase()}
      </Text>
    )
    const taskButton = (r: { short: string; slug: string }, prefix: string) => (
      <Button key={`${prefix}-${r.short}`} plain label={r.slug} onPress={() => openTask($, r.short)} />
    )

    const tab = (id: View, text: string, hotkey: string) => (
      <Button
        key={`tab-${id}`}
        label={text}
        hotkey={hotkey}
        variant={view === id ? 'primary' : 'secondary'}
        dimColor={view !== id}
        onPress={() => update($, viewAtom, (): View => id)}
      />
    )
    const tabs = (
      <Box flexDirection="row" columnGap={1} flexWrap="wrap">
        {tab('tasks', `Tasks${snap ? ` ${snap.rows.length}` : ''}`, '1')}
        {tab('next', `Next${snap ? ` ${snap.next.length}` : ''}`, '2')}
        {tab('workflow', 'Workflow', '3')}
        {selected ? tab('task', selected, '4') : null}
      </Box>
    )

    if (!snap || snap.error) {
      return (
        <Box flexDirection="column" gap={1}>
          {tabs}
          {snap?.error ? (
            <Box borderStyle="round" borderColor="error" paddingX={1} flexDirection="column">
              <Text color="error" bold>
                rig could not read this folder
              </Text>
              <Text>{snap.error}</Text>
              <Text dimColor>{snap.repo}</Text>
              <Text dimColor>Run /rig-tasks &lt;path&gt; to point at a rig repository.</Text>
            </Box>
          ) : (
            <Text dimColor>Reading rig…</Text>
          )}
        </Box>
      )
    }

    const isFinal = (s: string) => snap.states[s]?.final === true
    const bySlug = new Map(snap.rows.map(r => [r.slug, r]))
    const counts = new Map<string, number>()
    for (const r of snap.rows) counts.set(r.state, (counts.get(r.state) ?? 0) + 1)
    const order = [...snap.order, ...[...counts.keys()].filter(s => !snap.order.includes(s))]
    const present = order.filter(s => (counts.get(s) ?? 0) > 0)
    const total = Math.max(1, snap.rows.length)
    const done = snap.rows.filter(r => isFinal(r.state) && !snap.states[r.state]?.drop).length

    // ---- header card ----------------------------------------------------
    const parts = present.map(s => ({ s, n: counts.get(s) ?? 0, ...look(s) }))
    const bar = Svg ? (
      <Svg key="bar" source={barSvg(parts, total)} alt={parts.map(p => `${p.s} ${p.n}`).join(', ')} height={10} />
    ) : (
      <Text key="bar">
        {parts.map(p => (
          <Text key={`seg-${p.s}`} color={p.color}>
            {'█'.repeat(Math.max(1, Math.round((p.n / total) * columns)))}
          </Text>
        ))}
      </Text>
    )
    const header = (
      <Box borderStyle="round" borderColor="subtle" paddingX={1} flexDirection="column" gap={1}>
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Text wrap="truncate-end">
            <Text bold size="heading">
              {basename(snap.repo)}
            </Text>
            <Text dimColor>
              {'  '}
              {snap.workflow || 'rig'} · {snap.rows.length} tasks · {Math.round((done / total) * 100)}% done
            </Text>
          </Text>
          <Box flexDirection="row" columnGap={1} alignItems="center">
            <Text dimColor size="caption">
              {clockTime(snap.at)}
            </Text>
            <Button key="refresh" label="↻" plain dimColor hotkey="r" onPress={() => refresh($).then(() => undefined)} />
          </Box>
        </Box>
        {bar}
        <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
          {parts.map(p => (
            <Text key={`legend-${p.s}`}>
              <Text color={p.color}>{p.glyph}</Text> {p.s} <Text dimColor>{p.n}</Text>
            </Text>
          ))}
        </Box>
      </Box>
    )

    // ---- one task -------------------------------------------------------
    if (view === 'task') {
      const d = await read($, detailAtom)
      const t = d && d.short === selected ? d.task : undefined
      if (!d || d.short !== selected || !t) {
        return (
          <Box flexDirection="column" gap={1}>
            {tabs}
            {d?.error && d.short === selected ? (
              <Box borderStyle="round" borderColor="error" paddingX={1}>
                <Text color="error">{d.error}</Text>
              </Box>
            ) : (
              <Text dimColor>Reading {selected}…</Text>
            )}
          </Box>
        )
      }
      const row = snap.rows.find(r => r.short === t.short)
      const L = look(t.state)
      const info = snap.states[t.state]
      const nx = snap.next.find(n => n.short === t.short)
      const children = row ? snap.rows.filter(r => r.depth === row.depth + 1 && isChildOf(snap.rows, r, row)) : []
      const deps = (row?.depends ?? []).map(s => bySlug.get(s)).filter((r): r is Row => r !== undefined)
      const openF = d.findings.filter(f => f.status === 'open')

      // The states this task has walked through, then where it is now.
      const walked: string[] = []
      for (const ev of d.timeline) {
        if (ev.kind !== 'transition') continue
        if (ev.from && !walked.includes(ev.from)) walked.push(ev.from)
      }
      const path = [...walked.filter(s => s !== t.state), t.state]

      return (
        <Box flexDirection="column" gap={1}>
          {tabs}
          <Box borderStyle="round" borderColor={L.color} paddingX={1} flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text bold size="heading">
                {t.title}
              </Text>
              <Text dimColor wrap="truncate-end">
                {t.short} · {t.slug}
                {t.branch ? ` · ${t.branch}` : ''}
              </Text>
            </Box>
            <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={1}>
              {pill('state', `${L.glyph} ${t.state}`, L.color)}
              {info?.action ? (
                <Text key="next-action" dimColor>
                  next: {info.action} ({info.who ?? 'agent'})
                </Text>
              ) : null}
              {t.pr ? pill('pr', `PR #${t.pr}`, 'subtle') : null}
              {openF.length > 0 ? pill('findings', `⚑ ${openF.length} open`, 'error') : null}
              {Object.entries(t.counters).map(([k, v]) => pill(`counter-${k}`, `${k} ${v}`, 'subtle'))}
            </Box>
            <Text wrap="wrap">
              {path.map((s, i) => (
                <Text key={`step-${i}`}>
                  {i > 0 ? <Text dimColor> › </Text> : null}
                  {s === t.state ? (
                    <Text color={L.color} bold>
                      {L.glyph} {s}
                    </Text>
                  ) : (
                    <Text dimColor>✓ {s}</Text>
                  )}
                </Text>
              ))}
            </Text>
          </Box>

          {nx && nx.moves.length > 0 && (
            <Box flexDirection="column">
              {label('Can move to')}
              {nx.moves.map(m => (
                <Box key={`move-${m.to}`} flexDirection="column">
                  <Text>
                    <Text color={m.ok ? 'success' : 'error'}>{m.ok ? '✓' : '✗'}</Text>{' '}
                    <Text color={look(m.to).color} bold>
                      {m.to}
                    </Text>
                  </Text>
                  {m.failing.map((f, i) => (
                    <Text key={`fail-${m.to}-${i}`} dimColor wrap="wrap">
                      {'   '}
                      {f}
                    </Text>
                  ))}
                </Box>
              ))}
            </Box>
          )}

          {(deps.length > 0 || children.length > 0) && (
            <Box flexDirection="column">
              {deps.length > 0 && label('Depends on')}
              {deps.map(r => (
                <Box key={`deprow-${r.short}`} flexDirection="row" columnGap={1}>
                  <Text color={look(r.state).color}>{look(r.state).glyph}</Text>
                  {taskButton(r, 'dep')}
                  <Text dimColor>{r.state}</Text>
                </Box>
              ))}
              {children.length > 0 && label('Children')}
              {children.map(r => (
                <Box key={`childrow-${r.short}`} flexDirection="row" columnGap={1}>
                  <Text color={look(r.state).color}>{look(r.state).glyph}</Text>
                  {taskButton(r, 'child')}
                  <Text dimColor>{r.state}</Text>
                </Box>
              ))}
            </Box>
          )}

          {t.body && <Markdown key="body" text={t.body} />}

          {t.acceptance.length > 0 && (
            <Box flexDirection="column">
              {label(`Acceptance · ${t.acceptance.length}`)}
              {t.acceptance.map((a, i) => {
                const m = /^(AC\d+)\s+(.*)$/.exec(a)
                return (
                  <Text key={`ac-${i}`} wrap="wrap">
                    <Text color="suggestion" bold>
                      {m ? m[1] : `AC${i + 1}`}
                    </Text>{' '}
                    {m ? m[2] : a}
                  </Text>
                )
              })}
            </Box>
          )}

          {(t.spec || t.owns.length > 0) && (
            <Box flexDirection="column">
              {label('Files')}
              {t.spec ? (
                <Text dimColor wrap="truncate-middle">
                  spec {t.spec}
                </Text>
              ) : null}
              {t.owns.map((o, i) => (
                <Text key={`own-${i}`} dimColor wrap="truncate-middle">
                  owns {o}
                </Text>
              ))}
            </Box>
          )}

          {d.findings.length > 0 && (
            <Box flexDirection="column" gap={1}>
              {label(`Findings · ${openF.length} open of ${d.findings.length}`)}
              {d.findings.map(f => (
                <Box key={`finding-${f.short}`} flexDirection="column">
                  <Box flexDirection="row" columnGap={1}>
                    {pill(`sev-${f.short}`, f.severity, SEVERITY[f.severity] ?? 'subtle')}
                    <Text bold={f.status === 'open'} dimColor={f.status !== 'open'}>
                      {f.short} · {f.status}
                    </Text>
                    {f.by ? <Text dimColor>by {f.by}</Text> : null}
                  </Box>
                  <Text wrap="wrap" dimColor={f.status !== 'open'}>
                    {f.summary}
                  </Text>
                  {f.path ? (
                    <Text dimColor mono wrap="truncate-middle">
                      {f.path}
                    </Text>
                  ) : null}
                </Box>
              ))}
            </Box>
          )}

          {d.timeline.length > 0 && (
            <Box flexDirection="column">
              {label('History')}
              {[...d.timeline].reverse().map((ev, i) => (
                <Box key={`ev-${i}`} flexDirection="row" columnGap={1}>
                  <Text dimColor tabular>
                    {ago(ev.time, snap.at).padEnd(8)}
                  </Text>
                  <Text wrap="truncate-end">
                    {ev.kind === 'transition' ? (
                      <Text>
                        <Text color={look(ev.from ?? '').color}>{ev.from}</Text>
                        <Text dimColor> → </Text>
                        <Text color={look(ev.to ?? '').color} bold>
                          {ev.to}
                        </Text>
                      </Text>
                    ) : (
                      <Text color={ev.kind.startsWith('finding') ? 'error' : ev.kind === 'note' ? 'suggestion' : undefined}>
                        {ev.kind === 'note' ? '✎' : ev.kind.startsWith('finding') ? '⚑' : '·'} {ev.kind}
                      </Text>
                    )}
                    {ev.text ? <Text dimColor> {ev.text}</Text> : null}
                    <Text dimColor> · {ev.actor}</Text>
                  </Text>
                </Box>
              ))}
            </Box>
          )}
        </Box>
      )
    }

    // ---- next -----------------------------------------------------------
    if (view === 'next') {
      const mine = snap.next.filter(n => n.who === 'human')
      const agents = snap.next.filter(n => n.who !== 'human')
      const card = (n: NextItem) => {
        const L = look(n.state)
        const title = bySlug.get(n.slug)?.title
        return (
          <Box key={`card-${n.short}`} borderStyle="round" borderColor={L.color} paddingX={1} flexDirection="column">
            <Box flexDirection="row" justifyContent="space-between">
              <Box flexDirection="row" columnGap={1}>
                <Text color={L.color}>{L.glyph}</Text>
                {taskButton(n, 'next')}
              </Box>
              <Text color={L.color}>
                {n.state} → {n.action}
              </Text>
            </Box>
            {title ? (
              <Text dimColor wrap="truncate-end">
                {title}
              </Text>
            ) : null}
            <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
              {n.moves.map(m => (
                <Text key={`nm-${n.short}-${m.to}`} color={m.ok ? 'success' : 'inactive'}>
                  {m.ok ? '✓' : '✗'} {m.to}
                </Text>
              ))}
            </Box>
          </Box>
        )
      }
      return (
        <Box flexDirection="column" gap={1}>
          {tabs}
          {header}
          {snap.next.length === 0 && <Text dimColor>Nothing is ready to work on.</Text>}
          {mine.length > 0 && (
            <Box flexDirection="column" gap={1}>
              <Text color="warning" bold>
                ◆ Waiting on you · {mine.length}
              </Text>
              {mine.map(card)}
            </Box>
          )}
          {agents.length > 0 && (
            <Box flexDirection="column" gap={1}>
              {label(`Ready for agents · ${agents.length}`)}
              {agents.map(card)}
            </Box>
          )}
        </Box>
      )
    }

    // ---- workflow -------------------------------------------------------
    if (view === 'workflow') {
      return (
        <Box flexDirection="column" gap={1}>
          {tabs}
          {header}
          <Box flexDirection="column">
            {label('States')}
            {order.map(s => {
              const info = snap.states[s]
              const L = look(s)
              const n = counts.get(s) ?? 0
              return (
                <Box key={`wf-${s}`} flexDirection="column">
                  <Box flexDirection="row" justifyContent="space-between">
                    <Text dimColor={n === 0}>
                      <Text color={L.color}>{L.glyph}</Text> <Text bold>{s}</Text>
                      <Text dimColor>
                        {'  '}
                        {info?.final ? (info.drop ? 'final · dropped' : 'final') : `${info?.who ?? 'agent'} → ${info?.action ?? '—'}`}
                        {info?.shaBound ? ' · sha-bound' : ''}
                      </Text>
                    </Text>
                    <Text bold={n > 0} dimColor={n === 0} tabular>
                      {n}
                    </Text>
                  </Box>
                  {n > 0 ? <Progress key={`p-${s}`} label={s} value={n} max={total} valueText={`${n} of ${total}`} color={L.color} /> : null}
                </Box>
              )
            })}
          </Box>
          {snap.moves.length > 0 && (
            <Box flexDirection="column" gap={1}>
              {label(`Moves · ${snap.moves.length}`)}
              {snap.moves.map((m, i) => (
                <Box key={`wm-${i}`} flexDirection="column">
                  <Text wrap="wrap">
                    {m.from.length >= Object.keys(snap.states).length - 1 ? (
                      <Text dimColor>any state</Text>
                    ) : (
                      m.from.map((f, j) => (
                        <Text key={`wmf-${i}-${j}`}>
                          {j > 0 ? <Text dimColor>, </Text> : null}
                          <Text color={look(f).color}>{f}</Text>
                        </Text>
                      ))
                    )}
                    <Text dimColor> → </Text>
                    <Text color={look(m.to).color} bold>
                      {m.to}
                    </Text>
                  </Text>
                  {m.gates.length === 0 ? (
                    <Text dimColor>{'   '}no conditions</Text>
                  ) : (
                    m.gates.map((g, j) => (
                      <Text key={`wmg-${i}-${j}`} dimColor wrap="wrap">
                        {'   '}• {g}
                      </Text>
                    ))
                  )}
                </Box>
              ))}
            </Box>
          )}
        </Box>
      )
    }

    // ---- task tree ------------------------------------------------------
    // A finished task stays listed while something under it is still open.
    const keep = new Set<number>()
    snap.rows.forEach((r, i) => {
      if (!showDone && isFinal(r.state)) return
      keep.add(i)
      let d = r.depth
      for (let j = i - 1; j >= 0 && d > 0; j--) {
        const up = snap.rows[j]
        if (up && up.depth < d) {
          keep.add(j)
          d = up.depth
        }
      }
    })
    const shown = snap.rows.filter((_, i) => keep.has(i))
    const lines = guides(shown)
    const hidden = snap.rows.length - shown.length
    const waiting = snap.rows.filter(r => snap.states[r.state]?.who === 'human')

    return (
      <Box flexDirection="column" gap={1}>
        {tabs}
        {header}
        {waiting.length > 0 && (
          <Box borderStyle="round" borderColor="warning" paddingX={1} flexDirection="column">
            <Text color="warning" bold>
              ◆ Waiting on you · {waiting.length}
            </Text>
            {waiting.map(r => (
              <Box key={`waitrow-${r.short}`} flexDirection="row" columnGap={1}>
                {taskButton(r, 'wait')}
                <Text dimColor wrap="truncate-end">
                  {r.state} → {snap.states[r.state]?.action ?? '?'}
                  {r.pr ? ` · PR #${r.pr}` : ''}
                </Text>
              </Box>
            ))}
          </Box>
        )}
        <Box flexDirection="column">
          {label(showDone ? `All tasks · ${shown.length}` : `Open tasks · ${shown.length}`)}
          {shown.length === 0 && <Text dimColor>No open tasks. Nice.</Text>}
          {shown.map((r, i) => {
            const L = look(r.state)
            const g = lines[i] ?? { lead: '', cont: '' }
            const fin = isFinal(r.state)
            const blockers = r.depends.filter(dep => {
              const t = bySlug.get(dep)
              return t !== undefined && !isFinal(t.state)
            })
            return (
              <Box key={`row-${r.id}`} flexDirection="column">
                <Box flexDirection="row" justifyContent="space-between">
                  <Box flexDirection="row" flexShrink={1}>
                    <Text dimColor>{g.lead}</Text>
                    <Text color={L.color}>{L.glyph} </Text>
                    {taskButton(r, 'row')}
                    {r.openFindings > 0 ? <Text color="error"> ⚑{r.openFindings}</Text> : null}
                    {r.pr ? <Text dimColor> #{r.pr}</Text> : null}
                  </Box>
                  <Text color={L.color} dimColor={fin}>
                    {r.state}
                  </Text>
                </Box>
                <Text dimColor wrap="truncate-end">
                  {g.cont}
                  {'  '}
                  {r.title}
                  {blockers.length > 0 ? <Text color="warning"> · waits on {blockers.join(', ')}</Text> : null}
                </Text>
              </Box>
            )
          })}
        </Box>
        <Box flexDirection="row">
          <Button
            key="done"
            label={showDone ? 'Hide finished' : `Show finished${hidden > 0 ? ` · ${hidden}` : ''}`}
            hotkey="f"
            plain
            dimColor
            onPress={() => update($, showDoneAtom, v => !v)}
          />
        </Box>
      </Box>
    )
  })
}

// True when `child` sits under `parent` in rig's tree order.
function isChildOf(rows: Row[], child: Row, parent: Row) {
  const pi = rows.indexOf(parent)
  const ci = rows.indexOf(child)
  if (ci <= pi) return false
  for (let j = pi + 1; j < ci; j++) if ((rows[j]?.depth ?? 0) <= parent.depth) return false
  return true
}
