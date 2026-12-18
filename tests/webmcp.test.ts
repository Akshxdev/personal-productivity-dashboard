import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine } from '../engine/engine'
import type { EngineOptions } from '../engine/engine'
import { createRouter } from '../engine/router.mjs'
import { startWorker } from '../engine/worker'
import type { WorkerScope } from '../engine/worker'
import type { EngineResponse } from '../engine/protocol'
import { callWebMcpTool, listWebMcpTools } from '../engine/webmcp-tools'
import type {
  WebMcpCallResult,
  WebMcpRouter,
} from '../engine/webmcp-tools'
import type { EngineWorkerPort } from '../src/api'
import {
  detectWebMcpMode,
  disableWebMcpBridge,
  enableWebMcpBridge,
  getWebMcpBridgeMode,
} from '../src/webmcp'
import { MemoryJournal, createStore } from './support/memory-journal'
import type { MemoryStore } from './support/memory-journal'
import { closeEngines, locks, makeId, sleep, track } from './support/harness'

const NOW = () => new Date(2026, 11, 4, 20, 0, 0)
const DAY = '2026-12-04'
const NEXT_DAY = '2026-12-05'

interface OpenRouter {
  close(): void
}

const openRouters: OpenRouter[] = []

afterEach(() => {
  for (const router of openRouters.splice(0)) router.close()
  closeEngines()
})

async function bootEngine(
  store: MemoryStore,
  extra: Partial<EngineOptions> = {},
): Promise<Engine> {
  const options: EngineOptions = {
    journal: new MemoryJournal(store),
    locks,
    clock: () => NOW().getTime(),
    makeId,
    checkpointIdleMs: 0,
    ...extra,
  }
  return track(await Engine.boot(options))
}

async function setup(): Promise<{
  store: MemoryStore
  engine: Engine
  router: any
}> {
  const store = createStore()
  const engine = await bootEngine(store)
  const router = await createRouter({ engine, now: NOW })
  openRouters.push(router as OpenRouter)
  return { store, engine, router }
}

async function callTool(
  router: WebMcpRouter,
  name: string,
  args?: unknown,
  confirmed = false,
): Promise<WebMcpCallResult> {
  return callWebMcpTool(router, {
    name,
    ...(args !== undefined ? { args } : {}),
    ...(confirmed ? { confirmed: true } : {}),
  })
}

function expectOk(result: WebMcpCallResult): any {
  if (!result.ok) {
    throw new Error(`expected ok result, got ${JSON.stringify(result)}`)
  }
  return result.result
}

function expectError(result: WebMcpCallResult): {
  status: number
  code: string
  message: string
  detail?: string
  prompt?: unknown
  blockCount?: number
} {
  if (result.ok) {
    throw new Error(`expected error result, got ${JSON.stringify(result)}`)
  }
  return {
    status: result.status,
    ...result.error,
  }
}

function fakePort(): {
  scope: WorkerScope
  responses: EngineResponse[]
  send: (data: unknown) => void
} {
  const responses: EngineResponse[] = []
  const listeners: ((event: MessageEvent) => void)[] = []
  const scope: WorkerScope = {
    postMessage(message: unknown) {
      responses.push(message as EngineResponse)
    },
    addEventListener(_type, listener) {
      listeners.push(listener)
    },
  }
  return {
    scope,
    responses,
    send(data: unknown) {
      for (const listener of listeners) listener({ data } as MessageEvent)
    },
  }
}

async function waitForResponse(
  responses: EngineResponse[],
  predicate: (response: EngineResponse) => boolean,
  label: string,
): Promise<EngineResponse> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const found = responses.find(predicate)
    if (found) return found
    await sleep(20)
  }
  throw new Error(`no ${label} response within 10 s`)
}

