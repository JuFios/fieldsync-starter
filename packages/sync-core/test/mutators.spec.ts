import {
  ALLOWED_TRANSITIONS,
  isMutatorName,
  MUTATORS,
  MutationRejected,
  mutatorNamed,
  partsInState,
  ticketEdit,
  type MutatorTx,
} from '../src/mutators';
import { MAX_PART_QUANTITY, type EntityName, type Row, type TicketStatus } from '../src/types';

/** The time a FakeTx reports; mutators must take every timestamp from it. */
const TX_TIME = '2030-01-02T03:04:05.678Z';

class FakeTx implements MutatorTx {
  readonly rows = new Map<string, Row>();

  constructor(initial: Array<[EntityName, string, Row]> = []) {
    for (const [entity, id, row] of initial) this.rows.set(`${entity}/${id}`, row);
  }

  now() {
    return TX_TIME;
  }

  get(entity: EntityName, id: string) {
    return this.rows.get(`${entity}/${id}`);
  }

  put(entity: EntityName, id: string, row: Row) {
    this.rows.set(`${entity}/${id}`, row);
  }

  insert(entity: EntityName, id: string, row: Row) {
    const key = `${entity}/${id}`;
    if (this.rows.has(key)) throw new MutationRejected('ID_CONFLICT', `${entity} ${id} already exists`);
    this.rows.set(key, row);
  }

  del(entity: EntityName, id: string) {
    this.rows.delete(`${entity}/${id}`);
  }

  partsOf(ticketId: string): Row[] {
    return partsInState(this.rows, ticketId);
  }
}

const TICKET = '11111111-1111-4111-8111-111111111111';
const PART = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';

const ticket = (status: string): Row => ({ id: TICKET, siteId: SITE, title: 't', description: '', status });

