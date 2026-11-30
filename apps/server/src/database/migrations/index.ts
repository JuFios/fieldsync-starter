import { InitialSchema1795564800000 } from './1795564800000-initial-schema';
import { MutationResults1795651200000 } from './1795651200000-mutation-results';
import { LogHead1795737600000 } from './1795737600000-log-head';
import { PartTicketIndex1795824000000 } from './1795824000000-part-ticket-index';
import { DeleteOrphanParts1795910400000 } from './1795910400000-delete-orphan-parts';
import { ClientIdUuid1795996800000 } from './1795996800000-client-id-uuid';
import { LogFloor1796083200000 } from './1796083200000-log-floor';
import { LogLifecycleIndexes1796169600000 } from './1796169600000-log-lifecycle-indexes';
import { KeepTombstones1796256000000 } from './1796256000000-keep-tombstones';
import { RetiredClients1796342400000 } from './1796342400000-retired-clients';
import { TokenHashes1796428800000 } from './1796428800000-token-hashes';
import { ChangeLogSiteIndex1796515200000 } from './1796515200000-change-log-site-index';
import { MutationResultSites1796601600000 } from './1796601600000-mutation-result-sites';
import { ChangeLogAuthor1796688000000 } from './1796688000000-change-log-author';
import { KeptRejectionCodes1796774400000 } from './1796774400000-kept-rejection-codes';

/** All migrations, oldest first. Listed explicitly so the build output needs no file globbing. */
export const MIGRATIONS = [
  InitialSchema1795564800000,
  MutationResults1795651200000,
  LogHead1795737600000,
  PartTicketIndex1795824000000,
  DeleteOrphanParts1795910400000,
  ClientIdUuid1795996800000,
  LogFloor1796083200000,
  LogLifecycleIndexes1796169600000,
  KeepTombstones1796256000000,
  RetiredClients1796342400000,
  TokenHashes1796428800000,
  ChangeLogSiteIndex1796515200000,
  MutationResultSites1796601600000,
  ChangeLogAuthor1796688000000,
  KeptRejectionCodes1796774400000,
];
