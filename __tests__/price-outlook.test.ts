import { describe, expect, it } from 'vitest';
import {
  predictedPercent,
  priceChangeOutlook,
  priceMoveText,
  type PlannerPlayerRow,
} from '@/lib/planner-data';

const player = (now: number, predicted: number | null) =>
  ({
    price_change_percent: now,
    price_change_predicted: predicted,
    transfers_in_event: 0,
    transfers_out_event: 0,
  }) as PlannerPlayerRow;

describe('predictedPercent', () => {
  it("reads tonight's projection whatever order FPL lists them in", () => {
    expect(
      predictedPercent([
        { offset: 1, projected_percent: '-116.2' },
        { offset: 0, projected_percent: '-99.3' },
      ]),
    ).toBe(-99.3);
  });

  it('is null, not zero, when FPL publishes no prediction', () => {
    expect(predictedPercent(undefined)).toBeNull();
    expect(predictedPercent(null)).toBeNull();
    expect(predictedPercent([])).toBeNull();
    expect(predictedPercent([{ offset: 0, projected_percent: '0.0' }])).toBe(0);
  });
});

describe('priceChangeOutlook', () => {
  it('expects a change tonight on the prediction, not on progress so far', () => {
    expect(priceChangeOutlook(player(85, 102)).imminent).toBe(true);
    expect(priceChangeOutlook(player(101, 96)).imminent).toBe(false);
  });

  it('falls back to progress so far without a prediction', () => {
    expect(priceChangeOutlook(player(-100, null))).toMatchObject({ direction: 'fall', imminent: true });
    expect(priceChangeOutlook(player(0, null)).direction).toBe('none');
  });
});

describe('priceMoveText', () => {
  it('shows progress now and the midnight prediction', () => {
    expect(priceMoveText(player(85, 102.4))).toBe('▲ 85→102%');
    expect(priceMoveText(player(-40, -55))).toBe('▼ 40→55%');
  });

  it('marks a predicted change of direction', () => {
    expect(priceMoveText(player(-3, 2))).toBe('▼ 3→▲2%');
  });

  it('never shows 100% before the threshold is reached', () => {
    expect(priceMoveText(player(-99.7, -99.9))).toBe('▼ 99→99%');
    expect(priceMoveText(player(0, 0.4))).toBe('▲ 0→0%');
  });

  it('copes with either figure missing', () => {
    expect(priceMoveText(player(85, null))).toBe('▲ 85%');
    expect(priceMoveText(player(0, 0))).toBe('—');
  });
});
