import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const feed = { gameweek: 17, players: [{ id: 4, xp: 5.06 }, { id: 9, xp: 0 }, { id: 10, xp: null }] };
const MIN = 60_000;
let getProjections: typeof import('@/server/projections').getProjections;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-12-23T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  fetchMock = vi.fn(async () => new Response(JSON.stringify(feed)));
  vi.stubGlobal('fetch', fetchMock);
  delete (globalThis as any).__fplProjections;
  vi.resetModules();
  ({ getProjections } = await import('@/server/projections'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('getProjections', () => {
  it('keeps a projected zero but drops a missing one', async () => {
    const p = await getProjections(17);
    expect([...p!.xpById]).toEqual([[4, 5.06], [9, 0]]);
  });

  it('makes one upstream call per 15 minutes however many people ask', async () => {
    await Promise.all([getProjections(17), getProjections(17)]);
    await vi.advanceTimersByTimeAsync(14 * MIN);
    await getProjections(17);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await getProjections(17);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never passes one gameweek's numbers off as another's", async () => {
    expect(await getProjections(18)).toBeNull();
  });

  it('is null, not an error, when the feed is down or changes shape', async () => {
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect(await getProjections(17)).toBeNull();
    await vi.advanceTimersByTimeAsync(16 * MIN);
    fetchMock.mockResolvedValueOnce(new Response('{"players":"nope"}'));
    expect(await getProjections(17)).toBeNull();
    // A failure waits its turn too.
    await getProjections(17);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rides out a short outage on the last good copy, but not past a day', async () => {
    await getProjections(17);
    fetchMock.mockRejectedValue(new Error('down'));
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(await getProjections(17)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
    expect(await getProjections(17)).toBeNull();
  });
});
