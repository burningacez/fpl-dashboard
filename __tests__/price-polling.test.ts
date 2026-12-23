import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetchBootstrapFresh = vi.fn(async () => ({}));
vi.mock('@/server/data-cache', () => ({ dataCache: {} }));
vi.mock('@/server/fpl/client', () => ({
  fetchBootstrap: vi.fn(),
  fetchBootstrapFresh,
  fetchFixtures: vi.fn(),
  getCompletedGameweeks: vi.fn(),
}));
vi.mock('@/server/services/refresh', () => ({}));
vi.mock('@/server/services/week', () => ({}));
vi.mock('@/server/services/roster', () => ({}));
vi.mock('@/server/live/state', () => ({}));
vi.mock('@/server/live/sse-hub', () => ({}));

beforeEach(() => {
  vi.useFakeTimers();
  delete (globalThis as any).__fplScheduler;
  vi.resetModules();
  fetchBootstrapFresh.mockClear();
});
afterEach(() => vi.useRealTimers());

it('refreshes every two hours, once, and leaves live windows to live polling', async () => {
  const { startPricePolling, PRICE_POLL_MS } = await import('@/server/live/scheduler');
  startPricePolling();
  startPricePolling(); // every reschedule calls it again

  await vi.advanceTimersByTimeAsync(PRICE_POLL_MS);
  expect(fetchBootstrapFresh).toHaveBeenCalledTimes(1);

  globalThis.__fplScheduler!.isLivePolling = true;
  await vi.advanceTimersByTimeAsync(PRICE_POLL_MS);
  expect(fetchBootstrapFresh).toHaveBeenCalledTimes(1);

  globalThis.__fplScheduler!.isLivePolling = false;
  fetchBootstrapFresh.mockRejectedValueOnce(new Error('503'));
  await vi.advanceTimersByTimeAsync(2 * PRICE_POLL_MS);
  expect(fetchBootstrapFresh).toHaveBeenCalledTimes(3); // a failure doesn't stop it
  vi.clearAllTimers();
});