describe('webmcp tool registry', () => {
  it('lists the full dashboard surface with accurate annotations', () => {
    const tools = listWebMcpTools()
    const names = tools.map((tool) => tool.name)
    expect(names).toHaveLength(34)
    expect(new Set(names).size).toBe(34)
    expect(names).toEqual(
      expect.arrayContaining([
        'get_day_plan',
        'get_week_plan',
        'get_month_summary',
        'create_block',
        'update_block',
        'move_block',
        'remove_block',
        'set_day_off',
        'start_session',
        'stop_session',
        'start_urgent_block',
        'get_backlog',
        'send_block_to_backlog',
        'reschedule_backlog_item',
        'set_backlog_note',
        'drop_backlog_item',
        'get_habits',
        'create_habit',
        'tick_habit',
        'retire_habit',
        'get_ideas',
        'create_idea',
        'update_idea',
        'pick_idea_to_day',
        'reorder_ideas',
        'drop_idea',
        'list_notes',
        'get_note',
        'create_note',
        'set_note',
        'append_note',
        'delete_note',
        'query_log',
        'annotate_log_entry',
      ]),
    )
    expect(names).not.toContain('wipe')
    expect(names).not.toContain('import_archive')

    const destructive = tools.filter((tool) => tool.destructive).map((tool) => tool.name)
    expect(destructive.sort()).toEqual(
      ['delete_note', 'drop_backlog_item', 'drop_idea', 'remove_block', 'retire_habit'].sort(),
    )

    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: 'object' })
      expect(tool.annotations.untrustedContentHint).toBe(true)
      expect(tool.annotations.consequentialHint).toBe(!tool.annotations.readOnlyHint)
      expect(tool.description.length).toBeGreaterThan(10)
      expect(tool.annotations.destructiveHint).toBe(tool.destructive)
      if (tool.destructive) {
        expect(tool.annotations.readOnlyHint).toBe(false)
      }
    }

    const readOnlyNames = new Set([
      'get_day_plan',
      'get_week_plan',
      'get_month_summary',
      'get_backlog',
      'get_habits',
      'get_ideas',
      'list_notes',
      'get_note',
      'query_log',
    ])
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint).toBe(readOnlyNames.has(tool.name))
    }
  })

  it('rejects unknown tools, excluded destructive storage verbs and malformed arguments', async () => {
    const { router } = await setup()

    expect(expectError(await callTool(router, 'wipe')).code).toBe('unknown_tool')
    expect(expectError(await callTool(router, 'import_archive')).code).toBe('unknown_tool')
    expect(expectError(await callTool(router, 'not_a_tool')).code).toBe('unknown_tool')

    expect(expectError(await callTool(router, 'get_week_plan', {})).code).toBe(
      'invalid_arguments',
    )
    expect(
      expectError(await callTool(router, 'create_block', { day: DAY, startMin: 540, endMin: 600 }))
        .code,
    ).toBe('invalid_arguments')
    expect(
      expectError(await callTool(router, 'set_note', { day: DAY, markdown: 'x' })).code,
    ).toBe('invalid_arguments')
    expect(
      expectError(await callTool(router, 'query_log', { day: 'not-a-day' })).code,
    ).toBe('invalid_arguments')
    expect(
      expectError(
        await callTool(router, 'tick_habit', { habitId: 'h', day: DAY, ticked: 'yes' }),
      ).code,
    ).toBe('invalid_arguments')
    expect(expectError(await callTool(router, 'get_day_plan', 'not-an-object')).code).toBe(
      'invalid_arguments',
    )
  })
})

