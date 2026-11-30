import {
  asMutationId,
  EXPIRED_REJECTION_MESSAGE,
  REJECTION_CODES,
  WITHHELD_REJECTION_MESSAGE,
  type Mutation,
  type RejectedMutation,
  type Rejection,
  type Row,
} from '@fieldsync/sync-core';
import { describeRejection, type RejectionAction } from '../app/_lib/rejections';
import { NORTH, SOUTH, ticket } from './support';

const T = 'a0000000-0000-4000-8000-000000000001';
const P = 'b0000000-0000-4000-8000-000000000001';

function rejected(mutation: Omit<Mutation, 'id'>, rejection: Rejection, seq = 1): RejectedMutation {
  return { seq, mutation: { id: asMutationId(1), ...mutation }, ...rejection };
}

const view = (...rows: Array<[string, Row]>) => new Map(rows);
const context = (rows: Map<string, Row> = new Map()) => ({
  view: rows,
  sites: [
    { id: NORTH, name: 'North' },
    { id: SOUTH, name: 'South' },
  ],
  newId: () => 'c0000000-0000-4000-8000-00000000000c',
});
const labels = (actions: RejectionAction[]) => actions.map((a) => a.label);

describe('describeRejection', () => {
  it('offers the steps allowed from the status the ticket has now after a status conflict', () => {
    const r = rejected(
      { name: 'ticket.setStatus', args: { id: T, siteId: NORTH, from: 'open', to: 'in_progress' } },
      {
        code: 'STATUS_CONFLICT',
        message: 'Status is now "in_progress"',
        details: { current: 'in_progress', allowed: [] },
      },
    );
    // Someone moved it on again since the rejection: the current status counts.
    const shown = describeRejection(r, context(view([`ticket/${T}`, ticket(T, 'Pump', { status: 'done' })])));
    expect(shown.title).toBe('Status change of “Pump”: open → in progress');
    expect(shown.explanation).toContain('It is “done” now');
    expect(labels(shown.actions)).toEqual(['Set to open', 'Keep it']);
    expect(shown.actions[0]).toEqual({
      kind: 'mutate',
      label: 'Set to open',
      name: 'ticket.setStatus',
      args: { id: T, siteId: NORTH, from: 'done', to: 'open' },
    });
  });

  it('offers the allowed steps after an invalid transition, and says when there is none', () => {
    const r = rejected(
      { name: 'ticket.setStatus', args: { id: T, siteId: NORTH, from: 'cancelled', to: 'open' } },
      { code: 'INVALID_TRANSITION', message: 'no', details: { from: 'cancelled', to: 'open', allowed: [] } },
    );
    const shown = describeRejection(r, context(view([`ticket/${T}`, ticket(T, 'Pump', { status: 'cancelled' })])));
    expect(shown.explanation).toContain('cannot go from “cancelled” to “open”');
    expect(labels(shown.actions)).toEqual(['Dismiss']);
  });

  it('keeps the user’s values over the current ones, as an edit based on the current ones', () => {
    const r = rejected(
      { name: 'ticket.update', args: { id: T, siteId: NORTH, title: 'Mine', base: { title: 'Old' } } },
      {
        code: 'FIELD_CONFLICT',
        message: 'changed',
        details: { fields: [{ field: 'title', current: 'Theirs', yours: 'Mine' }] },
      },
    );
    const shown = describeRejection(r, context(view([`ticket/${T}`, ticket(T, 'Theirs', { description: 'd' })])));
    expect(shown.explanation).toContain('title: now “Theirs”, yours “Mine”');
    expect(labels(shown.actions)).toEqual(['Keep mine', 'Keep current']);
    expect(shown.actions[0]).toMatchObject({
      name: 'ticket.update',
      args: { id: T, siteId: NORTH, title: 'Mine', base: { title: 'Theirs' } },
    });
  });

  it.each([
    ['NEGATIVE_QUANTITY', -5, { quantity: 2, delta: -5 }, 'Take all 2', -2],
    ['QUANTITY_TOO_LARGE', 5, { quantity: 998, delta: 5, max: 1000 }, 'Raise to 1000', 2],
  ] as const)(
    'offers a quantity within the limits after %s, from the quantity there is now',
    (code, delta, details, label, fix) => {
      const r = rejected(
        { name: 'part.adjust', args: { id: P, siteId: NORTH, delta } },
        { code, message: 'no', details },
      );
      const part: Row = { id: P, ticketId: T, siteId: NORTH, name: 'Seal', quantity: details.quantity };
      const shown = describeRejection(r, context(view([`part/${P}`, part])));
      expect(shown.title).toBe(`Quantity ${delta > 0 ? '+' : ''}${delta} of “Seal”`);
      expect(labels(shown.actions)).toEqual([label, 'Dismiss']);
      expect(shown.actions[0]).toMatchObject({ name: 'part.adjust', args: { id: P, delta: fix } });
    },
  );

  it('offers to create a ticket in another site of the user after FORBIDDEN', () => {
    const r = rejected(
      { name: 'ticket.create', args: { id: T, siteId: NORTH, title: 'Pump', description: '' } },
      { code: 'FORBIDDEN', message: 'no access' },
    );
    const shown = describeRejection(r, context());
    expect(shown.explanation).toContain('your access was revoked');
    expect(labels(shown.actions)).toEqual(['Create in South', 'Dismiss']);
    expect(shown.actions[0]).toMatchObject({ args: { siteId: SOUTH, id: 'c0000000-0000-4000-8000-00000000000c' } });
  });

  it('creates again under a new id after ID_CONFLICT, and retries after INTERNAL', () => {
    const create = {
      name: 'part.add' as const,
      args: { id: P, ticketId: T, siteId: NORTH, name: 'Seal', quantity: 1 },
    };
    expect(
      labels(describeRejection(rejected(create, { code: 'ID_CONFLICT', message: 'x' }), context()).actions),
    ).toEqual(['Create it again', 'Dismiss']);
    const retry = describeRejection(rejected(create, { code: 'INTERNAL', message: 'x' }), context()).actions[0];
    expect(retry).toEqual({ kind: 'mutate', label: 'Try again', ...create });
  });

  it('says that the reason is withheld once access to the site was lost', () => {
    const r = rejected(
      { name: 'ticket.update', args: { id: T, siteId: NORTH, title: 'x' } },
      { code: 'FIELD_CONFLICT', message: WITHHELD_REJECTION_MESSAGE },
    );
    const shown = describeRejection(r, context());
    expect(shown.explanation).toContain('no longer have access');
    expect(labels(shown.actions)).toEqual(['Dismiss']);
  });

  it('says that the reason is no longer kept, for a rejection answered after the retention', () => {
    const r = rejected(
      { name: 'ticket.update', args: { id: T, siteId: NORTH, title: 'x' } },
      { code: 'FIELD_CONFLICT', message: EXPIRED_REJECTION_MESSAGE },
    );
    const shown = describeRejection(r, context());
    expect(shown.explanation).toContain('no longer keeps the reason');
    expect(labels(shown.actions)).toEqual(['Dismiss']);
  });

  it.each(REJECTION_CODES)('explains %s in words and offers at least a way to dismiss it', (code) => {
    const r = rejected(
      { name: 'ticket.update', args: { id: T, siteId: NORTH, title: 'x' } },
      { code, message: 'reason' },
    );
    const shown = describeRejection(r, context());
    expect(shown.explanation.length).toBeGreaterThan(20);
    expect(shown.actions.some((a) => a.kind === 'dismiss')).toBe(true);
  });
});
