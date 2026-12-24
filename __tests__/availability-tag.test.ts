import { describe, expect, it } from 'vitest';
import { availabilityTag, type PlannerPlayerRow } from '@/lib/planner-data';

const tag = (status: string, chance: number | null) =>
  availabilityTag({ status, news: '', chance_of_playing_next_round: chance } as PlannerPlayerRow);

describe('availabilityTag', () => {
  it('is null for a fit player, whether or not FPL gives a chance', () => {
    expect(tag('a', null)).toBeNull();
    expect(tag('a', 100)).toBeNull();
  });

  it('names why a player is out', () => {
    expect(tag('s', 0)).toEqual({ tone: 'negative', label: 'Suspended' });
    expect(tag('i', 0)).toEqual({ tone: 'negative', label: 'Injured' });
    expect(tag('u', 0)?.label).toBe('Unavailable');
    expect(tag('n', 0)?.label).toBe('Unavailable');
  });

  it('gives a doubt its chance of playing', () => {
    expect(tag('d', 75)).toEqual({ tone: 'warning', label: 'Doubt 75%' });
    expect(tag('d', 25)).toEqual({ tone: 'negative', label: 'Doubt 25%' });
    expect(tag('d', null)?.label).toBe('Doubt');
  });
});
