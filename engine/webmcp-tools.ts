import { filterLog, type LogFilter } from '../src/log'

/**
 * Tier 2 WebMCP tools: the dashboard's domain surface backed by the data
 * worker's own router. This module is lazily imported by `engine/worker.ts`
 * only when a `webmcp-list` or `webmcp-call` message arrives, so schemas and
 * descriptions ship in a separate worker chunk and never in the main IIFE
 * entry bundle. See ADR 0008.
 *
 * `wipe` and `import_archive` have no tool here on purpose: replacing or
 * erasing the whole record stays human-only. Destructive verbs execute
 * autonomously for an agent: they carry `destructiveHint: true` metadata, and
 * every write they make is tagged `actor: 'agent'` in its event payload so the
 * Activity Log shows who acted.
 */

export interface RouterReply {
  readonly status: number
  readonly body: unknown
  readonly transfer?: readonly Transferable[]
}

export interface WebMcpRouter {
  handle(request: {
    readonly method: string
    readonly path: string
    readonly body?: unknown
    readonly actor?: 'agent'
  }): Promise<RouterReply>
}

export interface WebMcpToolAnnotations {
  readonly readOnlyHint: boolean
  readonly consequentialHint: boolean
  readonly destructiveHint: boolean
  readonly untrustedContentHint: true
}

export interface WebMcpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly annotations: WebMcpToolAnnotations
  readonly destructive: boolean
  readonly confirm?: string
}

export interface WebMcpCallRequest {
  readonly name: string
  readonly args?: unknown
  readonly confirmed?: boolean
}

export interface WebMcpError {
  readonly code: string
  readonly message: string
  readonly detail?: string
  readonly prompt?: unknown
  readonly blockCount?: number
}

export type WebMcpCallResult =
  | { readonly ok: true; readonly status: number; readonly result: unknown }
  | { readonly ok: false; readonly status: number; readonly error: WebMcpError }

type Args = Record<string, unknown>
type ToolReply = RouterReply

interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly readOnly: boolean
  readonly destructive?: boolean
  readonly confirm?: string
  readonly run: (router: WebMcpRouter, args: Args) => Promise<ToolReply>
}

class InputError extends Error {}

function invalid(message: string): never {
  throw new InputError(message)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function argsRecord(args: unknown): Args {
  if (args === undefined) return {}
  if (!isRecord(args)) invalid('Arguments must be a JSON object.')
  return args
}

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

function isDayKeyString(value: string): boolean {
  const match = DAY_PATTERN.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(year, month - 1, day)
  return (
    parsed.getFullYear() === year &&
    parsed.getMonth() === month - 1 &&
    parsed.getDate() === day
  )
}

function isMonthOrDayKey(value: string): boolean {
  if (/^\d{4}-\d{2}$/.test(value)) {
    const month = Number(value.slice(5, 7))
    return month >= 1 && month <= 12
  }
  return isDayKeyString(value)
}

function requireString(args: Args, key: string): string {
  const value = args[key]
  if (typeof value !== 'string') invalid(`${key} must be a string.`)
  return value
}

function requireId(args: Args, key: string): string {
  const value = requireString(args, key)
  if (value.length === 0) invalid(`${key} must be a non-empty string.`)
  return value
}

function optionalString(args: Args, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') invalid(`${key} must be a string.`)
  return value
}

function requireInt(args: Args, key: string): number {
  const value = args[key]
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    invalid(`${key} must be a whole number.`)
  }
  return value
}

function optionalInt(args: Args, key: string): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    invalid(`${key} must be a whole number.`)
  }
  return value
}

function requireDay(args: Args, key = 'day'): string {
  const value = requireString(args, key)
  if (!isDayKeyString(value)) invalid(`${key} must be a YYYY-MM-DD date.`)
  return value
}

function optionalDay(args: Args, key = 'day'): string | undefined {
  const value = optionalString(args, key)
  if (value === undefined) return undefined
  if (!isDayKeyString(value)) invalid(`${key} must be a YYYY-MM-DD date.`)
  return value
}

function optionalEnum<T extends string>(
  args: Args,
  key: string,
  values: readonly T[],
): T | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    invalid(`${key} must be one of: ${values.join(', ')}.`)
  }
  return value as T
}

function optionalStringArray(args: Args, key: string): string[] | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    invalid(`${key} must be an array of strings.`)
  }
  return value as string[]
}

function call(
  router: WebMcpRouter,
  method: string,
  path: string,
  body?: unknown,
): Promise<RouterReply> {
  return router.handle({
    method,
    path,
    ...(body !== undefined ? { body } : {}),
    actor: 'agent',
  })
}

