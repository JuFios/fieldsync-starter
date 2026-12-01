import { randomUUID } from 'node:crypto';
import { asClientId, asMutationId, HttpTransport, MemoryStorage, SyncClient } from '@fieldsync/sync-core';
import type { Fixtures } from '../support/fixtures';
import { eventually } from '../support/stream';

const PROBE_TIMEOUT_MS = 10_000;

/** One idle client receives a ticket written through the other server, on a site of its own. */
async function checkDelivery(writerUrl: string, readerUrl: string, token: string, siteId: string): Promise<void> {
  const deadline = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const transport = new HttpTransport(readerUrl, token, (input, init) =>
    fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline }),
  );
  const stream = transport.stream.bind(transport);
  let ready = false;
  let watching = false;
  let poked = false;
  let closed = false;
  transport.stream = async (onEvent, init) => {
    try {
      await stream((event) => {
        if (event.type === 'ready') ready = true;
        if (watching && event.type === 'poke') poked = true;
        onEvent(event);
      }, init);
    } finally {
      if (!deadline.aborted) closed = true;
    }
  };

  const reader = new SyncClient({
    clientId: asClientId(randomUUID()),
    transport,
    storage: new MemoryStorage(),
    live: true,
  });
  try {
    await eventually(() => ready || closed || deadline.aborted, PROBE_TIMEOUT_MS);
    if (!ready || closed || deadline.aborted) throw new Error('the reader did not open a stable SSE stream');
    // The ready event starts a sync. Finish it before the write so it cannot deliver the probe.
    await reader.sync();
    if (reader.status !== 'idle' || closed || deadline.aborted)
      throw new Error('the reader did not finish its initial sync');

    const writer = new HttpTransport(writerUrl, token);
    const id = randomUUID();
    watching = true;
    const result = await writer.push(
      {
        clientId: asClientId(randomUUID()),
        mutations: [
          { id: asMutationId(1), name: 'ticket.create', args: { id, siteId, title: 'SSE probe', description: '' } },
        ],
      },
      { signal: deadline },
    );
    if (result.results[0]?.status !== 'applied') throw new Error('the probe write was not applied');

    // The reader stays on its original stream and does not sync again until a poke makes it pull.
    const delivered = () => poked && reader.rows('ticket').some((ticket) => ticket.id === id);
    await eventually(() => delivered() || closed || deadline.aborted, PROBE_TIMEOUT_MS);
    if (closed) throw new Error('the SSE stream closed before the probe completed');
    if (!poked) throw new Error('no poke reached the reader after the probe write');
    if (!delivered()) throw new Error('the reader did not pull the probe ticket after the poke');
  } finally {
    reader.dispose();
  }
}

/** Probe both directions independently so a write in one cannot wake the other reader. */
export async function checkCrossInstanceSse(servers: { a: string; b: string }, fixtures: Fixtures): Promise<string[]> {
  const problems = await Promise.all(
    (
      [
        ['a', 'b'],
        ['b', 'a'],
      ] as const
    ).map(async ([from, to]) => {
      try {
        const site = await fixtures.site(`SSE ${from} to ${to}`);
        const { token } = await fixtures.technician(site);
        await checkDelivery(servers[from], servers[to], token, site);
        return undefined;
      } catch (err) {
        return `SSE ${from} -> ${to}: ${err instanceof Error ? err.message : String(err)}`;
      }
    }),
  );
  return problems.filter((problem) => problem !== undefined);
}
