import { describe, expect, it } from 'vitest';
import {
  playerWarnings,
  sellOutlook,
  type PlannerData,
  type PlannerPlayerRow,
} from '@/lib/planner-data';

const player = (over: Partial<PlannerPlayerRow> = {}) =>
  ({
    team: 1,
    now_cost: 53,
    price_change_percent: -100,
    price_change_predicted: -110,
    transfers_in_event: 0,
    transfers_out_event: 0,
    yellow_cards: 0,
    status: 'a',
    news: '',
    chance_of_playing_next_round: null,
    ...over,
  }) as PlannerPlayerRow;

const data = { teams: [{ id: 1, games_played: 16 }] } as PlannerData;

describe('sellOutlook', () => {
  it('a drop from an odd profit costs nothing', () => {
    expect(sellOutlook(player({ now_cost: 53 }), 50)).toMatchObject({ sell: 51, afterDrop: 51, dropCosts: false });
  });

  it('a drop from an even profit, no profit or a loss costs 0.1m', () => {
    expect(sellOutlook(player({ now_cost: 54 }), 50)).toMatchObject({ sell: 52, afterDrop: 51, dropCosts: true });
    expect(sellOutlook(player({ now_cost: 50 }), 50)).toMatchObject({ sell: 50, afterDrop: 49, dropCosts: true });
    expect(sellOutlook(player({ now_cost: 48 }), 50)).toMatchObject({ sell: 48, afterDrop: 47, dropCosts: true });
  });

  it('expects a drop tonight only when the prediction reaches the threshold downwards', () => {
    expect(sellOutlook(player(), 50).dropTonight).toBe(true);
    expect(sellOutlook(player({ price_change_predicted: -99.9 }), 50).dropTonight).toBe(false);
    expect(sellOutlook(player({ price_change_predicted: 110 }), 50).dropTonight).toBe(false);
  });
});

describe('playerWarnings', () => {
  it('is empty for a fit player with nothing at stake', () => {
    expect(playerWarnings(player(), data, 50)).toEqual([]);
  });

  it('warns about a drop only when owned and it costs money', () => {
    const p = player({ now_cost: 54 });
    expect(playerWarnings(p, data)).toEqual([]);
    expect(playerWarnings(p, data, 50)).toEqual([
      {
        kind: 'price',
        tone: 'negative',
        label: 'Price drop',
        text: 'Expected tonight. Your sell price would go from £5.2m to £5.1m.',
      },
    ]);
  });

  it('lists availability, then price, then ban', () => {
    const p = player({
      now_cost: 54,
      yellow_cards: 4,
      status: 'd',
      news: 'Knock - 75% chance of playing',
      chance_of_playing_next_round: 75,
    });
    expect(playerWarnings(p, data, 50).map((w) => w.label)).toEqual(['Doubt 75%', 'Price drop', '1 from ban']);
  });
});