function schema(
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> {
  return {
    type: 'object',
    properties,
    required: [...required],
    additionalProperties: false,
  }
}

const dayProperty = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description: 'A local calendar day key in YYYY-MM-DD form.',
}

function idProperty(description: string): Record<string, unknown> {
  return { type: 'string', minLength: 1, description }
}

/* ------------------------------------------------------------------ */
/* Schedule / timeline                                                 */
/* ------------------------------------------------------------------ */

async function getDayPlan(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const day = optionalDay(args)
  const path = day === undefined ? '/api/blocks' : `/api/blocks?day=${encodeURIComponent(day)}`
  return call(router, 'GET', path)
}

async function getWeekPlan(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const day = requireDay(args)
  return call(router, 'GET', `/api/week/${encodeURIComponent(day)}`)
}

async function getMonthSummary(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const month = requireString(args, 'month')
  if (!isMonthOrDayKey(month)) invalid('month must be a YYYY-MM or YYYY-MM-DD key.')
  return call(router, 'GET', `/api/month/${encodeURIComponent(month)}`)
}

async function createBlock(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const day = requireDay(args)
  const startMin = requireInt(args, 'startMin')
  const endMin = requireInt(args, 'endMin')
  const title = requireString(args, 'title')
  return call(router, 'POST', '/api/blocks', { day, startMin, endMin, title })
}

async function updateBlock(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const blockId = requireId(args, 'blockId')
  const startMin = optionalInt(args, 'startMin')
  const endMin = optionalInt(args, 'endMin')
  const title = optionalString(args, 'title')
  if (startMin === undefined && endMin === undefined && title === undefined) {
    invalid('Send at least one of startMin, endMin or title.')
  }
  const body: Record<string, unknown> = {}
  if (startMin !== undefined) body.startMin = startMin
  if (endMin !== undefined) body.endMin = endMin
  if (title !== undefined) body.title = title
  return call(router, 'PATCH', `/api/blocks/${encodeURIComponent(blockId)}`, body)
}

async function moveBlock(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const blockId = requireId(args, 'blockId')
  const day = requireDay(args)
  const startMin = optionalInt(args, 'startMin')
  return call(router, 'POST', `/api/blocks/${encodeURIComponent(blockId)}/move`, {
    day,
    ...(startMin !== undefined ? { startMin } : {}),
  })
}

async function removeBlock(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const blockId = requireId(args, 'blockId')
  return call(router, 'DELETE', `/api/blocks/${encodeURIComponent(blockId)}`)
}

async function setDayOff(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const day = requireDay(args)
  const rawOff = args.off
  if (typeof rawOff !== 'boolean') invalid('off must be true or false.')
  const rawMove = args.movePlannedToBacklog
  if (rawMove !== undefined && typeof rawMove !== 'boolean') {
    invalid('movePlannedToBacklog must be true or false.')
  }
  return call(router, 'POST', `/api/day/${encodeURIComponent(day)}/off`, {
    off: rawOff,
    ...(rawMove !== undefined ? { movePlannedToBacklog: rawMove } : {}),
  })
}

/* ------------------------------------------------------------------ */
/* Sessions & urgent                                                   */
/* ------------------------------------------------------------------ */

async function startSession(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const blockId = requireId(args, 'blockId')
  return call(router, 'POST', `/api/blocks/${encodeURIComponent(blockId)}/start`)
}

async function stopSession(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const blockId = requireId(args, 'blockId')
  return call(router, 'POST', `/api/blocks/${encodeURIComponent(blockId)}/stop`)
}

async function startUrgentBlock(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const title = requireString(args, 'title')
  if (title.trim().length === 0) invalid('title must not be blank.')
  const interruptId = optionalString(args, 'interruptId')
  const durationMinutes = optionalInt(args, 'durationMinutes')
  const answer = optionalEnum(args, 'answer', ['reschedule', 'backlog', 'end', 'keep'])
  const startMin = optionalInt(args, 'startMin')
  return call(router, 'POST', '/api/urgent', {
    title,
    ...(interruptId !== undefined ? { interruptId } : {}),
    ...(durationMinutes !== undefined ? { durationMinutes } : {}),
    ...(answer !== undefined ? { answer } : {}),
    ...(startMin !== undefined ? { startMin } : {}),
  })
}

/* ------------------------------------------------------------------ */
/* Backlog                                                             */
/* ------------------------------------------------------------------ */

async function getBacklog(router: WebMcpRouter): Promise<ToolReply> {
  return call(router, 'GET', '/api/backlog')
}

async function sendBlockToBacklog(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const blockId = requireId(args, 'blockId')
  return call(router, 'POST', `/api/blocks/${encodeURIComponent(blockId)}/interrupt`)
}

