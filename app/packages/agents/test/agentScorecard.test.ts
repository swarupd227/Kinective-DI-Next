// The agent scorecard: which stage an agent has earned, and that the questions reach it.
import { describe, expect, it } from 'vitest';
import type { GovernanceService } from '@dinext/di-core';
import { agentStage, governanceModule } from '../src/governance.ts';

const ok = { speed: 'meets', cost: 'meets', reliable: 'meets', answers: 'meets', drafts: 'meets' } as const;

describe('agent stage', () => {
  it('is Run only when speed, cost and failures pass and every figure with evidence meets the bar', () => {
    expect(agentStage(ok)).toBe('Run');
    expect(agentStage({ ...ok, drafts: 'too few' })).toBe('Run');
  });

  it('is Walk while the answers or drafts are below the bar or there is no evidence either way', () => {
    expect(agentStage({ ...ok, answers: 'below' })).toBe('Walk');
    expect(agentStage({ ...ok, answers: 'too few', drafts: 'too few' })).toBe('Walk');
    expect(agentStage({ ...ok, reliable: 'too few' })).toBe('Walk');
  });

  it('is Crawl when the agent is too slow, too dear or fails too often', () => {
    expect(agentStage({ ...ok, speed: 'below' })).toBe('Crawl');
    expect(agentStage({ ...ok, cost: 'below' })).toBe('Crawl');
    expect(agentStage({ ...ok, reliable: 'below' })).toBe('Crawl');
  });
});

describe('agent scorecard questions', () => {
  const spec = governanceModule({} as GovernanceService, () => 2026);
  const plan = (t: string) => spec.plan!(t, {} as never);
  it('reach the scorecard, and a month is passed through', () => {
    for (const q of ['Show the agent scorecard', 'Which agents are ready for more trust?', 'How well are the agents doing?']) {
      expect(spec.request.test(q), q).toBe(true);
      expect(plan(q), q).toEqual({ tool: 'gov_scorecard', args: {} });
    }
    expect(plan('Show the agent scorecard for October')).toEqual({ tool: 'gov_scorecard', args: { month: 'october' } });
  });

  it('leave the other governance questions where they were', () => {
    expect(plan('Show AI cost by agent')).toMatchObject({ tool: 'gov_usage' });
    expect(plan('Show the negative feedback')).toEqual({ tool: 'gov_feedback', args: {} });
  });
});
