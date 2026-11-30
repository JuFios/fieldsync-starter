import { Writable } from 'node:stream';

/** A record of the application's JSON log. */
export type LogRecord = Record<string, unknown> & { msg?: string; level?: string; event?: string };

/**
 * A destination for the application's log that keeps every line it writes, as written and parsed,
 * so that a test can look for a secret in the raw text and for fields in the records.
 */
export class LogCapture extends Writable {
  readonly lines: string[] = [];
  private partial = '';

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    const text = this.partial + chunk.toString();
    const parts = text.split('\n');
    this.partial = parts.pop() ?? '';
    this.lines.push(...parts.filter((line) => line !== ''));
    done();
  }

  /** Every record, parsed; a line that is not JSON fails the test that reads it. */
  get records(): LogRecord[] {
    return this.lines.map((line) => JSON.parse(line) as LogRecord);
  }

  /** The records of one event. */
  events(event: string): LogRecord[] {
    return this.records.filter((record) => record.event === event);
  }
}
