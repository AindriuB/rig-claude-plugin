export type StateInfo = {
  action?: string
  who?: string
  final?: boolean
  drop?: boolean
  initial?: boolean
  shaBound?: boolean
}

export type Row = {
  id: string
  short: string
  slug: string
  title: string
  state: string
  depth: number
  openFindings: number
  depends: string[]
  pr?: number
  updated: string
}

export type Move = { to: string; ok: boolean; failing: string[] }

export type NextItem = {
  short: string
  slug: string
  state: string
  action: string
  who: string
  moves: Move[]
}

export type WorkflowMove = { from: string[]; to: string; gates: string[] }

export type Snapshot = {
  repo: string
  workflow: string
  order: string[]
  states: Record<string, StateInfo>
  rows: Row[]
  next: NextItem[]
  moves: WorkflowMove[]
  error?: string
  at: number
}

export type View = 'tasks' | 'next' | 'workflow' | 'task'

export type Finding = {
  short: string
  severity: string
  status: string
  summary: string
  path?: string
  by?: string
}

export type TimelineEvent = {
  time: string
  actor: string
  kind: string
  text: string
  from?: string
  to?: string
}

export type TaskDetail = {
  short: string
  slug: string
  title: string
  state: string
  branch: string
  body: string
  pr?: number
  spec?: string
  acceptance: string[]
  owns: string[]
  counters: Record<string, number>
}

export type Detail = {
  short: string
  task?: TaskDetail
  findings: Finding[]
  timeline: TimelineEvent[]
  error?: string
  at: number
}

declare module 'claude-code' {
  interface PluginState {
    'rig-tasks': {
      repo: Shaped<string | null>
      snapshot: Shaped<Snapshot | null>
      showDone: Shaped<boolean>
      view: Shaped<View>
      selected: Shaped<string | null>
      detail: Shaped<Detail | null>
    }
  }
}
