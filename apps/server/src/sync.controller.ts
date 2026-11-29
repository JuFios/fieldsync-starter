import { Body, Controller, Delete, Get, Header, Param, Post, Query, Req, Sse, type MessageEvent } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiHeader,
  ApiInternalServerErrorResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiProduces,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Observable } from 'rxjs';
import { PROTOCOL_HEADER } from '@fieldsync/sync-core';
import { AccessService } from './access';
import type { AuthedRequest } from './auth';
import { Db } from './db';
import { PullService } from './pull.service';
import { RateLimit } from './rate-limit';
import { SUPPORTED_PROTOCOL } from './protocol.guard';
import { PushService } from './push.service';
import { SnapshotService } from './snapshot.service';
import { StreamService } from './stream.service';
import {
  clientIdOf,
  ClientParamsDto,
  MeResponseDto,
  ProblemDto,
  PullQueryDto,
  PullResponseDto,
  PushRequestDto,
  PushResponseDto,
  pushRequestOf,
  RetiredClientDto,
  SnapshotPageDto,
  SnapshotQueryDto,
} from './sync.dto';

@ApiTags('sync')
@ApiBearerAuth()
@ApiHeader({
  name: PROTOCOL_HEADER,
  required: true,
  description: `Version of the sync protocol the client speaks (this server: ${SUPPORTED_PROTOCOL.min} to ${SUPPORTED_PROTOCOL.max}).`,
})
@ApiBadRequestResponse({
  description:
    'A client without a supported protocol version (CLIENT_UPDATE_REQUIRED, details.min/max): update the app.',
  type: ProblemDto,
})
@ApiServiceUnavailableResponse({
  description:
    'A client newer than the server (SERVER_UPDATE_REQUIRED), or a database failure that may pass, such as a lock ' +
    'wait or a lost connection (TRANSIENT): nothing was applied; retry after Retry-After.',
  type: ProblemDto,
})
@ApiUnauthorizedResponse({ description: 'Missing or unknown bearer token.', type: ProblemDto })
@ApiInternalServerErrorResponse({ description: 'An unexpected failure (code INTERNAL).', type: ProblemDto })
@ApiTooManyRequestsResponse({
  description: 'Over a request limit of the user or of the address (TOO_MANY_REQUESTS): retry after Retry-After.',
  type: ProblemDto,
})
@Controller()
export class SyncController {
  constructor(
    private readonly db: Db,
    private readonly pushService: PushService,
    private readonly pullService: PullService,
    private readonly snapshotService: SnapshotService,
    private readonly streams: StreamService,
    private readonly access: AccessService,
  ) {}

  @Get('me')
  @RateLimit('read')
  @ApiOperation({ summary: 'The authenticated user and the sites they can access' })
  @ApiOkResponse({ type: MeResponseDto })
  async me(@Req() req: AuthedRequest): Promise<MeResponseDto> {
    const siteIds = await this.access.sites(this.db, req.user);
    const { rows } = await this.db.query<{ id: string; name: string }>(
      `SELECT id, name FROM sites WHERE id = ANY($1) ORDER BY name`,
      [siteIds],
    );
    return { id: req.user.id, role: req.user.role, sites: rows };
  }

  @Post('sync/push')
  @RateLimit('write')
  @ApiOperation({
    summary: 'Apply a batch of mutations from one client',
    description:
      'Mutations are applied in order, each in its own transaction, at most once however many copies arrive. ' +
      'A copy of a handled mutation gets the original result. A rejected mutation is final and does not stop the batch.',
  })
  @ApiCreatedResponse({ description: 'One result per mutation.', type: PushResponseDto })
  @ApiBadRequestResponse({ description: 'A malformed body (code BAD_REQUEST, errors per field).', type: ProblemDto })
  @ApiConflictResponse({
    description: 'A mutation id skips ahead of the last applied one (MUTATION_OUT_OF_ORDER, details.expected).',
    type: ProblemDto,
  })
  @ApiGoneResponse({
    description: 'The client id was retired (CLIENT_RETIRED, details.lastMutationId): continue under the new id.',
    type: ProblemDto,
  })
  @ApiForbiddenResponse({
    description: 'The client id belongs to another user (CLIENT_FORBIDDEN): nothing was applied.',
    type: ProblemDto,
  })
  @ApiPayloadTooLargeResponse({ description: 'The body exceeds JSON_BODY_LIMIT_BYTES.', type: ProblemDto })
  @ApiUnauthorizedResponse({
    description:
      'Missing or unknown bearer token, or one replaced or revoked while the batch was applied: the role and the ' +
      'token are read again for every mutation, and the mutations before it stay applied.',
    type: ProblemDto,
  })
  @ApiServiceUnavailableResponse({
    description:
      'A transient database failure (TRANSIENT, Retry-After): the mutations before it were applied (all of them when ' +
      'it came after the last one); a retry gets their outcomes as copies.',
    type: ProblemDto,
  })
  push(@Req() req: AuthedRequest, @Body() body: PushRequestDto) {
    return this.pushService.push(req, pushRequestOf(body));
  }

