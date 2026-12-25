import type {
  AiSummary,
  Brief,
  BriefItem,
  ItemFlag,
  StaffUser,
} from '../../shared/types.js';
import { AccessDenied, assert, assertSourcesMatchAudience, canReadUpdate, canReviewAudience } from '../auth/authorize.js';
import type { Clock } from '../clock.js';
import type { Store } from '../data/store.js';
import type { AiNote, AiProvider, AiRequest } from '../ai/contract.js';
import { validateAiOutput } from '../ai/contract.js';
import { detectUntrustedContent, runDeterministic } from './deterministic.js';
import { buildNameLabels } from './names.js';
import type { DeterministicContext } from './deterministic.js';

export interface GenerateBriefInput {
  store: Store;
  provider: AiProvider;
  clock: Clock;
  user: StaffUser;
  audienceId: string;
  date: string;
}

export async function generateBrief(input: GenerateBriefInput): Promise<Brief> {
  const { store, provider, clock, user, audienceId, date } = input;

  const audience = store.getAudience(audienceId);
  if (!audience || audience.orgId !== user.orgId) {
    throw new AccessDenied('audience_not_found', 'No such audience for this organization.', 404);
  }
  assert(
    canReviewAudience(user, audience),
    'approval_required',
    'Generating a brief needs approval permission and membership of the audience.',
  );

  // Authorization runs before the read: only rows this caller may see are loaded.
  const visible = store.listUpdatesVisibleTo(user, { audienceId });
  const sources = visible.filter((u) => u.status === 'approved');
  // A second, independent check that nothing from a wider or narrower audience slipped in.
  assertSourcesMatchAudience(audienceId, sources);

  const athletes = new Map(store.athletesFor(user).map((a) => [a.id, a]));
  const users = new Map(store.listUsers(user.orgId).map((u) => [u.id, u]));

  const priorApproved = store
    .listBriefsVisibleTo(user, { audienceId })
    .filter((b) => b.status === 'approved')
    .sort((a, b) => (a.approvedAt ?? '').localeCompare(b.approvedAt ?? ''));
  const last = priorApproved[priorApproved.length - 1];
  const sinceIso = last?.createdAt ?? `${date}T00:00:00`;

  const ctx: DeterministicContext = {
    updates: sources,
    decisions: store.listDecisionsVisibleTo(user).filter((d) => d.audienceId === audienceId),
    athletes,
    users,
    today: date,
    sinceIso,
    sensitiveAudience: audience.sensitive,
  };

  const briefId = store.nextId('B');
  const items: BriefItem[] = [];
  let seq = 0;
  const nextItemId = (): string => {
    seq += 1;
    return `${briefId}-I${String(seq).padStart(2, '0')}`;
  };

  for (const d of runDeterministic(ctx)) {
    items.push({
      id: nextItemId(),
      section: d.section,
      origin: 'deterministic',
      title: d.title,
      detail: d.detail,
      sourceUpdateIds: d.sourceUpdateIds,
      athleteId: d.athleteId,
      reviewState: 'needs_review',
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      clarifyingQuestion: null,
      relatedDecisionId: d.relatedDecisionId,
      flags: d.flags,
    });
  }

  // ------------------------------------------------------------------ AI pass
  const labels = buildNameLabels({
    sourceAthleteIds: sources.map((s) => s.athleteId),
    athletes: [...athletes.values()],
    staff: [...users.values()],
    organizationName: store.getOrganization(user.orgId)?.name ?? null,
  });
  const notes: AiNote[] = sources.map((s) => ({
    sourceId: s.id,
    department: s.department,
    athleteLabel: labels.athleteLabel(s.athleteId),
    date: s.createdAt.slice(0, 10),
    text: labels.hide(s.body, s.athleteId),
    requestedAction: s.requestedAction ? labels.hide(s.requestedAction, s.athleteId) : null,
  }));
  const request: AiRequest = {
    huddleDate: date,
    audienceLabel: audience.sensitive ? 'restricted performance audience' : 'performance audience',
    notes,
  };

  // Independent re-check immediately before the model call.
  for (const s of sources) {
    if (!canReadUpdate(user, s) || s.audienceId !== audienceId) {
      throw new AccessDenied('preflight_failed', 'Refused to send an unauthorized source to the model.');
    }
  }

  let aiSummaries: AiSummary[] = [];
  let itemsProposed = 0;
  let rejections: string[] = [];
  let available = true;
  let unavailableReason: string | null = null;

  try {
    const raw = await provider.analyze(request);
    const rawDisagreements = Array.isArray((raw as { possibleDisagreements?: unknown[] })?.possibleDisagreements)
      ? ((raw as { possibleDisagreements: unknown[] }).possibleDisagreements as unknown[]).length
      : 0;
    itemsProposed = rawDisagreements;

    const { envelope, rejections: rejected } = validateAiOutput(
      raw,
      sources.map((s) => s.id),
    );
    rejections = rejected;

    aiSummaries = envelope.summaries.map((s) => ({
      sourceUpdateId: s.sourceId,
      summary: labels.restore(s.summary),
    }));

    const sourceById = new Map(sources.map((s) => [s.id, s]));
    for (const d of envelope.possibleDisagreements) {
      const cited = d.sourceIds.map((id) => sourceById.get(id)!);
      const flags: ItemFlag[] = ['ai_unverified'];
      if (audience.sensitive) flags.push('sensitive_source');
      if (cited.some((s) => detectUntrustedContent(s.body))) flags.push('untrusted_content');
      const athleteId = cited[0]?.athleteId ?? null;

      items.push({
        id: nextItemId(),
        section: 'possibleDisagreements',
        origin: 'ai',
        title: `Possible disagreement on ${athleteId ? (athletes.get(athleteId)?.name ?? 'an athlete') : 'an athlete'}`,
        detail: labels.restore(d.description),
        sourceUpdateIds: d.sourceIds,
        athleteId,
        reviewState: 'needs_review',
        reviewedBy: null,
        reviewedAt: null,
        reviewNote: null,
        clarifyingQuestion: labels.restore(d.clarifyingQuestion),
        relatedDecisionId: null,
        flags,
      });
    }
  } catch (err) {
    available = false;
    unavailableReason =
      `The configured provider did not return a usable response (${(err as Error).name}). ` +
      'The brief below is the part computed in code. No provider was substituted.';
  }

  // The model call takes time. If a source was withdrawn, moved or revised while
  // it ran, or the caller lost access, this brief was never true: do not save it.
  const caller = store.findUser(user.id);
  assert(
    !!caller && canReviewAudience(caller, audience),
    'approval_required',
    'Your access changed while the brief was being built.',
  );
  const changed = sources.some((s) => {
    const now = store.getUpdateUnchecked(s.id);
    return !now || now.status !== 'approved' || now.audienceId !== audienceId || now.body !== s.body;
  });
  assert(!changed, 'sources_changed', 'A source changed while the brief was being built. Build it again.', 409);

  const brief: Brief = {
    id: briefId,
    orgId: user.orgId,
    audienceId,
    date,
    status: 'draft',
    createdBy: user.id,
    createdAt: clock.now().toISOString(),
    approvedBy: null,
    approvedAt: null,
    invalidatedReason: null,
    items,
    sourceUpdateIds: sources.map((s) => s.id),
    aiSummaries,
    ai: {
      provider: provider.kind,
      label: provider.label,
      available,
      unavailableReason,
      itemsProposed,
      itemsRejected: rejections.length,
      rejectionReasons: rejections,
    },
  };

  return store.saveBrief(brief);
}