async function rescheduleBacklogItem(
  router: WebMcpRouter,
  args: Args,
): Promise<ToolReply> {
  const backlogId = requireId(args, 'backlogId')
  const day = requireDay(args)
  const startMin = optionalInt(args, 'startMin')
  return call(router, 'POST', `/api/backlog/${encodeURIComponent(backlogId)}/reschedule`, {
    day,
    ...(startMin !== undefined ? { startMin } : {}),
  })
}

async function setBacklogNote(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const backlogId = requireId(args, 'backlogId')
  const note = requireString(args, 'note')
  return call(router, 'PATCH', `/api/backlog/${encodeURIComponent(backlogId)}`, { note })
}

async function dropBacklogItem(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const backlogId = requireId(args, 'backlogId')
  const reason = requireString(args, 'reason')
  return call(router, 'POST', `/api/backlog/${encodeURIComponent(backlogId)}/drop`, {
    reason,
  })
}

/* ------------------------------------------------------------------ */
/* Habits                                                              */
/* ------------------------------------------------------------------ */

async function getHabits(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const day = optionalDay(args)
  const path = day === undefined ? '/api/habits' : `/api/habits?day=${encodeURIComponent(day)}`
  return call(router, 'GET', path)
}

async function createHabit(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const title = requireString(args, 'title')
  return call(router, 'POST', '/api/habits', { title })
}

async function tickHabit(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const habitId = requireId(args, 'habitId')
  const day = requireDay(args)
  const rawTicked = args.ticked
  if (rawTicked !== undefined && typeof rawTicked !== 'boolean') {
    invalid('ticked must be true or false.')
  }
  const ticked = rawTicked === undefined ? true : rawTicked
  return call(router, 'POST', '/api/habits/ticks', { habitId, day, ticked })
}

async function retireHabit(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const habitId = requireId(args, 'habitId')
  return call(router, 'PATCH', `/api/habits/${encodeURIComponent(habitId)}`, {
    retire: true,
  })
}

/* ------------------------------------------------------------------ */
/* Ideas                                                               */
/* ------------------------------------------------------------------ */

async function getIdeas(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const status = optionalEnum(args, 'status', ['all', 'open', 'done', 'dropped'])
  const path =
    status === undefined || status === 'all'
      ? '/api/ideas'
      : `/api/ideas?status=${encodeURIComponent(status)}`
  return call(router, 'GET', path)
}

async function createIdea(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const title = requireString(args, 'title')
  const body = optionalString(args, 'body')
  const tags = optionalStringArray(args, 'tags')
  return call(router, 'POST', '/api/ideas', {
    title,
    ...(body !== undefined ? { body } : {}),
    ...(tags !== undefined ? { tags } : {}),
  })
}

async function updateIdea(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const ideaId = requireId(args, 'ideaId')
  const title = optionalString(args, 'title')
  const body = optionalString(args, 'body')
  const status = optionalEnum(args, 'status', ['open', 'done', 'dropped'])
  const actionTaken = optionalString(args, 'actionTaken')
  const tags = optionalStringArray(args, 'tags')
  if (status === 'dropped') {
    invalid('update_idea cannot drop an idea; use drop_idea with a reason.')
  }
  if (
    title === undefined &&
    body === undefined &&
    status === undefined &&
    actionTaken === undefined &&
    tags === undefined
  ) {
    invalid('Send at least one of title, body, status, actionTaken or tags.')
  }
  const patch: Record<string, unknown> = {}
  if (title !== undefined) patch.title = title
  if (body !== undefined) patch.body = body
  if (status !== undefined) patch.status = status
  if (actionTaken !== undefined) patch.actionTaken = actionTaken
  if (tags !== undefined) patch.tags = tags
  return call(router, 'PATCH', `/api/ideas/${encodeURIComponent(ideaId)}`, patch)
}

async function pickIdeaToDay(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const ideaId = requireId(args, 'ideaId')
  const day = requireDay(args)
  const startMin = optionalInt(args, 'startMin')
  return call(router, 'POST', `/api/ideas/${encodeURIComponent(ideaId)}/pick`, {
    day,
    ...(startMin !== undefined ? { startMin } : {}),
  })
}

async function reorderIdeas(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const order = optionalStringArray(args, 'order')
  if (order === undefined) invalid('order must be an array of idea ids.')
  if (order.some((id) => id.length === 0)) invalid('every entry in order must be a non-empty id.')
  return call(router, 'POST', '/api/ideas/reorder', { order })
}

async function dropIdea(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const ideaId = requireId(args, 'ideaId')
  const reason = requireString(args, 'reason')
  return call(router, 'PATCH', `/api/ideas/${encodeURIComponent(ideaId)}`, {
    status: 'dropped',
    reason,
  })
}

