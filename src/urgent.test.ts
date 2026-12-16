import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DayRequestError,
  parseInterruptionPrompt,
  parseUrgentResult,
  startUrgent,
  type DayPayload,
} from './api';

const day: DayPayload = {
  date: '2026-12-04',
  dayStart: '2026-12-04T00:00:00.000Z',
  dayEnd: '2026-12-05T00:00:00.000Z',
  blocks: [],
  sessions: [],
  openSession: null,
  markedOff: false,
  sealed: false,
  stats: { plannedMinutes: 0, workedMinutes: 0 },
  generatedAt: '2026-12-04T12:00:00.000Z',
};

const prompt = {
  running: {
    blockId: 'block-1',
    title: 'Deep work',
    day: '2026-12-04',
    startMin: 390,
    endMin: 450,
  },
  urgent: { title: 'Urgent thing', day: '2026-12-04', startMin: 420, endMin: 480 },
  choices: ['reschedule', 'backlog', 'end', 'keep'],
  suggested: { day: '2026-12-04', startMin: 480, endMin: 540 },
};

const result = {
  day,
  interruption: {
    resolution: 'backlog',
    repeated: false,
    backlogItem: {
      id: 'item-1',
      blockId: 'block-1',
      cause: 'interrupted',
      note: '',
      status: 'open',
      day: '2026-12-04',
      startMin: 390,
      endMin: 450,
      title: 'Deep work',
      enteredAt: '2026-12-04T12:00:00.000Z',
      updatedAt: '2026-12-04T12:00:00.000Z',
      resolvedAt: null,
      rescheduledBlockId: null,
      rescheduledDay: null,
      late: false,
      dropReason: null,
    },
  },
};

function response(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseInterruptionPrompt', () => {
  it('reads the question, its choices and its suggestion', () => {
    expect(parseInterruptionPrompt(prompt)).toEqual(prompt);
  });

  it('drops a choice the page has no words for', () => {
    expect(
      parseInterruptionPrompt({ ...prompt, choices: ['backlog', 'park'] })?.choices,
    ).toEqual(['backlog']);
  });

  it('refuses a question with no usable choice', () => {
    expect(parseInterruptionPrompt({ ...prompt, choices: ['park'] })).toBeNull();
  });

  it('treats a missing suggestion as no slot, not a made-up one', () => {
    expect(parseInterruptionPrompt({ ...prompt, suggested: null })?.suggested).toBeNull();
  });

  it('refuses a malformed question whole', () => {
    expect(parseInterruptionPrompt(null)).toBeNull();
    expect(parseInterruptionPrompt({ ...prompt, running: {} })).toBeNull();
  });
});

describe('parseUrgentResult', () => {
  it('reads the day and the recorded answer', () => {
    expect(parseUrgentResult(result)).toMatchObject({
      interruption: { resolution: 'backlog', repeated: false },
    });
    expect(parseUrgentResult(result)?.interruption.backlogItem?.cause).toBe('interrupted');
  });

  it('accepts a plain start with no queue entry', () => {
    const plain = {
      day,
      interruption: {
        resolution: 'start',
        repeated: false,
        backlogItem: null,
        queued: null,
      },
    };
    expect(parseUrgentResult(plain)?.interruption.resolution).toBe('start');
  });

  it('reads a keep answer and the wait it wrote', () => {
    const kept = {
      day: {
        ...day,
        queuedUrgent: {
          queueId: 'q-1',
          sessionId: 's-1',
          blockId: 'block-2',
          day: '2026-12-04',
          title: 'Urgent thing',
        },
      },
      interruption: {
        resolution: 'keep',
        repeated: false,
        backlogItem: null,
        queued: {
          queueId: 'q-1',
          sessionId: 's-1',
          blockId: 'block-2',
          day: '2026-12-04',
          title: 'Urgent thing',
        },
      },
    };
    const parsed = parseUrgentResult(kept);
    expect(parsed?.interruption.resolution).toBe('keep');
    expect(parsed?.interruption.queued?.queueId).toBe('q-1');
    expect(parsed?.day.queuedUrgent?.title).toBe('Urgent thing');
  });

  it('keeps a queued-start outcome only when it is readable', () => {
    const stopped = {
      ...day,
      queuedStart: {
        queueId: 'q-1',
        blockId: 'block-2',
        title: 'Urgent thing',
        started: false,
        reason: 'day_sealed',
      },
    };
    expect(parseUrgentResult({ day: stopped, interruption: { resolution: 'keep', repeated: false, backlogItem: null, queued: null } })?.day.queuedStart?.reason).toBe('day_sealed');
    expect(
      parseUrgentResult({
        day: { ...day, queuedStart: { queueId: 'q-1', started: false, reason: 'nope' } },
        interruption: { resolution: 'keep', repeated: false, backlogItem: null, queued: null },
      })?.day.queuedStart,
    ).toBeUndefined();
  });

  it('refuses an answer it cannot read', () => {
    expect(parseUrgentResult(null)).toBeNull();
    expect(parseUrgentResult({ ...result, day: null })).toBeNull();
    expect(
      parseUrgentResult({
        ...result,
        interruption: { ...result.interruption, backlogItem: { id: 1 } },
      }),
    ).toBeNull();
  });
});

describe('startUrgent', () => {
  it('posts the title, the resolution and the idempotency key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(result, 201));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      startUrgent({
        title: 'Urgent thing',
        interruptId: 'key-1',
        durationMinutes: 30,
        answer: 'backlog',
      }),
    ).resolves.toMatchObject({ interruption: { resolution: 'backlog' } });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4317/api/urgent');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      title: 'Urgent thing',
      interruptId: 'key-1',
      durationMinutes: 30,
      answer: 'backlog',
    });
  });

  it('carries the interruption question on the error, not only its text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response(
          {
            error: 'interruption_required',
            detail: '"Deep work" is still running.',
            prompt,
          },
          409,
        ),
      ),
    );

    const error = await startUrgent({ title: 'Urgent thing', interruptId: 'k' }).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(DayRequestError);
    if (!(error instanceof DayRequestError)) throw new Error('expected a request error');
    expect(error.status).toBe(409);
    expect(error.detail).toBe('"Deep work" is still running.');
    expect(error.prompt).toEqual(prompt);
  });

  it('reports a malformed answer as a bad answer, not a start', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response({ nope: true }, 201)));

    await expect(startUrgent({ title: 'x', interruptId: 'k' })).rejects.toThrow(
      'malformed urgent result',
    );
  });

  it('keeps a refusal that has no question readable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        response({ error: 'day_sealed', detail: '2026-12-04 is sealed.' }, 409),
      ),
    );

    const error = await startUrgent({ title: 'x', interruptId: 'k' }).catch(
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(DayRequestError);
    if (!(error instanceof DayRequestError)) throw new Error('expected a request error');
    expect(error.detail).toBe('2026-12-04 is sealed.');
    expect(error.prompt).toBeNull();
  });
});
