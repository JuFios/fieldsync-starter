import { ApiProperty, ApiPropertyOptional, getSchemaPath, type ApiResponseOptions } from '@nestjs/swagger';
import { REQUEST_ID_HEADER } from './logging';
import { PROBLEM_CODES, PROBLEM_JSON } from './problem';

/** The `headers` of a response in the OpenAPI description. */
type HeadersObject = NonNullable<ApiResponseOptions['headers']>;

// Pieces of the OpenAPI description shared by the controllers: the problem document every error is
// answered with, and the response headers the server sets.

/** An error answer (RFC 9457), as the problem filter sends it. */
export class ProblemDto {
  @ApiProperty({ example: 'about:blank' })
  type!: string;

  @ApiProperty({ example: 'Conflict' })
  title!: string;

  @ApiProperty({ type: 'integer', example: 409 })
  status!: number;

  @ApiProperty({ example: 'Mutation 3 does not follow the last applied one; expected 2' })
  detail!: string;

  @ApiProperty({ enum: PROBLEM_CODES })
  code!: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, example: { expected: 2 } })
  details?: Record<string, unknown>;

  @ApiPropertyOptional({ type: [String], description: 'One message per invalid field (400).' })
  errors?: string[];
}

/** Which headers an answer carries. */
export interface AnswerHeaders {
  /**
   * `X-Request-Id`, on by default. The request logger names a request after the body parser has read
   * its body, so an answer to a body it refused (too large, or not JSON) has none.
   */
  requestId?: boolean;
  /** `Retry-After`: the 429 and 503 answers. */
  retryAfter?: boolean;
  /** `Cache-Control: no-store`: sync answers and every 410. */
  noStore?: boolean;
}

/** The response headers of an answer, for the OpenAPI description. */
export function answerHeaders({
  requestId = true,
  retryAfter = false,
  noStore = false,
}: AnswerHeaders = {}): HeadersObject {
  return {
    ...(requestId
      ? {
          [REQUEST_ID_HEADER]: {
            description:
              'Id the server gave the request; every log record of the request carries it. Missing when the ' +
              'body could not be read (too large, or not JSON): such a request is refused before it is named.',
            schema: { type: 'string', format: 'uuid' },
          },
        }
      : {}),
    ...(retryAfter
      ? {
          'Retry-After': {
            description: 'Seconds to wait before sending the request again.',
            schema: { type: 'integer', minimum: 1 },
          },
        }
      : {}),
    ...(noStore
      ? {
          'Cache-Control': {
            description: 'No cache may store the answer.',
            schema: { type: 'string', example: 'no-store' },
          },
        }
      : {}),
  };
}

/**
 * An error answer for the OpenAPI description: a problem document (RFC 9457) under its own media type,
 * `application/problem+json`, which is what the error filter sends, with the headers it sets. A
 * controller that uses it declares ProblemDto with `@ApiExtraModels`, since a schema named only by
 * `getSchemaPath` is not collected.
 */
export function problemResponse(description: string, headers: AnswerHeaders = {}): ApiResponseOptions {
  return {
    description,
    headers: answerHeaders(headers),
    content: { [PROBLEM_JSON]: { schema: { $ref: getSchemaPath(ProblemDto) } } },
  };
}