describe('webmcp schedule, sessions and urgent', () => {
  it('round-trips blocks, week/month reads, sessions and urgent starts', async () => {
    const { router } = await setup()

    const empty = expectOk(await callTool(router, 'get_day_plan', { day: DAY }))
    expect(empty.date).toBe(DAY)
    expect(empty.blocks).toEqual([])

    const block = expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 540,
        endMin: 600,
        title: 'Deep work',
      }),
    )
    expect(block.title).toBe('Deep work')

    const updated = expectOk(
      await callTool(router, 'update_block', {
        blockId: block.id,
        title: 'Deep work 2',
        endMin: 630,
      }),
    )
    expect(updated.title).toBe('Deep work 2')
    expect(updated.endMin).toBe(630)

    const moved = expectOk(
      await callTool(router, 'move_block', {
        blockId: block.id,
        day: NEXT_DAY,
        startMin: 600,
      }),
    )
    expect(moved.day).toBe(NEXT_DAY)
    expect(moved.startMin).toBe(600)
    expect(moved.endMin).toBe(690)

    const next = expectOk(await callTool(router, 'get_day_plan', { day: NEXT_DAY }))
    expect(next.blocks.map((entry: any) => entry.id)).toContain(block.id)

    const week = expectOk(await callTool(router, 'get_week_plan', { day: DAY }))
    expect(week.days).toHaveLength(7)

    const month = expectOk(await callTool(router, 'get_month_summary', { month: '2026-12' }))
    expect(month.month).toBe('2026-12')
    expect(month.days.length).toBeGreaterThan(0)

    const sessionBlock = expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 600,
        endMin: 660,
        title: 'Session work',
      }),
    )
    const started = expectOk(
      await callTool(router, 'start_session', { blockId: sessionBlock.id }),
    )
    expect(started.openSession.blockId).toBe(sessionBlock.id)
    const stopped = expectOk(
      await callTool(router, 'stop_session', { blockId: sessionBlock.id }),
    )
    expect(stopped.openSession).toBeNull()
    expect(stopped.sessions.some((entry: any) => entry.blockId === sessionBlock.id)).toBe(true)

    const urgent = expectOk(
      await callTool(router, 'start_urgent_block', {
        title: 'Urgent thing',
        interruptId: 'urgent-1',
      }),
    )
    expect(urgent.day.openSession.title).toBe('Urgent thing')
    const urgentBlockId = urgent.day.openSession.blockId
    const stoppedUrgent = expectOk(
      await callTool(router, 'stop_session', { blockId: urgentBlockId }),
    )
    expect(stoppedUrgent.openSession).toBeNull()

    const running = expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 1140,
        endMin: 1260,
        title: 'Running now',
      }),
    )
    expectOk(await callTool(router, 'start_session', { blockId: running.id }))
    const prompt = expectError(
      await callTool(router, 'start_urgent_block', {
        title: 'Take over',
        interruptId: 'urgent-2',
      }),
    )
    expect(prompt.status).toBe(409)
    expect(prompt.code).toBe('interruption_required')
    expect(prompt.prompt).toBeTruthy()

    const takeover = expectOk(
      await callTool(router, 'start_urgent_block', {
        title: 'Take over',
        interruptId: 'urgent-3',
        answer: 'end',
      }),
    )
    expect(takeover.interruption.resolution).toBe('end')
  })

  it('runs remove_block autonomously without a confirmation flag', async () => {
    const { router } = await setup()
    const block = expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 540,
        endMin: 600,
        title: 'Remove me',
      }),
    )

    expectOk(await callTool(router, 'remove_block', { blockId: block.id }))
    const gone = expectOk(await callTool(router, 'get_day_plan', { day: DAY }))
    expect(gone.blocks.map((entry: any) => entry.id)).not.toContain(block.id)
  })
})

describe('webmcp off days', () => {
  it('marks and resumes a day with block handling and agent provenance', async () => {
    const { router } = await setup()

    const block = expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 540,
        endMin: 600,
        title: 'Planned before off',
      }),
    )
    const refused = expectError(await callTool(router, 'set_day_off', { day: DAY, off: true }))
    expect(refused.status).toBe(409)
    expect(refused.code).toBe('day_has_blocks')
    expect((refused as any).blockCount).toBe(1)

    const marked = expectOk(
      await callTool(router, 'set_day_off', {
        day: DAY,
        off: true,
        movePlannedToBacklog: true,
      }),
    )
    expect(marked).toMatchObject({
      day: DAY,
      date: DAY,
      markedOff: true,
      movedToBacklog: 1,
      blocks: [],
    })

    const day = expectOk(await callTool(router, 'get_day_plan', { day: DAY }))
    expect(day.markedOff).toBe(true)
    expect(day.blocks).toEqual([])

    const blocked = expectError(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 660,
        endMin: 720,
        title: 'While off',
      }),
    )
    expect(blocked.status).toBe(409)
    expect(blocked.code).toBe('day_marked_off')

    const backlog = expectOk(await callTool(router, 'get_backlog'))
    expect(backlog.items).toHaveLength(1)
    expect(backlog.items[0]).toMatchObject({
      blockId: block.id,
      cause: 'interrupted',
      status: 'open',
    })

    const habits = expectOk(await callTool(router, 'get_habits', { day: DAY }))
    expect(habits.days.find((entry: any) => entry.day === DAY)).toMatchObject({
      markedOff: true,
      scheduled: false,
    })

    const log = expectOk(await callTool(router, 'query_log', { day: DAY }))
    const markedEntry = log.entries.find((entry: any) => entry.type === 'day_marked_off')
    expect(markedEntry).toMatchObject({ sentence: 'Marked day as off', actor: 'agent' })

    const raw = await router.handle({ method: 'GET', path: '/api/events' })
    const markedEvent = (raw.body.events as any[]).find(
      (event) => event.kind === 'day.marked_off',
    )
    expect(JSON.parse(markedEvent.payload)).toMatchObject({
      day: DAY,
      actor: 'agent',
    })

    const resumed = expectOk(await callTool(router, 'set_day_off', { day: DAY, off: false }))
    expect(resumed.markedOff).toBe(false)
    const resumedLog = expectOk(await callTool(router, 'query_log', { day: DAY }))
    const resumedEntry = resumedLog.entries.find(
      (entry: any) => entry.type === 'day_unmarked_off',
    )
    expect(resumedEntry).toMatchObject({ sentence: 'Resumed day', actor: 'agent' })

    expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 660,
        endMin: 720,
        title: 'After resume',
      }),
    )
  })

  it('rejects malformed arguments', async () => {
    const { router } = await setup()
    expect(expectError(await callTool(router, 'set_day_off', { day: DAY })).code).toBe(
      'invalid_arguments',
    )
    expect(
      expectError(await callTool(router, 'set_day_off', { day: DAY, off: 'yes' })).code,
    ).toBe('invalid_arguments')
    expect(
      expectError(
        await callTool(router, 'set_day_off', {
          day: 'not-a-day',
          off: true,
        }),
      ).code,
    ).toBe('invalid_arguments')
  })
})

