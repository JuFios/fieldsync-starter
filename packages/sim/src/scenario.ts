import { ALLOWED_TRANSITIONS, ticketEdit, type MutatorName, type Row, type TicketStatus } from '@fieldsync/sync-core';
import type { ActionKind, Profile } from './profiles';
import type { Fixtures, SimUser } from './types';

/** A concrete user action: the mutation a user's click produces. */
export interface Action {
  name: MutatorName;
  args: Record<string, unknown>;
}

/**
 * The generated part of a user action. The rows a user acts on exist only once the run is under
 * way, so a command carries choices (which row, which status, what text) and {@link generateAction}
 * applies them to what the client shows when the command runs. Picks are taken modulo the number of
 * candidates, so they shrink towards the first candidate.
 */
export interface ActionParams {
  /** Act on one of the two "hot" rows (most picks: users of a site work on the same few jobs). */
  hot: boolean;
  pick: number;
  sitePick: number;
  title: string;
  description: string;
  /** Which fields an edit changes; the others keep what the user saw. */
  editFields: 'title' | 'description' | 'both';
  /** Ask for a status the UI would not offer (an outdated screen) instead of an allowed one. */
  offScript: boolean;
  statusPick: number;
  partName: string;
  quantity: number;
  /** A positive adjustment (`increase-part`). */
  increase: number;
  /** Any adjustment, zero and negative included (`adjust-part`). */
  delta: number;
}

/** The id of the n-th object of a run (UUID version 4 layout), unique within the run. */
export function simUuid(kind: number, n: number): string {
  const hex = (n >>> 0).toString(16).padStart(12, '0');
  return `00000000-0000-4000-8${kind.toString(16).padStart(3, '0')}-${hex}`;
}

/**
 * The sites and users of a profile. Ids and tokens are derived from positions, not drawn at random:
 * they never matter to a scenario, and fixed values keep them out of the generated, shrunk input.
 */
export function buildFixtures(profile: Profile): Fixtures {
  const sites = Array.from({ length: profile.sites }, (_, i) => ({ id: simUuid(1, i + 1), name: `Site ${i + 1}` }));
  const users: SimUser[] = profile.users.map((spec, i) => ({
    id: simUuid(2, i + 1),
    name: `${spec.role} ${i + 1}`,
    role: spec.role,
    token: `sim-${profile.name}-user-${i + 1}`,
    sites:
      spec.role === 'admin'
        ? []
        : spec.sites.map((index) => {
            const site = sites[index];
            if (!site) throw new Error(`profile ${profile.name}: user ${i} names site ${index}, which does not exist`);
            return site.id;
          }),
  }));
  return { sites, users };
}

/**
 * The sites a user may read and write when a run starts: every site for an admin. Independent of the
 * server's code; `revoke` and `grant` steps change a technician's sites later (see `SimSystem`).
 */
export function accessibleSites(user: SimUser, fixtures: Fixtures): ReadonlySet<string> {
  return new Set(user.role === 'admin' ? fixtures.sites.map((s) => s.id) : user.sites);
}

const STATUSES: readonly TicketStatus[] = ['open', 'in_progress', 'done', 'cancelled'];

/**
 * What a user sees and may act on: the sites the user can access now (to create or move a ticket
 * in), and the rows the client shows, which may still hold a site whose access was just revoked.
 */
export interface ActorView {
  sites: readonly string[];
  tickets: readonly Row[];
  parts: readonly Row[];
}

const nth = <T>(items: readonly T[], pick: number): T => items[pick % items.length] as T;

/** The row to act on: rows are ordered by id, so the hot set is the same on every client that has it. */
function pickRow(rows: readonly Row[], params: ActionParams): Row | undefined {
  if (rows.length === 0) return undefined;
  const byId = [...rows].sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
  return nth(params.hot ? byId.slice(0, 2) : byId, params.pick);
}

/**
 * Turns an action kind into a concrete mutation, as a user of the client would produce it from what
 * the client shows. When there is nothing to act on (no ticket to edit yet), the user creates a
 * ticket instead; a user without any site can do nothing then (undefined). `newId` is the id a new
 * row gets, as the client chooses it before the mutation.
 */
export function generateAction(
  kind: ActionKind,
  view: ActorView,
  params: ActionParams,
  newId: () => string,
): Action | undefined {
  const ticket = pickRow(view.tickets, params);
  const part = pickRow(view.parts, params);
  const create = (): Action | undefined =>
    view.sites.length === 0
      ? undefined
      : {
          name: 'ticket.create',
          args: {
            id: newId(),
            siteId: nth(view.sites, params.sitePick),
            title: params.title,
            description: params.description,
          },
        };
  switch (kind) {
    case 'create-ticket':
      return create();
    case 'edit-ticket':
      if (!ticket) return create();
      {
        const seen = { title: String(ticket.title), description: String(ticket.description) };
        const typed = {
          title: params.editFields === 'description' ? seen.title : params.title,
          description: params.editFields === 'title' ? seen.description : params.description,
        };
        // An edit that changes nothing is not sent, as in the UI: write a different title instead.
        const args =
          ticketEdit({ id: String(ticket.id), siteId: String(ticket.siteId) }, seen, typed) ??
          ticketEdit({ id: String(ticket.id), siteId: String(ticket.siteId) }, seen, {
            ...seen,
            title: seen.title === 'Edited' ? 'Edited again' : 'Edited',
          });
        return { name: 'ticket.update', args: args as Record<string, unknown> };
      }
    case 'change-status': {
      if (!ticket) return create();
      const from = ticket.status as TicketStatus;
      const allowed = ALLOWED_TRANSITIONS[from];
      const to =
        allowed.length > 0 && !params.offScript ? nth(allowed, params.statusPick) : nth(STATUSES, params.statusPick);
      return { name: 'ticket.setStatus', args: { id: ticket.id, siteId: ticket.siteId, from, to } };
    }
    case 'delete-ticket':
      if (!ticket) return create();
      return { name: 'ticket.delete', args: { id: ticket.id, siteId: ticket.siteId } };
    case 'add-part':
      if (!ticket) return create();
      return {
        name: 'part.add',
        args: {
          id: newId(),
          ticketId: ticket.id,
          siteId: ticket.siteId,
          name: params.partName,
          quantity: params.quantity,
        },
      };
    case 'increase-part':
      if (!part) return create();
      return { name: 'part.adjust', args: { id: part.id, siteId: part.siteId, delta: params.increase } };
    case 'adjust-part':
      if (!part) return create();
      return { name: 'part.adjust', args: { id: part.id, siteId: part.siteId, delta: params.delta } };
    case 'move-ticket': {
      const others = view.sites.filter((site) => site !== ticket?.siteId);
      if (!ticket || others.length === 0) return create();
      return {
        name: 'ticket.move',
        args: { id: ticket.id, siteId: ticket.siteId, toSiteId: nth(others, params.sitePick) },
      };
    }
  }
}
