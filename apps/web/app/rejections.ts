import {
  ALLOWED_TRANSITIONS,
  ticketEdit,
  EXPIRED_REJECTION_MESSAGE,
  WITHHELD_REJECTION_MESSAGE,
  type EditableTicketField,
  type MutatorName,
  type RejectedMutation,
  type RejectionDetails,
  type Row,
  type SiteInfo,
  type TicketStatus,
} from '@fieldsync/sync-core';

/** What the user can do about a rejected change. */
export type RejectionAction =
  /** Queue another change in its place (it answers the rejection, see `mutate`'s `resolves`). */
  | { kind: 'mutate'; label: string; name: MutatorName; args: Record<string, unknown> }
  /** Accept that the change was not made. */
  | { kind: 'dismiss'; label: string };

export interface RejectionView {
  /** Which change it was, in the user's words. */
  title: string;
  /** Why the server refused it, and what that means now. */
  explanation: string;
  actions: RejectionAction[];
}

export interface RejectionContext {
  /** The rows as the user sees them now (the client's view). */
  view: ReadonlyMap<string, Row>;
  /** The sites the user can access, with their names. */
  sites: readonly SiteInfo[];
  /** A new id for a row created again. */
  newId: () => string;
}

const STATUSES: readonly TicketStatus[] = ['open', 'in_progress', 'done', 'cancelled'];
const STATUS_WORDS: Readonly<Record<TicketStatus, string>> = {
  open: 'open',
  in_progress: 'in progress',
  done: 'done',
  cancelled: 'cancelled',
};

export function isStatus(value: unknown): value is TicketStatus {
  return (STATUSES as readonly unknown[]).includes(value);
}