describe('webmcp backlog', () => {
  it('reads, notes, reschedules and drops autonomously', async () => {
    const { router } = await setup()
    const first = expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 540,
        endMin: 600,
        title: 'Slipped',
      }),
    )
    const entered = expectOk(
      await callTool(router, 'send_block_to_backlog', { blockId: first.id }),
    )
    const item = entered.item
    expect(item.blockId).toBe(first.id)
    expect(item.status).toBe('open')
    expect(item.cause).toBe('interrupted')

    const listed = expectOk(await callTool(router, 'get_backlog'))
    expect(listed.items.map((entry: any) => entry.id)).toContain(item.id)

    const noted = expectOk(
      await callTool(router, 'set_backlog_note', {
        backlogId: item.id,
        note: 'Waited on review',
      }),
    )
    expect(noted.note).toBe('Waited on review')

    const rescheduled = expectOk(
      await callTool(router, 'reschedule_backlog_item', {
        backlogId: item.id,
        day: NEXT_DAY,
        startMin: 600,
      }),
    )
    expect(rescheduled.item.status).toBe('rescheduled')
    expect(rescheduled.item.note).toBe('Waited on review')
    expect(rescheduled.block.day).toBe(NEXT_DAY)

    const second = expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 660,
        endMin: 720,
        title: 'Drop me',
      }),
    )
    const secondItem = expectOk(
      await callTool(router, 'send_block_to_backlog', { blockId: second.id }),
    ).item
    const dropped = expectOk(
      await callTool(router, 'drop_backlog_item', {
        backlogId: secondItem.id,
        reason: 'No longer relevant',
      }),
    )
    expect(dropped.status).toBe('dropped')
    expect(dropped.dropReason).toBe('No longer relevant')
  })
})

describe('webmcp habits', () => {
  it('creates, ticks, untick and retires autonomously', async () => {
    const { router } = await setup()
    const habit = expectOk(await callTool(router, 'create_habit', { title: 'Read' }))
    expect(habit.title).toBe('Read')

    const ticked = expectOk(
      await callTool(router, 'tick_habit', { habitId: habit.id, day: DAY }),
    )
    expect(ticked.habits[0].ticks).toEqual([DAY])

    const unticked = expectOk(
      await callTool(router, 'tick_habit', {
        habitId: habit.id,
        day: DAY,
        ticked: false,
      }),
    )
    expect(unticked.habits[0].ticks).toEqual([])

    expectOk(await callTool(router, 'tick_habit', { habitId: habit.id, day: DAY }))
    const surface = expectOk(await callTool(router, 'get_habits', { day: DAY }))
    expect(surface.habits[0].ticks).toEqual([DAY])

    const retired = expectOk(
      await callTool(router, 'retire_habit', { habitId: habit.id }),
    )
    expect(retired.retiredAt).toEqual(expect.any(String))
  })
})