/* ------------------------------------------------------------------ */
/* Notes                                                               */
/* ------------------------------------------------------------------ */

async function listNotes(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const day = optionalDay(args)
  const path = day === undefined ? '/api/notes' : `/api/notes?day=${encodeURIComponent(day)}`
  return call(router, 'GET', path)
}

async function getNote(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  if (args.noteId !== undefined) {
    const noteId = requireId(args, 'noteId')
    return call(router, 'GET', `/api/notes/items/${encodeURIComponent(noteId)}`)
  }
  const day = requireDay(args)
  return call(router, 'GET', `/api/notes/${encodeURIComponent(day)}`)
}

async function createNote(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const day = requireDay(args)
  const markdown = requireString(args, 'markdown')
  const title = optionalString(args, 'title')
  return call(router, 'POST', '/api/notes', {
    day,
    markdown,
    ...(title !== undefined ? { title } : {}),
  })
}

async function setNote(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const markdown = requireString(args, 'markdown')
  const title = optionalString(args, 'title')
  if (!Object.prototype.hasOwnProperty.call(args, 'baseUpdatedAt')) {
    invalid(
      'baseUpdatedAt is required so a stale write cannot overwrite a newer note; call get_note and pass its updatedAt, or null for a new note.',
    )
  }
  const baseUpdatedAt = args.baseUpdatedAt
  if (baseUpdatedAt !== null && typeof baseUpdatedAt !== 'string') {
    invalid('baseUpdatedAt must be a string or null.')
  }
  if (args.noteId !== undefined) {
    const noteId = requireId(args, 'noteId')
    return call(router, 'PUT', `/api/notes/items/${encodeURIComponent(noteId)}`, {
      markdown,
      ...(title !== undefined ? { title } : {}),
      baseUpdatedAt,
    })
  }
  const day = requireDay(args)
  return call(router, 'PUT', `/api/notes/${encodeURIComponent(day)}`, {
    markdown,
    ...(title !== undefined ? { title } : {}),
    baseUpdatedAt,
  })
}

async function appendNote(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const text = requireString(args, 'text')
  if (text.length === 0) invalid('text must be a non-empty string.')
  const byId = args.noteId !== undefined
  const path = byId
    ? `/api/notes/items/${encodeURIComponent(requireId(args, 'noteId'))}`
    : `/api/notes/${encodeURIComponent(requireDay(args))}`
  const current = await call(router, 'GET', path)
  if (current.status < 200 || current.status >= 300) return current
  if (!isRecord(current.body) || typeof current.body.markdown !== 'string') {
    return {
      status: 500,
      body: { error: 'note_unreadable', detail: 'The current note could not be read.' },
    }
  }
  const updatedAt = current.body.updatedAt
  const baseUpdatedAt = updatedAt === null || typeof updatedAt === 'string' ? updatedAt : null
  const markdown = current.body.markdown
  const next =
    markdown.length === 0
      ? text
      : markdown.endsWith('\n')
        ? `${markdown}${text}`
        : `${markdown}\n${text}`
  return call(router, 'PUT', path, { markdown: next, baseUpdatedAt })
}

async function deleteNote(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  if (args.noteId !== undefined) {
    const noteId = requireId(args, 'noteId')
    return call(router, 'DELETE', `/api/notes/items/${encodeURIComponent(noteId)}`)
  }
  const day = requireDay(args)
  const listed = await call(router, 'GET', `/api/notes?day=${encodeURIComponent(day)}`)
  if (listed.status < 200 || listed.status >= 300) return listed
  if (!isRecord(listed.body) || !Array.isArray(listed.body.notes)) {
    return {
      status: 500,
      body: { error: 'notes_unreadable', detail: 'The notes for the day could not be read.' },
    }
  }
  const first = listed.body.notes[0]
  if (!isRecord(first) || typeof first.id !== 'string') {
    return {
      status: 404,
      body: { error: 'not_found', detail: 'No note for that date.' },
    }
  }
  return call(router, 'DELETE', `/api/notes/items/${encodeURIComponent(first.id)}`)
}

/* ------------------------------------------------------------------ */
/* Log                                                                 */
/* ------------------------------------------------------------------ */

const LOG_FILTERS: readonly LogFilter[] = ['all', 'sessions', 'blocks', 'habits']

