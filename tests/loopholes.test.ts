import { describe, expect, it } from 'vitest';
import type { AiProvider, AiRequest } from '../src/server/ai/contract.js';
import { parseCookies } from '../src/server/auth/session.js';
import { buildNameLabels } from '../src/server/domain/names.js';
import { createHarness } from './helpers.js';

const note = (body: string, extra: Record<string, unknown> = {}) => ({
  athleteId: 'a-04',
  department: 'coaching',
  body,
  audienceId: 'aud-performance',
  reviewDate: '2026-06-18',
  ...extra,
});

/** Records the request, and lets a test act while the model is "thinking". */
class PausingProvider implements AiProvider {
  readonly kind = 'mock' as const;
  readonly label = 'Pausing provider (test)';
  request: AiRequest | null = null;
  during: () => void = () => {};
  async analyze(request: AiRequest): Promise<unknown> {
    this.request = structuredClone(request);
    this.during();
    return { summaries: [], possibleDisagreements: [] };
  }
}

describe('names written inside a note', () => {
  it('never reach the model, by full name, surname or first name', async () => {
    const provider = new PausingProvider();
    const h = createHarness({ provider });
    const athlete = h.store.getAthlete('a-04')!;
    const staff = h.store.findUser('u-vega')!;
    const words = [athlete.name, ...athlete.name.split(' '), staff.name, ...staff.name.split(' ')];
    const boone = await h.signIn('u-boone');
    const body = `${athlete.name} hits early. Ask ${staff.name}. ${words.join(', ')}.`;
    expect((await boone.post('/api/updates').send(note(body, { requestedAction: `Tell ${athlete.name}` }))).status).toBe(201);

    const vega = await h.signIn('u-vega');
    expect((await vega.post('/api/briefs').send({ audienceId: 'aud-performance' })).status).toBe(201);
    const sent = JSON.stringify(provider.request);
    expect(sent).toContain('hits early');
    for (const word of words) expect(sent).not.toMatch(new RegExp(`\\b${word}\\b`));
  });

  it('come back in the answer, and Athlete 1 is not mistaken for part of Athlete 12', () => {
    const athletes = Array.from({ length: 12 }, (_, i) => ({
      id: `a-${String(i + 1).padStart(2, '0')}`, name: `First${i + 1} Last${i + 1}`,
    })) as never[];
    const labels = buildNameLabels({ sourceAthleteIds: [], athletes, staff: [], organizationName: null });
    expect(labels.hide('Last12 follows Last1.', 'a-01')).toBe('Athlete 12 follows Athlete 1.');
    expect(labels.restore('Athlete 12 follows Athlete 1.')).toBe('First12 Last12 follows First1 Last1.');
  });

  it('a shared surname means the athlete the note is about, or nobody', () => {
    const athletes = [{ id: 'a', name: 'Leo Cruz' }, { id: 'b', name: 'Sam Cruz' }, { id: 'c', name: 'Ty Poe' }] as never[];
    const labels = buildNameLabels({ sourceAthleteIds: [], athletes, staff: [], organizationName: null });
    expect(labels.hide('Cruz is sore.', 'b')).toBe('Athlete 2 is sore.');
    expect(labels.hide('Cruz is sore.', 'c')).toBe('a colleague is sore.');
  });
});

describe('a source that changes while the brief is being built', () => {
  it('stops the brief instead of saving a withdrawn note into it', async () => {
    const provider = new PausingProvider();
    const h = createHarness({ provider });
    provider.during = () => {
      const u = h.store.getUpdateUnchecked('U013')!;
      h.store.replaceUpdate({ ...u, status: 'withdrawn' });
    };
    const vega = await h.signIn('u-vega');
    const res = await vega.post('/api/briefs').send({ audienceId: 'aud-performance' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('sources_changed');
    expect((await vega.get('/api/briefs')).body).toHaveLength(0);
  });

  it('stops the brief when the reviewer loses the audience', async () => {
    const provider = new PausingProvider();
    const h = createHarness({ provider });
    provider.during = () => h.store.revokeAudience('u-vega', 'aud-performance');
    const vega = await h.signIn('u-vega');
    expect((await vega.post('/api/briefs').send({ audienceId: 'aud-performance' })).status).toBe(403);
  });
});

describe('records that point at the wrong thing', () => {
  const decision = (extra: Record<string, unknown>) => ({
    audienceId: 'aud-performance', action: 'Move the lift', rationale: 'Agreed in the room.', ...extra,
  });

  it('refuses a decision about an athlete or a brief that is not there', async () => {
    const h = createHarness();
    const vega = await h.signIn('u-vega');
    expect((await vega.post('/api/decisions').send(decision({ athleteId: 'a-nobody' }))).status).toBe(404);
    expect((await vega.post('/api/decisions').send(decision({ briefId: 'B999' }))).status).toBe(404);
  });

  it('refuses to replace the same decision twice', async () => {
    const h = createHarness();
    const vega = await h.signIn('u-vega');
    expect((await vega.post('/api/decisions').send(decision({ supersedesDecisionId: 'D002', audienceId: 'aud-ops' }))).status).toBe(201);
    expect((await vega.post('/api/decisions').send(decision({ supersedesDecisionId: 'D002', audienceId: 'aud-ops' }))).status).toBe(409);
  });

  it('keeps a withdrawn update as it was', async () => {
    const h = createHarness();
    const boone = await h.signIn('u-boone');
    const { id } = (await boone.post('/api/updates').send(note('Early work.'))).body;
    await boone.post(`/api/updates/${id}/withdraw`).send({});
    expect((await boone.post(`/api/updates/${id}/revisions`).send({ body: 'New.', note: 'x' })).status).toBe(409);
    const vega = await h.signIn('u-vega');
    expect((await vega.post(`/api/updates/${id}/audience`).send({ audienceId: 'aud-performance' })).status).toBe(409);
    const made = await vega.post('/api/decisions').send(decision({ sourceUpdateIds: [id] }));
    expect(made.body.sourceUpdateIds).toEqual([]);
  });

  it('refuses a date that does not exist', async () => {
    const h = createHarness();
    const boone = await h.signIn('u-boone');
    expect((await boone.post('/api/updates').send(note('Early work.', { reviewDate: '2026-02-31' }))).status).toBe(400);
  });

  it('reads past a cookie with broken encoding', () => {
    expect(parseCookies('bad=%E0%A4%A; ph_session=abc')).toEqual({ ph_session: 'abc' });
  });
});