describe('webmcp ideas', () => {
  it('creates, updates, reorders, picks and drops autonomously', async () => {
    const { router } = await setup()
    const first = expectOk(
      await callTool(router, 'create_idea', {
        title: 'Idea one',
        body: 'Some detail',
        tags: ['now', 'later'],
      }),
    )
    const second = expectOk(await callTool(router, 'create_idea', { title: 'Idea two' }))

    const updated = expectOk(
      await callTool(router, 'update_idea', {
        ideaId: first.id,
        title: 'Idea one updated',
        status: 'done',
        actionTaken: 'Shipped',
        tags: ['now'],
      }),
    )
    expect(updated.title).toBe('Idea one updated')
    expect(updated.status).toBe('done')
    expect(updated.actionTaken).toBe('Shipped')
    expect(updated.tags).toEqual(['now'])

    const bypass = expectError(
      await callTool(router, 'update_idea', {
        ideaId: first.id,
        status: 'dropped',
      }),
    )
    expect(bypass.code).toBe('invalid_arguments')

    const reordered = expectOk(
      await callTool(router, 'reorder_ideas', { order: [second.id, first.id] }),
    )
    expect(reordered.ideas.map((idea: any) => idea.id)).toEqual([second.id, first.id])

    const picked = expectOk(
      await callTool(router, 'pick_idea_to_day', { ideaId: second.id, day: DAY }),
    )
    expect(picked.block.ideaId).toBe(second.id)
    expect(picked.block.title).toBe('Idea two')

    const listed = expectOk(await callTool(router, 'get_ideas'))
    expect(listed.ideas).toHaveLength(2)

    const dropped = expectOk(
      await callTool(router, 'drop_idea', { ideaId: second.id, reason: 'Not doing it' }),
    )
    expect(dropped.status).toBe('dropped')
    expect(dropped.dropReason).toBe('Not doing it')
  })
})