/** Runs a mutator that must reject and returns the rejection, failing the test if it does not throw. */
function rejectionOf(run: () => void): MutationRejected {
  let thrown: unknown;
  try {
    run();
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(MutationRejected);
  return thrown as MutationRejected;
}

describe('ticket mutators', () => {
  it('creates a ticket in the open status', () => {
    const tx = new FakeTx();
    MUTATORS['ticket.create'].apply(tx, { id: TICKET, siteId: SITE, title: 'Broken pump', description: '' });
    expect(tx.rows.size).toBe(1);
    const [created] = [...tx.rows.values()];
    expect(created?.status).toBe('open');
    expect(created?.siteId).toBe(SITE);
  });

  it('creates the ticket under the id the client chose', () => {
    const tx = new FakeTx();
    MUTATORS['ticket.create'].apply(tx, { id: TICKET, siteId: SITE, title: 'Broken pump', description: '' });
    expect([...tx.rows.keys()]).toEqual([`ticket/${TICKET}`]);
    expect(tx.get('ticket', TICKET)?.id).toBe(TICKET);
  });

  it('writes the same ticket every time the same create is applied', () => {
    const args = { id: TICKET, siteId: SITE, title: 'Broken pump', description: '' };
    const first = new FakeTx();
    const second = new FakeTx();
    MUTATORS['ticket.create'].apply(first, args);
    MUTATORS['ticket.create'].apply(second, args);
    expect([...second.rows]).toEqual([...first.rows]);
  });

  it('rejects a create with an id that is already taken', () => {
    const tx = new FakeTx([['ticket', TICKET, ticket('done')]]);
    const err = rejectionOf(() =>
      MUTATORS['ticket.create'].apply(tx, { id: TICKET, siteId: SITE, title: 'Again', description: '' }),
    );
    expect(err.code).toBe('ID_CONFLICT');
    expect(tx.get('ticket', TICKET)?.status).toBe('done');
  });

  it('takes the timestamps of a created ticket from the transaction', () => {
    const tx = new FakeTx();
    MUTATORS['ticket.create'].apply(tx, { id: TICKET, siteId: SITE, title: 'Broken pump', description: '' });
    expect(tx.get('ticket', TICKET)).toMatchObject({ createdAt: TX_TIME, updatedAt: TX_TIME });
  });

  it('takes the update time of an edited ticket from the transaction', () => {
    const tx = new FakeTx([['ticket', TICKET, ticket('open')]]);
    MUTATORS['ticket.update'].apply(tx, { id: TICKET, siteId: SITE, title: 'Renamed', description: '' });
    expect(tx.get('ticket', TICKET)?.updatedAt).toBe(TX_TIME);
    MUTATORS['ticket.setStatus'].apply(tx, { id: TICKET, siteId: SITE, from: 'open', to: 'in_progress' });
    expect(tx.get('ticket', TICKET)?.updatedAt).toBe(TX_TIME);
  });

  it('rejects an update for a ticket that does not exist', () => {
    const tx = new FakeTx();
    const err = rejectionOf(() =>
      MUTATORS['ticket.update'].apply(tx, { id: TICKET, siteId: SITE, title: 'x', description: '' }),
    );
    expect(err.code).toBe('NOT_FOUND');
    expect(tx.rows.size).toBe(0);
  });

  it('moves a ticket along an allowed transition', () => {
    const tx = new FakeTx([['ticket', TICKET, ticket('open')]]);
    MUTATORS['ticket.setStatus'].apply(tx, { id: TICKET, siteId: SITE, from: 'open', to: 'in_progress' });
    expect(tx.get('ticket', TICKET)?.status).toBe('in_progress');
  });

  it('rejects an invalid status transition', () => {
    const tx = new FakeTx([['ticket', TICKET, ticket('done')]]);
    const err = rejectionOf(() =>
      MUTATORS['ticket.setStatus'].apply(tx, { id: TICKET, siteId: SITE, from: 'done', to: 'in_progress' }),
    );
    expect(err.code).toBe('INVALID_TRANSITION');
    expect(tx.get('ticket', TICKET)?.status).toBe('done');
  });
});

describe('ticket status machine', () => {
  const STATUSES: TicketStatus[] = ['open', 'in_progress', 'done', 'cancelled'];
  /** The whole table, written out, so a change to the state machine has to change this test. */
  const EXPECTED: Record<TicketStatus, TicketStatus[]> = {
    open: ['in_progress', 'cancelled'],
    in_progress: ['done', 'open', 'cancelled'],
    done: ['open'],
    cancelled: [],
  };

  it('allows exactly the documented transitions', () => {
    expect(ALLOWED_TRANSITIONS).toEqual(EXPECTED);
  });

  const pairs = STATUSES.flatMap((from) => STATUSES.map((to) => [from, to] as const));

  it.each(pairs)('%s -> %s is applied exactly when the table allows it', (from, to) => {
    const tx = new FakeTx([['ticket', TICKET, ticket(from)]]);
    const run = () => MUTATORS['ticket.setStatus'].apply(tx, { id: TICKET, siteId: SITE, from, to });
    if (EXPECTED[from].includes(to)) {
      run();
      expect(tx.get('ticket', TICKET)).toMatchObject({ status: to, updatedAt: TX_TIME });
    } else {
      const err = rejectionOf(run);
      expect({ code: err.code, details: err.details }).toEqual({
        code: 'INVALID_TRANSITION',
        details: { from, to, allowed: EXPECTED[from] },
      });
      expect(tx.get('ticket', TICKET)?.status).toBe(from);
    }
  });

  it.each(STATUSES)(
    'rejects a change made from an outdated status with the current one and what it allows (now %s)',
    (current) => {
      // A step the user could take from what they saw, to a status the ticket is not in now.
      const [from, to] = pairs.find(([f, t]) => f !== current && t !== current && EXPECTED[f].includes(t)) as [
        TicketStatus,
        TicketStatus,
      ];
      const tx = new FakeTx([['ticket', TICKET, ticket(current)]]);
      const err = rejectionOf(() => MUTATORS['ticket.setStatus'].apply(tx, { id: TICKET, siteId: SITE, from, to }));
      expect({ code: err.code, details: err.details }).toEqual({
        code: 'STATUS_CONFLICT',
        details: { current, allowed: EXPECTED[current] },
      });
      expect(tx.get('ticket', TICKET)?.status).toBe(current);
    },
  );
});

describe('the same status change by two users', () => {
  const steps = (Object.entries(ALLOWED_TRANSITIONS) as Array<[TicketStatus, readonly TicketStatus[]]>).flatMap(
    ([from, targets]) => targets.map((to) => [from, to] as const),
  );

  it.each(steps)(
    'accepts %s -> %s once the ticket is already there, writing nothing: no conflict, as for an edit to the stored value',
    (from, to) => {
      const stored = ticket(to);
      const tx = new FakeTx([['ticket', TICKET, stored]]);
      MUTATORS['ticket.setStatus'].apply(tx, { id: TICKET, siteId: SITE, from, to });
      expect(tx.get('ticket', TICKET)).toBe(stored);
    },
  );

  it('still rejects a step the state machine does not have, whatever the ticket holds now', () => {
    const tx = new FakeTx([['ticket', TICKET, ticket('in_progress')]]);
    const err = rejectionOf(() =>
      MUTATORS['ticket.setStatus'].apply(tx, { id: TICKET, siteId: SITE, from: 'done', to: 'in_progress' }),
    );
    expect(err.code).toBe('STATUS_CONFLICT');
  });
});

describe('part mutators', () => {
  it('rejects a part whose id is already taken instead of reporting it as added', () => {
    const existing = { id: PART, ticketId: TICKET, siteId: SITE, name: 'Seal', quantity: 1 };
    const tx = new FakeTx([
      ['ticket', TICKET, ticket('open')],
      ['part', PART, existing],
    ]);
    const err = rejectionOf(() =>
      MUTATORS['part.add'].apply(tx, { id: PART, ticketId: TICKET, siteId: SITE, name: 'Valve', quantity: 5 }),
    );
    expect(err.code).toBe('ID_CONFLICT');
    expect(tx.get('part', PART)).toEqual(existing);
  });

  it('does not let a quantity go below zero', () => {
    const tx = new FakeTx([['part', PART, { id: PART, quantity: 1 }]]);
    const err = rejectionOf(() => MUTATORS['part.adjust'].apply(tx, { id: PART, siteId: SITE, delta: -2 }));
    expect({ code: err.code, details: err.details }).toEqual({
      code: 'NEGATIVE_QUANTITY',
      details: { quantity: 1, delta: -2 },
    });
    expect(tx.get('part', PART)?.quantity).toBe(1);
  });

  it('adds to the quantity', () => {
    const tx = new FakeTx([['part', PART, { id: PART, quantity: 1 }]]);
    MUTATORS['part.adjust'].apply(tx, { id: PART, siteId: SITE, delta: 3 });
    expect(tx.get('part', PART)?.quantity).toBe(4);
  });

  it('writes nothing for an adjustment by zero', () => {
    const stored = { id: PART, quantity: 4 };
    const tx = new FakeTx([['part', PART, stored]]);
    MUTATORS['part.adjust'].apply(tx, { id: PART, siteId: SITE, delta: 0 });
    expect(tx.get('part', PART)).toBe(stored);
  });

  it(`takes a quantity up to ${MAX_PART_QUANTITY} and refuses more, as a new part does`, () => {
    const tx = new FakeTx([['part', PART, { id: PART, quantity: MAX_PART_QUANTITY - 2 }]]);
    MUTATORS['part.adjust'].apply(tx, { id: PART, siteId: SITE, delta: 2 });
    expect(tx.get('part', PART)?.quantity).toBe(MAX_PART_QUANTITY);
    const err = rejectionOf(() => MUTATORS['part.adjust'].apply(tx, { id: PART, siteId: SITE, delta: 1 }));
    expect({ code: err.code, details: err.details }).toEqual({
      code: 'QUANTITY_TOO_LARGE',
      details: { quantity: MAX_PART_QUANTITY, delta: 1, max: MAX_PART_QUANTITY },
    });
    expect(tx.get('part', PART)?.quantity).toBe(MAX_PART_QUANTITY);
  });
});

describe('mutatorNamed', () => {
  it.each(Object.keys(MUTATORS))('finds %s', (name) => {
    expect(mutatorNamed(name)).toBe(MUTATORS[name as keyof typeof MUTATORS]);
    expect(isMutatorName(name)).toBe(true);
  });

  it.each(['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf', '', 'ticket.Create'])(
    'finds nothing for %j, inherited names included',
    (name) => {
      expect(mutatorNamed(name)).toBeUndefined();
      expect(isMutatorName(name)).toBe(false);
    },
  );
});

describe('ticket.update merges edits of different fields', () => {
  const stored: Row = { ...ticket('open'), title: 'Pump', description: 'Leaks' };
  const update = (args: Record<string, unknown>) => {
    const tx = new FakeTx([['ticket', TICKET, stored]]);
    MUTATORS['ticket.update'].apply(tx, { id: TICKET, siteId: SITE, ...args });
    return tx.get('ticket', TICKET);
  };
  const rejection = (args: Record<string, unknown>) => rejectionOf(() => update(args) as unknown as void);

  it('changes only the title, keeping the description', () => {
    expect(update({ title: 'Pump 2' })).toMatchObject({ title: 'Pump 2', description: 'Leaks', updatedAt: TX_TIME });
  });

  it('changes only the description, keeping the title', () => {
    expect(update({ description: '' })).toMatchObject({ title: 'Pump', description: '' });
  });

  it('writes both fields of an edit without a base, as the original form did', () => {
    expect(update({ title: 'A', description: 'B' })).toMatchObject({ title: 'A', description: 'B' });
  });

  it('applies an edit whose base is still the stored value', () => {
    expect(update({ title: 'Pump 2', base: { title: 'Pump' } })).toMatchObject({ title: 'Pump 2' });
  });

  it('ignores the base of a field the edit does not change', () => {
    expect(update({ title: 'Pump 2', base: { title: 'Pump', description: 'old' } })).toMatchObject({ title: 'Pump 2' });
  });

  it('rejects an edit of a field changed since, with the current and the typed value', () => {
    const err = rejection({
      title: 'Main pump',
      description: 'Leaks badly',
      base: { title: 'Old', description: 'Old' },
    });
    expect({ code: err.code, message: err.message, details: err.details }).toEqual({
      code: 'FIELD_CONFLICT',
      message: 'title and description were changed by someone else',
      details: {
        fields: [
          { field: 'title', current: 'Pump', yours: 'Main pump' },
          { field: 'description', current: 'Leaks', yours: 'Leaks badly' },
        ],
      },
    });
  });

  it('does not conflict when the edit writes the value already stored, and writes nothing then', () => {
    expect(update({ title: 'Pump', base: { title: 'Old' } })).toBe(stored);
  });

  it('writes the fields that differ when another one of the edit holds the stored value', () => {
    expect(update({ title: 'Pump', description: 'Dry' })).toMatchObject({
      title: 'Pump',
      description: 'Dry',
      updatedAt: TX_TIME,
    });
  });

  it.each([
    [{}, 'An edit must change the title or the description'],
    [{ description: 5 }, 'description must be a string'],
    [{ title: 'T', base: [] }, 'base must be an object'],
    [{ title: 'T', base: { title: 1 } }, 'base.title must be a string'],
  ])('rejects %j as BAD_ARGS', (args, message) => {
    const err = rejection(args);
    expect({ code: err.code, message: err.message }).toEqual({ code: 'BAD_ARGS', message });
  });
});

describe('ticketEdit', () => {
  const t = { id: TICKET, siteId: SITE };
  const seen = { title: 'Pump', description: 'Leaks' };

  it('sends only the changed fields, each with the value the user saw', () => {
    expect(ticketEdit(t, seen, { title: 'Pump 2', description: 'Leaks' })).toEqual({
      id: TICKET,
      siteId: SITE,
      title: 'Pump 2',
      base: { title: 'Pump' },
    });
  });

  it('is undefined when nothing changed', () => {
    expect(ticketEdit(t, seen, seen)).toBeUndefined();
  });
});

describe('ticket.move', () => {
  const TO = '66666666-6666-4666-8666-666666666666';
  const OTHER_TICKET = '55555555-5555-4555-8555-555555555555';
  const OTHER_PART = '44444444-4444-4444-8444-444444444444';
  const part = (id: string, ticketId: string): Row => ({ id, ticketId, siteId: SITE, name: 'Seal', quantity: 1 });

  it('moves the ticket and every one of its parts, and only its parts, to the new site', () => {
    const tx = new FakeTx([
      ['ticket', TICKET, ticket('in_progress')],
      ['part', PART, part(PART, TICKET)],
      ['part', OTHER_PART, part(OTHER_PART, OTHER_TICKET)],
    ]);
    MUTATORS['ticket.move'].apply(tx, { id: TICKET, siteId: SITE, toSiteId: TO });
    expect(tx.get('ticket', TICKET)).toEqual({ ...ticket('in_progress'), siteId: TO, updatedAt: TX_TIME });
    expect(tx.get('part', PART)).toEqual({ ...part(PART, TICKET), siteId: TO });
    expect(tx.get('part', OTHER_PART)).toEqual(part(OTHER_PART, OTHER_TICKET));
  });

  it('changes nothing when the ticket is already in that site', () => {
    const tx = new FakeTx([['ticket', TICKET, ticket('open')]]);
    MUTATORS['ticket.move'].apply(tx, { id: TICKET, siteId: SITE, toSiteId: SITE });
    expect(tx.get('ticket', TICKET)).toEqual(ticket('open'));
  });

  it('rejects a ticket that does not exist', () => {
    const err = rejectionOf(() =>
      MUTATORS['ticket.move'].apply(new FakeTx(), { id: TICKET, siteId: SITE, toSiteId: TO }),
    );
    expect(err.code).toBe('NOT_FOUND');
  });

  it.each(['', 'not-a-uuid', 'ABCDEF01-2345-4678-89AB-CDEF01234567', 7, undefined])(
    'rejects a target site %p that is not a UUID',
    (toSiteId) => {
      const tx = new FakeTx([['ticket', TICKET, ticket('open')]]);
      expect(rejectionOf(() => MUTATORS['ticket.move'].apply(tx, { id: TICKET, siteId: SITE, toSiteId })).code).toBe(
        'BAD_ARGS',
      );
      expect(tx.get('ticket', TICKET)).toEqual(ticket('open'));
    },
  );

  it('declares the ticket whose parts it needs', () => {
    expect(MUTATORS['ticket.move'].partsOf?.({ id: TICKET, siteId: SITE, toSiteId: TO })).toBe(TICKET);
  });
});

describe('ticket.delete', () => {
  it('deletes the ticket together with its parts, and only its parts', () => {
    const OTHER = '44444444-4444-4444-8444-444444444444';
    const tx = new FakeTx([
      ['ticket', TICKET, ticket('open')],
      ['part', PART, { id: PART, ticketId: TICKET, siteId: SITE, name: 'Seal', quantity: 1 }],
      [
        'part',
        OTHER,
        { id: OTHER, ticketId: '55555555-5555-4555-8555-555555555555', siteId: SITE, name: 'Valve', quantity: 1 },
      ],
    ]);
    MUTATORS['ticket.delete'].apply(tx, { id: TICKET, siteId: SITE });
    expect([...tx.rows.keys()]).toEqual([`part/${OTHER}`]);
  });

  it('declares the ticket whose parts it needs', () => {
    expect(MUTATORS['ticket.delete'].partsOf?.({ id: TICKET, siteId: SITE })).toBe(TICKET);
  });
});