async function queryLog(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const day = requireDay(args)
  const filter = optionalEnum(args, 'filter', LOG_FILTERS) ?? 'all'
  const limit = optionalInt(args, 'limit')
  const offset = optionalInt(args, 'offset') ?? 0
  if (limit !== undefined && (limit < 1 || limit > 5000)) {
    invalid('limit must be between 1 and 5000.')
  }
  if (offset < 0) invalid('offset must be zero or more.')
  const reply = await call(router, 'GET', `/api/day/${encodeURIComponent(day)}/log`)
  if (reply.status < 200 || reply.status >= 300) return reply
  if (!isRecord(reply.body) || !Array.isArray(reply.body.entries)) {
    return {
      status: 500,
      body: { error: 'log_unreadable', detail: 'The day log could not be read.' },
    }
  }
  const entries = reply.body.entries
  const filtered = filterLog(entries as Parameters<typeof filterLog>[0], filter)
  const sliced = limit === undefined
    ? filtered.visible.slice(offset)
    : filtered.visible.slice(offset, offset + limit)
  return {
    status: reply.status,
    body: {
      ...reply.body,
      entries: sliced,
      filter,
      total: entries.length,
      matched: filtered.visible.length,
      hidden: filtered.hidden,
      offset,
      ...(limit !== undefined ? { limit } : {}),
    },
  }
}

async function annotateLogEntry(router: WebMcpRouter, args: Args): Promise<ToolReply> {
  const eventId = requireId(args, 'eventId')
  const text = requireString(args, 'text')
  const annotationId = optionalString(args, 'annotationId')
  return call(router, 'POST', `/api/events/${encodeURIComponent(eventId)}/annotation`, {
    text,
    ...(annotationId !== undefined ? { annotationId } : {}),
  })
}

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

const idArgs = (name: string, description: string): Record<string, unknown> => ({
  [name]: idProperty(description),
})