export type ReviewAction = 'confirm' | 'edit' | 'dismiss';

export function reviewBriefItem(
  store: Store,
  clock: Clock,
  user: StaffUser,
  briefId: string,
  itemId: string,
  action: ReviewAction,
  note: string | null,
): Brief {
  const brief = store.getBriefVisibleTo(user, briefId);
  if (!brief) throw new AccessDenied('brief_not_found', 'No such brief.', 404);
  const audience = store.getAudience(brief.audienceId)!;
  assert(canReviewAudience(user, audience), 'approval_required', 'Reviewing items needs approval permission.');
  assert(brief.status === 'draft', 'brief_not_draft', 'Only a draft brief can be reviewed.', 409);

  const item = brief.items.find((i) => i.id === itemId);
  if (!item) throw new AccessDenied('item_not_found', 'No such item on this brief.', 404);

  if (action === 'edit') {
    assert(!!note && note.trim().length > 0, 'edit_requires_text', 'An edit needs replacement text.', 400);
    item.detail = note!.trim();
    item.reviewState = 'edited';
  } else {
    item.reviewState = action === 'confirm' ? 'confirmed' : 'dismissed';
    item.reviewNote = note?.trim() ?? null;
  }
  item.reviewedBy = user.id;
  item.reviewedAt = clock.now().toISOString();

  return store.saveBrief(brief);
}

export function approveBrief(store: Store, clock: Clock, user: StaffUser, briefId: string): Brief {
  const brief = store.getBriefVisibleTo(user, briefId);
  if (!brief) throw new AccessDenied('brief_not_found', 'No such brief.', 404);
  const audience = store.getAudience(brief.audienceId)!;
  assert(
    canReviewAudience(user, audience),
    'approval_required',
    'Approving a brief needs approval permission for this audience.',
  );
  assert(brief.status === 'draft', 'brief_not_draft', 'Only a draft brief can be approved.', 409);

  const pending = brief.items.filter((i) => i.reviewState === 'needs_review');
  assert(
    pending.length === 0,
    'items_pending_review',
    `${pending.length} item(s) still need a person to confirm, edit, or dismiss them.`,
    409,
  );

  brief.status = 'approved';
  brief.approvedBy = user.id;
  brief.approvedAt = clock.now().toISOString();
  return store.saveBrief(brief);
}
