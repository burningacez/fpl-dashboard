import { describe, expect, it } from 'vitest';
import { banRisk, gamesPlayedByTeam, type PlannerData, type PlannerPlayerRow } from '@/lib/planner-data';

const risk = (yellow_cards: number, games_played: number) =>
  banRisk({ team: 1, yellow_cards } as PlannerPlayerRow, { teams: [{ id: 1, games_played }] } as PlannerData);

describe('banRisk', () => {
  it('flags only the card before a threshold', () => {
    expect(risk(4, 16)).toMatchObject({ cards: 4, matches: 1, gamesLeft: 3 });
    for (const cards of [0, 3, 5, 8]) expect(risk(cards, 16)).toBeNull();
  });

  it('counts the 19th game itself, then stops', () => {
    expect(risk(4, 18)?.text).toBe("4 yellow cards. One more in the team's next league game brings a 1-match ban.");
    expect(risk(4, 19)).toBeNull();
  });

  it('applies the later thresholds and their own cut-offs', () => {
    expect(risk(9, 31)).toMatchObject({ matches: 2, gamesLeft: 1 });
    expect(risk(9, 32)).toBeNull();
    expect(risk(14, 37)).toMatchObject({ matches: 3 });
    expect(risk(14, 38)).toBeNull();
  });
});

describe('gamesPlayedByTeam', () => {
  it('counts completed games, so blanks and doubles come out right', () => {
    const played = gamesPlayedByTeam([
      { team_h: 1, team_a: 2, finished: true },
      { team_h: 3, team_a: 1, finished: false, finished_provisional: true },
      { team_h: 2, team_a: 3, finished: false, finished_provisional: false },
    ]);
    expect([played.get(1), played.get(2), played.get(3)]).toEqual([2, 1, 1]);
  });
});