const CATALOG: readonly ToolDefinition[] = [
  {
    name: 'get_day_plan',
    description:
      'Read one day of the schedule: blocks with coverage/outcome, sessions, the open session, sealed flag and planned/worked minutes. Omit day for today.',
    inputSchema: schema({ day: dayProperty }),
    readOnly: true,
    run: getDayPlan,
  },
  {
    name: 'get_week_plan',
    description:
      'Read the Monday-to-Sunday week containing the given day: seven day columns, each block and the week totals.',
    inputSchema: schema({ day: dayProperty }, ['day']),
    readOnly: true,
    run: getWeekPlan,
  },
  {
    name: 'get_month_summary',
    description:
      'Read the month grid and summary for a month key (YYYY-MM) or any day in that month (YYYY-MM-DD).',
    inputSchema: schema(
      {
        month: {
          type: 'string',
          description: 'A month key such as 2026-12 or any day in it such as 2026-12-04.',
        },
      },
      ['month'],
    ),
    readOnly: true,
    run: getMonthSummary,
  },
  {
    name: 'create_block',
    description:
      'Create a time block on a day on the quarter-hour grid (minutes since local midnight, e.g. 540 for 09:00).',
    inputSchema: schema(
      {
        day: dayProperty,
        startMin: { type: 'integer', minimum: 0, maximum: 1440 },
        endMin: { type: 'integer', minimum: 0, maximum: 1440 },
        title: { type: 'string', minLength: 1, maxLength: 200 },
      },
      ['day', 'startMin', 'endMin', 'title'],
    ),
    readOnly: false,
    run: createBlock,
  },
  {
    name: 'update_block',
    description:
      'Rename, move within the same day, or resize a block by id. Send at least one of startMin, endMin or title.',
    inputSchema: schema({
      blockId: idProperty('The block id.'),
      startMin: { type: 'integer', minimum: 0, maximum: 1440 },
      endMin: { type: 'integer', minimum: 0, maximum: 1440 },
      title: { type: 'string', minLength: 1, maxLength: 200 },
    }, ['blockId']),
    readOnly: false,
    run: updateBlock,
  },
  {
    name: 'move_block',
    description:
      'Move a block to another day, keeping its duration; an optional startMin sets the new start on the target day. Use update_block to change geometry within the same day.',
    inputSchema: schema(
      {
        blockId: idProperty('The block id.'),
        day: dayProperty,
        startMin: { type: 'integer', minimum: 0, maximum: 1440 },
      },
      ['blockId', 'day'],
    ),
    readOnly: false,
    run: moveBlock,
  },
  {
    name: 'remove_block',
    description:
      'Remove a block from the plan. Destructive: the removal is logged and can be restored later.',
    inputSchema: schema(idArgs('blockId', 'The block id to remove.'), ['blockId']),
    readOnly: false,
    destructive: true,
    confirm:
      'Remove this block from the plan? The removal is recorded in the log and can be restored from the log.',
    run: removeBlock,
  },
  {
    name: 'set_day_off',
    description:
      'Mark a day as an explicit Off day (off: true) or resume it (off: false). Off days stay neutral for the streak and refuse new blocks until resumed. A day that already has planned blocks answers day_has_blocks (409) with blockCount; pass movePlannedToBacklog: true to move those blocks to the backlog in the same transaction.',
    inputSchema: schema(
      {
        day: dayProperty,
        off: {
          type: 'boolean',
          description: 'True marks the day Off; false resumes the day.',
        },
        movePlannedToBacklog: {
          type: 'boolean',
          description:
            'When marking off a day with planned blocks, move them to the backlog instead of refusing with day_has_blocks.',
        },
      },
      ['day', 'off'],
    ),
    readOnly: false,
    run: setDayOff,
  },
  {
    name: 'start_session',
    description:
      'Start work on a block now. Refuses with session_running (409) when another session is open.',
    inputSchema: schema(idArgs('blockId', 'The block id to start.'), ['blockId']),
    readOnly: false,
    run: startSession,
  },
  {
    name: 'stop_session',
    description: 'Stop the open session on a block and record the time worked.',
    inputSchema: schema(idArgs('blockId', 'The block id whose session is running.'), ['blockId']),
    readOnly: false,
    run: stopSession,
  },
  {
    name: 'start_urgent_block',
    description:
      'Start a typed task now as an urgent block at the present quarter hour. If a session is running, answers interruption_required with a prompt unless answer (reschedule|backlog|end|keep) is given.',
    inputSchema: schema(
      {
        title: { type: 'string', minLength: 1, maxLength: 200 },
        interruptId: {
          type: 'string',
          description: 'Optional caller key for idempotent retries.',
        },
        durationMinutes: {
          type: 'integer',
          minimum: 15,
          maximum: 1440,
          description: 'Duration in minutes (multiple of 15, defaults to 60).',
        },
        answer: { type: 'string', enum: ['reschedule', 'backlog', 'end', 'keep'] },
        startMin: { type: 'integer', minimum: 0, maximum: 1440 },
      },
      ['title'],
    ),
    readOnly: false,
    run: startUrgentBlock,
  },
  {
    name: 'get_backlog',
    description:
      'Read the backlog queue: open items and resolved items with cause, note, title, day/window and status.',
    inputSchema: schema({}),
    readOnly: true,
    run: getBacklog,
  },
  {
    name: 'send_block_to_backlog',
    description:
      'Put a block into the backlog with cause interrupted, keeping its note and window.',
    inputSchema: schema(idArgs('blockId', 'The block id to send to the backlog.'), ['blockId']),
    readOnly: false,
    run: sendBlockToBacklog,
  },
  {
    name: 'reschedule_backlog_item',
    description:
      'Reschedule an open backlog item onto a day as a new block. Without startMin the service picks the first free slot.',
    inputSchema: schema(
      {
        backlogId: idProperty('The backlog item id.'),
        day: dayProperty,
        startMin: { type: 'integer', minimum: 0, maximum: 1440 },
      },
      ['backlogId', 'day'],
    ),
    readOnly: false,
    run: rescheduleBacklogItem,
  },
  {
    name: 'set_backlog_note',
    description: "Set a backlog item's short note explaining why it slipped (empty clears it).",
    inputSchema: schema(
      {
        backlogId: idProperty('The backlog item id.'),
        note: { type: 'string', maxLength: 200 },
      },
      ['backlogId', 'note'],
    ),
    readOnly: false,
    run: setBacklogNote,
  },
  {
    name: 'drop_backlog_item',
    description:
      'Drop a backlog item with a required reason. Destructive: it leaves the open queue and the reason is recorded in the log.',
    inputSchema: schema(
      {
        backlogId: idProperty('The backlog item id.'),
        reason: { type: 'string', minLength: 1, maxLength: 200 },
      },
      ['backlogId', 'reason'],
    ),
    readOnly: false,
    destructive: true,
    confirm:
      'Drop this backlog item? It leaves the open queue and the reason is recorded in the log.',
    run: dropBacklogItem,
  },
  {
    name: 'get_habits',
    description:
      'Read the habits surface for the seven-day window ending on day (default today): habits, ticks, clean/scheduled days and streak.',
    inputSchema: schema({ day: dayProperty }),
    readOnly: true,
    run: getHabits,
  },
  {
    name: 'create_habit',
    description: 'Create a standing habit with a title.',
    inputSchema: schema(
      { title: { type: 'string', minLength: 1, maxLength: 80 } },
      ['title'],
    ),
    readOnly: false,
    run: createHabit,
  },
  {
    name: 'tick_habit',
    description: 'Tick (or untick, with ticked: false) a habit on a day.',
    inputSchema: schema(
      {
        habitId: idProperty('The habit id.'),
        day: dayProperty,
        ticked: { type: 'boolean', description: 'Defaults to true.' },
      },
      ['habitId', 'day'],
    ),
    readOnly: false,
    run: tickHabit,
  },
  {
    name: 'retire_habit',
    description:
      'Retire a habit. Destructive: its ticks stay in the record.',
    inputSchema: schema(idArgs('habitId', 'The habit id to retire.'), ['habitId']),
    readOnly: false,
    destructive: true,
    confirm: 'Retire this habit? Its ticks are kept in the history.',
    run: retireHabit,
  },
  {
    name: 'get_ideas',
    description:
      'Read ideas in queue order, optionally filtered by status (all, open, done, dropped).',
    inputSchema: schema({ status: { type: 'string', enum: ['all', 'open', 'done', 'dropped'] } }),
    readOnly: true,
    run: getIdeas,
  },
  {
    name: 'create_idea',
    description: 'Create an unscheduled idea with a title, optional body and short tags.',
    inputSchema: schema(
      {
        title: { type: 'string', minLength: 1, maxLength: 200 },
        body: { type: 'string', maxLength: 4000 },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 8 },
      },
      ['title'],
    ),
    readOnly: false,
    run: createIdea,
  },
  {
    name: 'update_idea',
    description:
      'Edit an idea: title, body, status (open/done), actionTaken or tags. Dropping an idea must use drop_idea with a reason.',
    inputSchema: schema(
      {
        ideaId: idProperty('The idea id.'),
        title: { type: 'string', minLength: 1, maxLength: 200 },
        body: { type: 'string', maxLength: 4000 },
        status: { type: 'string', enum: ['open', 'done'] },
        actionTaken: { type: 'string', maxLength: 200 },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 8 },
      },
      ['ideaId'],
    ),
    readOnly: false,
    run: updateIdea,
  },
  {
    name: 'pick_idea_to_day',
    description:
      'Pick an idea into a day as a 30-minute candidate block. Without startMin the service chooses the first free slot from 09:00.',
    inputSchema: schema(
      {
        ideaId: idProperty('The idea id.'),
        day: dayProperty,
        startMin: { type: 'integer', minimum: 0, maximum: 1440 },
      },
      ['ideaId', 'day'],
    ),
    readOnly: false,
    run: pickIdeaToDay,
  },
  {
    name: 'reorder_ideas',
    description:
      'Move ideas in the queue by sending every idea id exactly once in the new order (Q1 is index 0).',
    inputSchema: schema(
      {
        order: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'Every idea id, in the new queue order.',
        },
      },
      ['order'],
    ),
    readOnly: false,
    run: reorderIdeas,
  },
  {
    name: 'drop_idea',
    description:
      'Drop an idea with a required reason. Destructive: it stays in the list as dropped and the reason is recorded in the log.',
    inputSchema: schema(
      {
        ideaId: idProperty('The idea id to drop.'),
        reason: { type: 'string', minLength: 1, maxLength: 200 },
      },
      ['ideaId', 'reason'],
    ),
    readOnly: false,
    destructive: true,
    confirm: 'Drop this idea? It stays in the list as dropped and the reason is recorded in the log.',
    run: dropIdea,
  },
  {
    name: 'list_notes',
    description:
      'List notes newest day first and newest createdAt first within a day, with id, date, title, markdown, createdAt and updatedAt. Optionally filter to one day.',
    inputSchema: schema({ day: dayProperty }),
    readOnly: true,
    run: listNotes,
  },
  {
    name: 'get_note',
    description:
      "Read one note by noteId, or the latest markdown note on a day (legacy day shape), including its updatedAt version for CAS-guarded writes.",
    inputSchema: schema({
      day: dayProperty,
      noteId: idProperty('The note id from list_notes or create_note.'),
    }),
    readOnly: true,
    run: getNote,
  },
  {
    name: 'create_note',
    description:
      'Create a new independent markdown note on a day, with an optional title. Returns the new note with its id and updatedAt.',
    inputSchema: schema(
      {
        day: dayProperty,
        title: { type: 'string', maxLength: 200 },
        markdown: { type: 'string', maxLength: 20000 },
      },
      ['day', 'markdown'],
    ),
    readOnly: false,
    run: createNote,
  },
  {
    name: 'set_note',
    description:
      'Replace one note\'s markdown (and optional title) by noteId, or the latest note on a day (passing null baseUpdatedAt creates a day-keyed note). baseUpdatedAt is required: pass the updatedAt from get_note. A stale version returns note_conflict (409).',
    inputSchema: schema(
      {
        noteId: idProperty('The note id from list_notes or create_note.'),
        day: dayProperty,
        title: { type: 'string', maxLength: 200 },
        markdown: { type: 'string', maxLength: 20000 },
        baseUpdatedAt: {
          type: ['string', 'null'],
          description: 'The updatedAt you read, or null for a new note.',
        },
      },
      ['markdown', 'baseUpdatedAt'],
    ),
    readOnly: false,
    run: setNote,
  },
  {
    name: 'append_note',
    description:
      "Append text to one note's markdown (by noteId, or the latest note on a day) using its current updatedAt as the baseUpdatedAt CAS guard. Returns note_conflict (409) if the note changed first.",
    inputSchema: schema(
      {
        noteId: idProperty('The note id from list_notes or create_note.'),
        day: dayProperty,
        text: { type: 'string', minLength: 1 },
      },
      ['text'],
    ),
    readOnly: false,
    run: appendNote,
  },
  {
    name: 'delete_note',
    description:
      'Delete one note and its checkbox state by noteId (or the newest note on a day). Destructive: the deletion is recorded as a note_deleted event in the log.',
    inputSchema: schema({
      noteId: idProperty('The note id to delete.'),
      day: dayProperty,
    }),
    readOnly: false,
    destructive: true,
    confirm: 'Delete this note? The deletion is recorded in the log.',
    run: deleteNote,
  },
  {
    name: 'query_log',
    description:
      "Read one day's chronological event log with optional filter (all, sessions, blocks, habits), offset and limit.",
    inputSchema: schema(
      {
        day: dayProperty,
        filter: { type: 'string', enum: ['all', 'sessions', 'blocks', 'habits'] },
        limit: { type: 'integer', minimum: 1, maximum: 5000 },
        offset: { type: 'integer', minimum: 0 },
      },
      ['day'],
    ),
    readOnly: true,
    run: queryLog,
  },
  {
    name: 'annotate_log_entry',
    description:
      'Attach one plain-text annotation line to an existing event in the log. Appends a new annotation event; never edits the original.',
    inputSchema: schema(
      {
        eventId: idProperty('The event id to annotate.'),
        text: { type: 'string', minLength: 1, maxLength: 280 },
        annotationId: {
          type: 'string',
          description: 'Optional caller key so a retried write is not duplicated.',
        },
      },
      ['eventId', 'text'],
    ),
    readOnly: false,
    run: annotateLogEntry,
  },
]