describe('webmcp notes and log', () => {
  it('guards note writes with baseUpdatedAt and reports a clear 409 conflict', async () => {
    const { router } = await setup()
    const empty = expectOk(await callTool(router, 'get_note', { day: DAY }))
    expect(empty).toMatchObject({ date: DAY, markdown: '', updatedAt: null, saved: false })

    const missingBase = expectError(
      await callTool(router, 'set_note', { day: DAY, markdown: '# Day' }),
    )
    expect(missingBase.code).toBe('invalid_arguments')

    const saved = expectOk(
      await callTool(router, 'set_note', {
        day: DAY,
        markdown: '# Day',
        baseUpdatedAt: null,
      }),
    )
    expect(saved.markdown).toBe('# Day')
    expect(saved.saved).toBe(true)
    expect(typeof saved.updatedAt).toBe('string')

    const stale = expectError(
      await callTool(router, 'set_note', {
        day: DAY,
        markdown: 'stale overwrite',
        baseUpdatedAt: '2000-01-01T00:00:00.000Z',
      }),
    )
    expect(stale.status).toBe(409)
    expect(stale.code).toBe('note_conflict')
    expect(stale.message).toContain('get_note')

    const unchanged = expectOk(await callTool(router, 'get_note', { day: DAY }))
    expect(unchanged.markdown).toBe('# Day')

    const appended = expectOk(
      await callTool(router, 'append_note', { day: DAY, text: '- [ ] second line' }),
    )
    expect(appended.markdown).toBe('# Day\n- [ ] second line')
    expect(appended.updatedAt).not.toBe(saved.updatedAt)

    // A write between append_note's read and its guarded PUT is refused.
    const racing: WebMcpRouter = {
      async handle(request) {
        if (request.method === 'GET' && request.path.startsWith('/api/notes/')) {
          const read = await router.handle(request)
          await router.handle({
            method: 'PUT',
            path: request.path,
            body: { markdown: 'changed elsewhere' },
          })
          return read
        }
        return router.handle(request)
      },
    }
    const raced = expectError(
      await callTool(racing, 'append_note', { day: DAY, text: 'lost write' }),
    )
    expect(raced.status).toBe(409)
    expect(raced.code).toBe('note_conflict')
    const finalNote = expectOk(await callTool(router, 'get_note', { day: DAY }))
    expect(finalNote.markdown).toBe('changed elsewhere')
  })

  it('lists, creates, edits and deletes independent notes per day', async () => {
    const { router } = await setup()
    const created = expectOk(
      await callTool(router, 'create_note', {
        day: DAY,
        title: 'Train of thought',
        markdown: '- [ ] first line',
      }),
    )
    expect(created.note).toMatchObject({
      date: DAY,
      title: 'Train of thought',
      markdown: '- [ ] first line',
      saved: true,
    })
    const noteId = created.note.id as string

    const second = expectOk(
      await callTool(router, 'create_note', { day: DAY, markdown: 'another note' }),
    )
    expect(second.note.id).not.toBe(noteId)

    const listed = expectOk(await callTool(router, 'list_notes', { day: DAY }))
    expect(listed.notes.map((note: { id: string }) => note.id)).toEqual([
      second.note.id,
      noteId,
    ])

    const read = expectOk(await callTool(router, 'get_note', { noteId }))
    expect(read).toMatchObject({ id: noteId, title: 'Train of thought' })

    const saved = expectOk(
      await callTool(router, 'set_note', {
        noteId,
        markdown: 'replaced',
        title: 'Renamed',
        baseUpdatedAt: created.note.updatedAt,
      }),
    )
    expect(saved).toMatchObject({ id: noteId, title: 'Renamed', markdown: 'replaced' })

    const appended = expectOk(
      await callTool(router, 'append_note', { noteId, text: ' and more' }),
    )
    expect(appended).toMatchObject({ id: noteId, markdown: 'replaced\n and more' })

    const deleted = expectOk(await callTool(router, 'delete_note', { noteId: second.note.id }))
    expect(deleted).toEqual({ deleted: true, id: second.note.id })
    const missing = expectError(await callTool(router, 'get_note', { noteId: second.note.id }))
    expect(missing.status).toBe(404)

    const remaining = expectOk(await callTool(router, 'list_notes', {}))
    expect(remaining.notes.map((note: { id: string }) => note.id)).toEqual([noteId])
  })

  it('queries, filters, windows and annotates the day log', async () => {
    const { router } = await setup()
    const block = expectOk(
      await callTool(router, 'create_block', {
        day: DAY,
        startMin: 540,
        endMin: 600,
        title: 'Logged work',
      }),
    )
    expectOk(await callTool(router, 'start_session', { blockId: block.id }))
    expectOk(await callTool(router, 'stop_session', { blockId: block.id }))

    const log = expectOk(await callTool(router, 'query_log', { day: DAY }))
    expect(log.date).toBe(DAY)
    expect(log.entries.length).toBeGreaterThanOrEqual(3)
    expect(log.total).toBe(log.entries.length)
    expect(log.entries.every((entry: any) => entry.actor === 'agent')).toBe(true)

    const sessions = expectOk(await callTool(router, 'query_log', { day: DAY, filter: 'sessions' }))
    expect(sessions.matched).toBeGreaterThanOrEqual(2)
    expect(sessions.hidden).toBe(sessions.total - sessions.matched)
    expect(sessions.entries.every((entry: any) => entry.type.startsWith('session_'))).toBe(true)

    const limited = expectOk(
      await callTool(router, 'query_log', { day: DAY, limit: 1, offset: 1 }),
    )
    expect(limited.entries).toHaveLength(1)
    expect(limited.offset).toBe(1)
    expect(limited.limit).toBe(1)

    const target = log.entries[0]
    const annotated = expectOk(
      await callTool(router, 'annotate_log_entry', {
        eventId: target.id,
        text: '  reviewed this  ',
        annotationId: 'note-1',
      }),
    )
    expect(
      annotated.entries.some(
        (entry: any) => entry.annotation && entry.annotation.text === 'reviewed this',
      ),
    ).toBe(true)

    const invalid = expectError(
      await callTool(router, 'annotate_log_entry', { eventId: target.id, text: '   ' }),
    )
    expect(invalid.status).toBe(400)
    expect(invalid.code).toBe('invalid_annotation')
  })
})

