import { randomUUID } from 'node:crypto';
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type Mutation, type PushResponse } from '@fieldsync/sync-core';

/** The API the web app talks to: the URL its bundle was built with, as in playwright.config.ts. */
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

/**
 * Pushes mutations as the user of `token` from a client of its own, as another device of that user
 * (or an admin's) would; for what the web app has no screen for yet, such as moving a ticket.
 * Throws unless every mutation is applied.
 */
export async function pushAs(token: string, mutations: Array<Pick<Mutation, 'name' | 'args'>>): Promise<void> {
  const res = await fetch(`${API_URL}/sync/push`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    },
    body: JSON.stringify({ clientId: randomUUID(), mutations: mutations.map((m, i) => ({ id: i + 1, ...m })) }),
  });
  const body = (await res.json()) as PushResponse;
  if (res.status !== 201 || !body.results.every((r) => r.status === 'applied')) {
    throw new Error(`push answered ${res.status} ${JSON.stringify(body)}`);
  }
}