/** A status in the user's words; anything else as it is. */
export function statusWord(value: unknown): string {
  return isStatus(value) ? STATUS_WORDS[value] : String(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function details<C extends keyof RejectionDetails>(r: RejectedMutation, code: C): RejectionDetails[C] | undefined {
  return r.code === code ? (r.details as RejectionDetails[C] | undefined) : undefined;
}

const dismiss = (label = 'Dismiss'): RejectionAction => ({ kind: 'dismiss', label });

/** The ticket a change is about, as the user sees it now, if they still see it. */
function ticketOf(r: RejectedMutation, view: ReadonlyMap<string, Row>): Row | undefined {
  const { name, args } = r.mutation;
  const id = name.startsWith('part.')
    ? text(view.get(`part/${text(args.id)}`)?.ticketId) || text(args.ticketId)
    : text(args.id);
  return view.get(`ticket/${id}`);
}

function titleOf(r: RejectedMutation, view: ReadonlyMap<string, Row>): string {
  const { name, args } = r.mutation;
  const ticket = ticketOf(r, view);
  const of = ticket ? ` of “${text(ticket.title)}”` : '';
  switch (name) {
    case 'ticket.create':
      return `New ticket “${text(args.title)}”`;
    case 'ticket.update':
      return `Edit${of}`;
    case 'ticket.setStatus':
      return `Status change${of}: ${statusWord(args.from)} → ${statusWord(args.to)}`;
    case 'ticket.delete':
      return `Deleting a ticket${of}`;
    case 'ticket.move':
      return `Moving a ticket${of} to another site`;
    case 'part.add':
      return `New part “${text(args.name)}”${of}`;
    case 'part.adjust': {
      const delta = typeof args.delta === 'number' ? args.delta : 0;
      const part = view.get(`part/${text(args.id)}`);
      return `Quantity ${delta > 0 ? '+' : ''}${delta} of ${part ? `“${text(part.name)}”` : 'a part'}`;
    }
  }
}

/** Status changes that may follow the ticket's status now, as actions. */
function statusSteps(ticket: Row): RejectionAction[] {
  const now = ticket.status;
  if (!isStatus(now)) return [];
  return ALLOWED_TRANSITIONS[now].map((to) => ({
    kind: 'mutate' as const,
    label: `Set to ${statusWord(to)}`,
    name: 'ticket.setStatus' as const,
    args: { id: text(ticket.id), siteId: text(ticket.siteId), from: now, to },
  }));
}

function statusNow(ticket: Row | undefined, fallback: unknown): string {
  return statusWord(ticket?.status ?? fallback);
}

/**
 * How a rejection is shown, for every code: what happened in words, and what can be done about it.
 * Actions act on the state the user sees now (a status or a quantity that changed since the rejection
 * is taken as it is now), so an answer is made against current data, not against the data of the
 * rejection.
 */
export function describeRejection(r: RejectedMutation, ctx: RejectionContext): RejectionView {
  const title = titleOf(r, ctx.view);
  const { name, args } = r.mutation;
  const ticket = ticketOf(r, ctx.view);
  if (r.message === WITHHELD_REJECTION_MESSAGE && r.details === undefined) {
    return {
      title,
      explanation: 'You no longer have access to the site of this change, so the reason it was refused is not shown.',
      actions: [dismiss()],
    };
  }
  if (r.message === EXPIRED_REJECTION_MESSAGE && r.details === undefined) {
    return {
      title,
      explanation:
        'The server refused this change long ago, while this device was offline, and no longer keeps the reason. ' +
        'What you see is the current state.',
      actions: [dismiss()],
    };
  }
  switch (r.code) {
    case 'STATUS_CONFLICT': {
      const d = details(r, 'STATUS_CONFLICT');
      const steps = ticket ? statusSteps(ticket) : [];
      return {
        title,
        explanation:
          `Someone set the status to “${statusWord(d?.current)}” before your change reached the server. ` +
          (ticket
            ? steps.length > 0
              ? `It is “${statusNow(ticket, d?.current)}” now; choose the next step, or keep it as it is.`
              : `It is “${statusNow(ticket, d?.current)}” now, and no further step is possible.`
            : 'The ticket is no longer on this device.'),
        actions: [...steps, dismiss('Keep it')],
      };
    }
    case 'INVALID_TRANSITION': {
      const d = details(r, 'INVALID_TRANSITION');
      const steps = ticket ? statusSteps(ticket) : [];
      return {
        title,
        explanation:
          `A ticket cannot go from “${statusWord(d?.from ?? args.from)}” to “${statusWord(d?.to ?? args.to)}”. ` +
          (steps.length > 0 ? `It is “${statusNow(ticket, d?.from)}” now; choose an allowed step.` : ''),
        actions: [...steps, dismiss()],
      };
    }
    case 'FIELD_CONFLICT': {
      const fields = details(r, 'FIELD_CONFLICT')?.fields ?? [];
      const listed = fields.map((f) => `${f.field}: now “${f.current}”, yours “${f.yours}”`).join('; ');
      const actions: RejectionAction[] = [];
      if (ticket && fields.length > 0) {
        const seen = { title: text(ticket.title), description: text(ticket.description) };
        const typed: Record<EditableTicketField, string> = { ...seen };
        for (const f of fields) typed[f.field] = f.yours;
        const edit = ticketEdit({ id: text(ticket.id), siteId: text(ticket.siteId) }, seen, typed);
        if (edit) actions.push({ kind: 'mutate', label: 'Keep mine', name: 'ticket.update', args: edit });
      }
      return {
        title,
        explanation: `Someone else changed the same fields before your edit reached the server (${listed}).`,
        actions: [...actions, dismiss('Keep current')],
      };
    }
    case 'NEGATIVE_QUANTITY':
    case 'QUANTITY_TOO_LARGE': {
      const part = ctx.view.get(`part/${text(args.id)}`);
      const d = r.code === 'QUANTITY_TOO_LARGE' ? details(r, 'QUANTITY_TOO_LARGE') : details(r, 'NEGATIVE_QUANTITY');
      const quantity = typeof part?.quantity === 'number' ? part.quantity : (d?.quantity ?? 0);
      const max = r.code === 'QUANTITY_TOO_LARGE' ? (details(r, 'QUANTITY_TOO_LARGE')?.max ?? 0) : 0;
      const actions: RejectionAction[] = [];
      const target = r.code === 'NEGATIVE_QUANTITY' ? 0 : max;
      if (part && quantity !== target) {
        actions.push({
          kind: 'mutate',
          label: r.code === 'NEGATIVE_QUANTITY' ? `Take all ${quantity}` : `Raise to ${max}`,
          name: 'part.adjust',
          args: { id: text(part.id), siteId: text(part.siteId), delta: target - quantity },
        });
      }
      return {
        title,
        explanation:
          r.code === 'NEGATIVE_QUANTITY'
            ? `There are ${quantity} now; the change would take the quantity below zero.`
            : `There are ${quantity} now; the change would take the quantity above ${max}.`,
        actions: [...actions, dismiss()],
      };
    }
    case 'NOT_FOUND':
      return {
        title,
        explanation:
          'The ticket or part no longer exists, or it is no longer in a site you can access (deleted, moved, or your access was revoked).',
        actions: [dismiss()],
      };
    case 'FORBIDDEN': {
      const elsewhere =
        name === 'ticket.create'
          ? ctx.sites
              .filter((s) => s.id !== args.siteId)
              .map((s): RejectionAction => ({
                kind: 'mutate',
                label: `Create in ${s.name}`,
                name: 'ticket.create',
                args: { ...args, id: ctx.newId(), siteId: s.id },
              }))
          : [];
      return {
        title,
        explanation: 'You do not have access to that site: it was never yours, or your access was revoked.',
        actions: [...elsewhere, dismiss()],
      };
    }
    case 'ID_CONFLICT':
      return {
        title,
        explanation: 'Something with the same id exists already.',
        actions: [
          ...(name === 'ticket.create' || name === 'part.add'
            ? [{ kind: 'mutate' as const, label: 'Create it again', name, args: { ...args, id: ctx.newId() } }]
            : []),
          dismiss(),
        ],
      };
    case 'INTERNAL':
      return {
        title,
        explanation: 'The server failed to apply this change.',
        actions: [{ kind: 'mutate', label: 'Try again', name, args }, dismiss()],
      };
    case 'UNKNOWN_MUTATOR':
      return {
        title,
        explanation: 'The server does not know this kind of change: it runs another version of FieldSync.',
        actions: [dismiss()],
      };
    case 'BAD_ARGS':
      return {
        title,
        explanation: `The server did not accept the values of this change: ${r.message}`,
        actions: [dismiss()],
      };
  }
}