  @Delete('sync/clients/:clientId')
  @RateLimit('write')
  @ApiOperation({
    summary: 'Retire a client id of the user',
    description:
      'After a 409 MUTATION_OUT_OF_ORDER the client continues under a new id. Once retired, an id applies no new ' +
      'mutation (410 CLIENT_RETIRED), so a late copy of an old request cannot apply what the client sends again ' +
      'under the new id; copies of handled mutations still get their results. Idempotent.',
  })
  @ApiOkResponse({ type: RetiredClientDto })
  @ApiBadRequestResponse({
    description: 'A client id that is not a UUID (code BAD_REQUEST); or an unsupported protocol version, as above.',
    type: ProblemDto,
  })
  @ApiForbiddenResponse({ description: 'The id belongs to another user (CLIENT_FORBIDDEN).', type: ProblemDto })
  @ApiServiceUnavailableResponse({
    description: 'A transient database failure (TRANSIENT, Retry-After).',
    type: ProblemDto,
  })
  @Header('Cache-Control', 'no-store')
  retire(@Req() req: AuthedRequest, @Param() params: ClientParamsDto) {
    return this.pushService.retire(req.user, clientIdOf(params.clientId));
  }

  @Get('sync/pull')
  @RateLimit('read')
  @ApiOperation({
    summary: 'Changes after a cursor, for the sites the user can access',
    description: 'One snapshot: the page, the cursor and lastMutationId are consistent with each other.',
  })
  @ApiOkResponse({ type: PullResponseDto })
  @ApiBadRequestResponse({ description: 'A cursor, limit or client id that is not valid.', type: ProblemDto })
  @ApiForbiddenResponse({ description: 'The client id belongs to another user (CLIENT_FORBIDDEN).', type: ProblemDto })
  @ApiGoneResponse({
    description:
      'The cursor is below the floor of the change log, or ahead of its head after the database went back to an ' +
      'older state (RESET_REQUIRED, details.floor, details.head): reload the state from GET /sync/snapshot.',
    type: ProblemDto,
  })
  @ApiServiceUnavailableResponse({
    description: 'A transient database failure (TRANSIENT, Retry-After).',
    type: ProblemDto,
  })
  // Sync answers are the user's data and change with every write: never stored by a cache.
  @Header('Cache-Control', 'no-store')
  pull(@Req() req: AuthedRequest, @Query() query: PullQueryDto) {
    const clientId = query.clientId === undefined ? undefined : clientIdOf(query.clientId);
    return this.pullService.pull(req.user, query.cursor, query.limit, clientId);
  }

  @Get('sync/snapshot')
  @RateLimit('read')
  @ApiOperation({
    summary: 'The live state of the sites the user can access, page by page',
    description:
      'For a client without state, or one answered RESET_REQUIRED. The first page fixes the watermark (the head of ' +
      'the change log); every next page passes it with the key of the previous page. After the last page the ' +
      'client pulls from the watermark and only then replaces its state.',
  })
  @ApiOkResponse({ type: SnapshotPageDto })
  @ApiBadRequestResponse({
    description: 'An incomplete or invalid page key, or a limit out of range.',
    type: ProblemDto,
  })
  @ApiGoneResponse({
    description:
      'The watermark fell below the floor of the change log, or is ahead of its head after the database went back ' +
      'to an older state (RESET_REQUIRED): start a new snapshot.',
    type: ProblemDto,
  })
  @ApiServiceUnavailableResponse({
    description: 'A transient database failure (TRANSIENT, Retry-After).',
    type: ProblemDto,
  })
  @Header('Cache-Control', 'no-store')
  snapshot(@Req() req: AuthedRequest, @Query() query: SnapshotQueryDto) {
    const after =
      query.afterSite !== undefined && query.afterEntity !== undefined && query.afterId !== undefined
        ? { siteId: query.afterSite, entity: query.afterEntity, id: query.afterId }
        : undefined;
    return this.snapshotService.page(req.user, {
      watermark: query.watermark,
      after,
      limit: query.limit,
      ...(query.sites === undefined ? {} : { sites: query.sites.map((s) => s.toLowerCase()) }),
    });
  }

  @Sse('sync/stream')
  @RateLimit('stream')
  @ApiOperation({
    summary: 'Server-sent events: a `poke` event whenever an accessible site changes',
    description:
      'The first event is `ready` with `{ heartbeatMs }`; then `poke` (merged within 250 ms) whenever a site of the ' +
      'user changes, and `heartbeat` every heartbeatMs. The client pulls after `ready` and after every poke, and ' +
      'reconnects when the stream stays silent for three heartbeat intervals.',
  })
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description:
      'An open event stream. Access is checked again at every heartbeat: the stream ends once the token is no ' +
      'longer valid, and a change of the sites sends a poke.',
  })
  @ApiTooManyRequestsResponse({
    description: 'The user has STREAMS_PER_USER streams open on this server (TOO_MANY_REQUESTS, Retry-After).',
    type: ProblemDto,
  })
  // Synchronous on purpose: Nest 10 starts listening for the connection's close only once the handler
  // has returned the Observable, so a client that left while an async handler awaited would leave
  // its subscription behind. The sites are looked up inside the Observable instead.
  stream(@Req() req: AuthedRequest): Observable<MessageEvent> {
    return this.streams.events({
      user: req.user.id,
      // The token is checked again with the sites, at the start and at every heartbeat.
      sites: () => this.access.sitesIfStillSignedIn(this.db, req.user, req.tokenHash),
      backedUp: () => req.socket.writableNeedDrain,
      drop: () => req.socket.destroy(),
    });
  }
}