const BY_NAME = new Map(CATALOG.map((tool) => [tool.name, tool]))

export function listWebMcpTools(): WebMcpToolDescriptor[] {
  return CATALOG.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: {
      readOnlyHint: tool.readOnly,
      consequentialHint: !tool.readOnly,
      destructiveHint: tool.destructive === true,
      untrustedContentHint: true,
    },
    destructive: tool.destructive === true,
    ...(tool.confirm !== undefined ? { confirm: tool.confirm } : {}),
  }))
}

function routerFailure(status: number, body: unknown): WebMcpCallResult {
  const record = isRecord(body) ? body : {}
  const code = typeof record.error === 'string' ? record.error : 'request_failed'
  const detail =
    typeof record.detail === 'string'
      ? record.detail
      : typeof record.message === 'string'
        ? record.message
        : undefined
  let message = detail ?? `The request failed with status ${status}.`
  if (code === 'note_conflict') {
    message = `${message} Call get_note to read the latest updatedAt, then retry.`
  }
  const error: {
    code: string
    message: string
    detail?: string
    prompt?: unknown
    blockCount?: number
  } = {
    code,
    message,
    ...(detail !== undefined ? { detail } : {}),
    ...(record.prompt !== undefined ? { prompt: record.prompt } : {}),
    ...(typeof record.blockCount === 'number' ? { blockCount: record.blockCount } : {}),
  }
  return { ok: false, status, error }
}

export async function callWebMcpTool(
  router: WebMcpRouter,
  request: WebMcpCallRequest,
): Promise<WebMcpCallResult> {
  const name = typeof request?.name === 'string' ? request.name : ''
  const tool = BY_NAME.get(name)
  if (!tool) {
    return {
      ok: false,
      status: 404,
      error: {
        code: 'unknown_tool',
        message: `Unknown or unavailable tool: ${name.length > 0 ? name : '(missing name)'}.`,
      },
    }
  }
  try {
    const args = argsRecord(request.args)
    const reply = await tool.run(router, args)
    if (reply.status >= 200 && reply.status < 300) {
      return { ok: true, status: reply.status, result: reply.body }
    }
    return routerFailure(reply.status, reply.body)
  } catch (error) {
    if (error instanceof InputError) {
      return {
        ok: false,
        status: 400,
        error: { code: 'invalid_arguments', message: error.message },
      }
    }
    return {
      ok: false,
      status: 500,
      error: { code: 'tool_error', message: messageOf(error) },
    }
  }
}
