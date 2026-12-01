import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'rig-tasks',
  component: 'Pane',
  requestId: 'rig-tasks',
  props: {
    title: 'Rig',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop'] as const

const TASKS = [
  { id: 'A', short: 't-aaaa', slug: '1-parent', title: 'Parent task', state: 'merged', openFindings: 0, fields: {} },
  { id: 'B', short: 't-bbbb', slug: '2-child', title: 'Child task', state: 'implementing', parent: 'A', openFindings: 2, fields: { depends: ['3-other'] } },
  { id: 'C', short: 't-cccc', slug: '3-other', title: 'Other task', state: 'ready', pr: 12, openFindings: 0, fields: {} },
  { id: 'D', short: 't-dddd', slug: '4-done', title: 'Done task', state: 'merged', openFindings: 0, fields: {} },
]
const EXPLAIN = {
  name: 'kit-loop',
  initial: 'planned',
  states: [
    { name: 'planned', initial: true, who: 'agent', action: 'fanout' },
    { name: 'implementing', who: 'agent', action: 'review' },
    { name: 'ready', who: 'human', action: 'merge', shaBound: true },
    { name: 'merged', final: true },
  ],
  moves: [
    { from: ['planned'], to: 'implementing', gates: [{ sentence: 'needs every task in depends to be in merged' }] },
    { from: ['implementing'], to: 'ready', gates: [] },
    { from: ['ready'], to: 'merged', gates: [] },
  ],
}
const NEXT = {
  items: [
    { short: 't-cccc', slug: '3-other', state: 'ready', action: 'merge', who: 'human', transitions: [{ to: 'merged', ok: true, failing: [] }] },
  ],
}
const SHOW = {
  ...TASKS[1],
  branch: 'task/2-child',
  body: 'Make the child work.',
  counters: { rounds: 1 },
  fields: { depends: ['3-other'], acceptance: ['AC1 it works', 'AC2 it is tested'], owns: ['src/**'], spec: 'docs/x.md' },
}
const FINDINGS = [
  { short: 'f-1111', severity: 'P2', status: 'open', summary: 'An off-by-one in the loop', path: 'src/a.go:12', fields: { by: 'code-reviewer' } },
]
const LOG = [
  { time: '2026-11-30T10:00:00Z', actor: 'planner', kind: 'created', data: {} },
  { time: '2026-11-30T11:00:00Z', actor: 'orchestrator', kind: 'transition', data: { from: 'planned', to: 'implementing' } },
]

type Hooks = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[1]

const ran = (stdout: string, exitCode = 0) => ({
  value: { exitCode, stdout, stderr: exitCode ? stdout : '', isStdoutTruncated: false, isStderrTruncated: false },
})

function engine(on: Hooks, calls: string[][]) {
  mock.clock(on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => {
    const argv = e.argv.slice(1)
    calls.push(argv)
    const cmd = argv.slice(0, 2).join(' ')
    if (cmd === 'task list') return ran(JSON.stringify(TASKS))
    if (cmd === 'workflow explain') return ran(JSON.stringify(EXPLAIN))
    if (argv[0] === 'next') return ran(JSON.stringify(NEXT))
    if (cmd === 'task show') return ran(JSON.stringify(SHOW))
    if (cmd === 'finding list') return ran(JSON.stringify(FINDINGS))
    if (cmd === 'task log') return ran(JSON.stringify(LOG))
    return ran('unknown command', 2)
  })
}

test('the tree hides finished tasks but keeps an open child’s parent', async ($, on) => {
  const calls: string[][] = []
  engine(on, calls)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'row-t-aaaa' })).toBeDefined()
    expect(await ui.find({ key: 'row-t-bbbb' })).toBeDefined()
    expect(await ui.find({ key: 'row-t-dddd' })).toBeUndefined()
    expect(await ui.find({ key: 'wait-t-cccc' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /waits on 3-other/ })).toBeDefined()

    await ui.press({ key: 'done' })
    expect(await ui.find({ key: 'row-t-dddd' })).toBeDefined()
    await ui.press({ key: 'done' })
    await ui.unmount()
  }
  expect(calls.some(c => c.join(' ') === 'task list --tree --all --json')).toBe(true)
})

test('pressing a task opens its detail from rig’s JSON', async ($, on) => {
  const calls: string[][] = []
  engine(on, calls)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'row-t-bbbb' })
    expect(await ui.find({ type: 'Text', text: /^Child task$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /An off-by-one/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /it is tested/ })).toBeDefined()
    expect(await ui.find({ key: 'dep-t-cccc' })).toBeDefined()
    await ui.press({ key: 'tab-tasks' })
    await ui.unmount()
  }
  for (const sub of ['task show', 'finding list', 'task log']) {
    expect(calls.some(c => c.slice(0, 2).join(' ') === sub && c[2] === 't-bbbb' && c.includes('--json'))).toBe(true)
  }
})

test('the next and workflow views draw', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'tab-next' })
    expect(await ui.find({ type: 'Text', text: /Waiting on you · 1/ })).toBeDefined()
    expect(await ui.find({ key: 'next-t-cccc' })).toBeDefined()

    await ui.press({ key: 'tab-workflow' })
    expect(await ui.find({ type: 'Text', text: /needs every task in depends/ })).toBeDefined()
    await ui.press({ key: 'tab-tasks' })
    await ui.unmount()
  }
})

test('a folder rig cannot read shows the error', async ($, on) => {
  mock.clock(on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/nowhere' }))
  on('process.run', () => ran('rig: not a git repository', 1))
  await $.session.start({ cwd: '/nowhere', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /not a git repository/ })).toBeDefined()
  await ui.unmount()
})
