import { BadRequestException, Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PullQueryDto } from '../src/sync/sync.dto';
import { IntegerIn, RequestValidationPipe } from '../src/common/validation';

class Sample {
  @IntegerIn(0, 500)
  value!: number;
}

function check(value: unknown): { value: unknown; problems: string[] } {
  const sample = plainToInstance(Sample, { value });
  const problems = validateSync(sample, { stopAtFirstError: true }).flatMap((e) => Object.values(e.constraints ?? {}));
  return { value: sample.value, problems };
}

describe('IntegerIn', () => {
  it.each([
    ['0', 0],
    ['500', 500],
    [' 42 ', 42],
    [7, 7],
  ])('converts %j to the integer %d', (input, expected) => {
    expect(check(input)).toEqual({ value: expected, problems: [] });
  });

  it.each([['1e3'], ['0x10'], ['1.5'], [''], ['abc'], [['1', '2']], [null], [true], ['501'], ['-1'], [1.5]])(
    'rejects %j with one message',
    (input) => {
      expect(check(input).problems).toEqual(['value must be an integer from 0 to 500']);
    },
  );

  it('uses the message it is given', () => {
    class Custom {
      @IntegerIn(1, 2, { message: 'custom' })
      value!: number;
    }
    const errors = validateSync(plainToInstance(Custom, { value: '9' }), { stopAtFirstError: true });
    expect(errors.flatMap((e) => Object.values(e.constraints ?? {}))).toEqual(['custom']);
  });
});

describe('RequestValidationPipe', () => {
  const pipe = new RequestValidationPipe({ whitelist: true, transform: true, stopAtFirstError: true });

  it('answers a request class-transformer cannot copy with 400, and logs why without its values', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const value = { cursor: '0', secret: { constructor: 'value-not-to-log' } };
      await expect(pipe.transform(value, { type: 'query', metatype: PullQueryDto })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(warn).toHaveBeenCalledWith(
        { event: 'request.unconvertible', target: 'PullQueryDto', err: expect.any(TypeError) },
        'A request could not be copied into its DTO',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('value-not-to-log');
    } finally {
      warn.mockRestore();
    }
  });

  it('passes validation errors through as they are, without logging them', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      await expect(pipe.transform({ cursor: 'abc' }, { type: 'query', metatype: PullQueryDto })).rejects.toMatchObject({
        response: { message: [expect.stringContaining('cursor')] },
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