describe('webmcp worker protocol and live notifications', () => {
  it('lists tools and commits writes with the same events-appended notices', async () => {
    const store = createStore()
    const { scope, responses, send } = fakePort()
    const channelNotices: { name: string; message: unknown }[] = []
    startWorker(scope, async (post) => {
      const engine = await Engine.boot({
        journal: new MemoryJournal(store),
        locks,
        clock: () => NOW().getTime(),
        makeId,
        checkpointIdleMs: 0,
        notify: (notice) => post(notice),
        channel: (name) => ({
          postMessage(message) {
            channelNotices.push({ name, message })
          },
          close() {},
        }),
      })
      track(engine)
      return engine
    })
    expect(await waitForResponse(responses, (row) => row.type === 'ready', 'ready')).toMatchObject(
      { type: 'ready' },
    )

    const ask = async (
      requestId: string,
      payload: Record<string, unknown>,
    ): Promise<EngineResponse> => {
      send({ ...payload, requestId })
      return waitForResponse(
        responses,
        (row) => 'requestId' in row && row.requestId === requestId,
        requestId,
      )
    }

    const listed = (await ask('list-1', { type: 'webmcp-list' })) as {
      type: string
      value?: { tools?: { name: string }[] }
    }
    expect(listed.type).toBe('result')
    expect(listed.value?.tools).toHaveLength(34)

    const created = (await ask('call-1', {
      type: 'webmcp-call',
      name: 'create_block',
      args: { day: '2099-01-02', startMin: 540, endMin: 600, title: 'Agent block' },
    })) as { type: string; value?: any }
    expect(created.value).toMatchObject({ ok: true, status: 201 })
    expect(created.value.result.title).toBe('Agent block')
    expect(store.bySeq.size).toBe(1)

    expect(
      responses.some((row) => row.type === 'events-appended' && row.lastSeq === 1),
    ).toBe(true)
    expect(
      channelNotices.some(
        (entry) =>
          entry.name === 'ppd' &&
          (entry.message as { type?: string }).type === 'events-appended',
      ),
    ).toBe(true)

    const removed = (await ask('call-2', {
      type: 'webmcp-call',
      name: 'remove_block',
      args: { blockId: created.value.result.id },
    })) as { value?: any }
    expect(removed.value).toMatchObject({ ok: true, status: 200 })
    expect(store.bySeq.size).toBe(2)

    const excluded = (await ask('call-3', {
      type: 'webmcp-call',
      name: 'wipe',
      args: {},
    })) as { value?: any }
    expect(excluded.value).toMatchObject({
      ok: false,
      status: 404,
      error: { code: 'unknown_tool' },
    })
    expect(store.bySeq.size).toBe(2)
  })
})


interface FakeBridgeElement {
  tagName: string
  src?: string
  attributes: Map<string, string>
  style: Record<string, string>
  onload?: (() => void) | null
  onerror?: (() => void) | null
  parentNode?: unknown
  addEventListener(type: string, listener: () => void): void
  setAttribute(name: string, value: string): void
  remove(): void
}

function bridgeToolPort(): EngineWorkerPort {
  const tools = listWebMcpTools()
  const listeners: ((event: MessageEvent) => void)[] = []
  return {
    postMessage(message: unknown) {
      const request = message as { type?: unknown; requestId?: unknown }
      if (request.type !== 'webmcp-list') return
      for (const listener of listeners) {
        listener({
          data: { type: 'result', requestId: request.requestId, value: { tools } },
        } as MessageEvent)
      }
    },
    addEventListener(_type: string, listener: (event: MessageEvent) => void) {
      listeners.push(listener)
    },
  } as unknown as EngineWorkerPort
}

function fakeBridgeDom(contextOn: 'document' | 'navigator', context: unknown) {
  const nav: { modelContext?: unknown } = {}
  const children: FakeBridgeElement[] = []
  let doc: Record<string, unknown> = {}

  const removeChild = (child: FakeBridgeElement) => {
    const index = children.indexOf(child)
    if (index >= 0) children.splice(index, 1)
    child.parentNode = null
  }
  const makeElement = (tag: string): FakeBridgeElement => {
    const listeners = new Map<string, (() => void)[]>()
    const element: FakeBridgeElement = {
      tagName: tag.toUpperCase(),
      attributes: new Map(),
      style: {},
      onload: null,
      onerror: null,
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? []
        list.push(listener)
        listeners.set(type, list)
      },
      setAttribute(name, value) {
        element.attributes.set(name, value)
        if (name === 'src') element.src = value
      },
      remove() {
        removeChild(element)
      },
    }
    return element
  }
  const body = {
    children,
    appendChild(child: FakeBridgeElement) {
      children.push(child)
      child.parentNode = body
      if (child.tagName === 'SCRIPT') {
        if (contextOn === 'navigator') nav.modelContext = context
        else doc.modelContext = context
        child.onload?.()
      }
    },
  }
  doc = {
    title: 'Personal Productivity',
    body,
    head: body,
    documentElement: body,
    createElement: makeElement,
    querySelectorAll(selector: string) {
      if (selector !== 'iframe[data-webmcp-relay]') return []
      return children.filter((child) => child.tagName === 'IFRAME')
    },
  }
  const win = {
    location: {
      protocol: 'https:',
      origin: 'https://ppd.example',
      href: 'https://ppd.example/dashboard',
    },
  }
  return { doc, nav, win, children }
}

describe('webmcp mode detection regressions', () => {
  afterEach(() => {
    disableWebMcpBridge()
    vi.unstubAllGlobals()
  })

  it('does not treat a navigator.modelContext stub without registerTool as native', () => {
    vi.stubGlobal('window', { location: { protocol: 'https:' } })
    vi.stubGlobal('document', {})
    vi.stubGlobal('navigator', { modelContext: {} })
    expect(detectWebMcpMode()).toBe('polyfill')
  })

  it('keeps reporting polyfill after the injected navigator.modelContext is disabled', async () => {
    const polyfill = { registerTool: vi.fn(() => undefined) }
    const dom = fakeBridgeDom('navigator', polyfill)
    vi.stubGlobal('window', dom.win)
    vi.stubGlobal('document', dom.doc)
    vi.stubGlobal('navigator', dom.nav)

    expect(detectWebMcpMode()).toBe('polyfill')
    await enableWebMcpBridge({ port: bridgeToolPort() })
    expect(getWebMcpBridgeMode()).toBe('polyfill')
    expect(polyfill.registerTool).toHaveBeenCalledTimes(34)

    disableWebMcpBridge()
    expect(getWebMcpBridgeMode()).toBeNull()
    expect(detectWebMcpMode()).toBe('polyfill')
  })
})

describe('webmcp actor provenance', () => {
  it('tags agent writes in the event payload and log, but leaves sweeps as user', async () => {
    const { router } = await setup()
    const block = expectOk(
      await callTool(router, 'create_block', {
        day: '2026-12-03',
        startMin: 540,
        endMin: 600,
        title: 'Yesterday work',
      }),
    )

    // A request whose route is a read still triggers the pre-route sweep: the
    // day that ended is sealed by the system, not by the agent.
    const sealedReply = await router.handle({
      method: 'GET',
      path: '/api/day/2026-12-03/log',
      actor: 'agent',
    })
    expect(sealedReply.status).toBe(200)
    const entries = sealedReply.body.entries as any[]
    const created = entries.find((entry) => entry.type === 'block_created')
    const sealed = entries.find((entry) => entry.type === 'day_sealed')
    expect(created.actor).toBe('agent')
    expect(sealed.actor).toBe('user')
    expect(created.subject?.label).toBe('Yesterday work')
    expect(block.id).toEqual(expect.any(String))

    const raw = router
      .serviceDb()
      .prepare("SELECT payload FROM events WHERE type = 'block_created'")
      .get()
    expect(JSON.parse(String(raw.payload))).toMatchObject({ actor: 'agent' })
    const sealPayload = router
      .serviceDb()
      .prepare("SELECT payload FROM events WHERE type = 'day_sealed'")
      .get()
    expect(JSON.parse(String(sealPayload.payload))).not.toHaveProperty('actor')

    // Human-prefixed router requests stay user even for the same write shape.
    const human = await router.handle({
      method: 'POST',
      path: '/api/ideas',
      body: { title: 'Human idea' },
    })
    expect(human.status).toBe(201)
    const humanLog = await router.handle({
      method: 'GET',
      path: '/api/day/2026-12-04/log',
    })
    const ideaEntry = (humanLog.body.entries as any[]).find(
      (entry) => entry.type === 'idea_created',
    )
    expect(ideaEntry.actor).toBe('user')
  })
})
