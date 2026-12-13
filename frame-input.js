import { Buffer } from 'node:buffer';

// the longest valid frame is 122 bytes (244 hex characters). A longer line,
// leaving room for surrounding whitespace, is discarded while it is read, so
// input without line breaks cannot grow memory without bound.
export const MAX_LINE_LENGTH = 512;

// frames queued for the adapter before reading pauses, so a producer faster than
// mfglibInternalSendPacket is held back by the pipe instead of growing the queue.
const MAX_PENDING = 16;

// parse one outbound frame given as a hex string into raw bytes, enforcing the
// mfglibInternalSendPacket contract: even-length hex, and a length strictly
// between 3 and 123 bytes (the radio overwrites the last two bytes with the
// CRC, so the frame must carry a 2-byte FCS placeholder). Throws on invalid input.
export function parseOutboundFrame(hex) {
  const trimmed = String(hex).trim();
  if (!/^[0-9a-f]+$/i.test(trimmed) || trimmed.length % 2) {
    throw new Error('expected an even-length hex frame');
  }
  const frame = Buffer.from(trimmed, 'hex');
  if (frame.length <= 3 || frame.length >= 123) {
    throw new Error(`frame length ${frame.length} is out of mfglib bounds (3 < length < 123)`);
  }
  return frame;
}

// read newline-terminated hex frames from `input` and hand each one, in order and
// one at a time, to `submit(frame)`, which resolves to the SLStatus returned by
// mfglibInternalSendPacket. Every stage is logged, so a transmission attempt is
// observable end to end: frame read, bytes submitted, status returned. Any other
// status than OK is an error, so a frame the adapter refuses is reported even
// without -v. A returned OK only means the adapter accepted the frame for transmission, not that any
// device received it. Returns a promise that resolves once the input has ended
// or failed and every frame read has been submitted; it never rejects, so a
// failing input stops sending but never the capture.
export function readOutboundFrames(input, { submit, logger, okStatus = 0, statusName = () => undefined, namespace = 'ember-sniff', maxPending = MAX_PENDING }) {
  let count = 0; // non-blank lines, numbered in input order
  let queued = 0; // valid frames among them
  let pending = 0; // queued frames not submitted yet
  let paused = false;
  let partial = ''; // an unterminated line carried over to the next chunk
  let discarding = false; // skipping the rest of an overlong line
  let finished = false;
  let sending = Promise.resolve();

  const ignore = reason => logger.error(`TX #${++count}: ignoring outbound frame: ${reason}`, namespace);
  const tooLong = `line exceeds ${MAX_LINE_LENGTH} characters`;

  const onLine = line => {
    if (!line.trim()) {
      return;
    }
    if (line.length > MAX_LINE_LENGTH) {
      ignore(tooLong);
      return;
    }
    let frame;
    try {
      frame = parseOutboundFrame(line);
    } catch (err) {
      ignore(err.message);
      return;
    }
    const id = ++count;
    queued++;
    logger.info(`TX #${id}: read ${frame.length}-byte frame from stdin`, namespace);

    if (++pending >= maxPending && !paused) {
      paused = true;
      input.pause();
    }
    sending = sending.then(async () => {
      try {
        logger.info(`TX #${id}: submitting ${frame.length} bytes to mfglibInternalSendPacket`, namespace);
        const status = await submit(frame);
        const message = `TX #${id}: mfglibInternalSendPacket returned status=${statusName(status) ?? 'UNKNOWN'} (0x${Number(status).toString(16).padStart(4, '0')})`;
        if (status === okStatus) {
          logger.info(message, namespace);
        } else {
          logger.error(message, namespace);
        }
      } catch (err) {
        logger.error(`TX #${id}: failed to send frame: ${err instanceof Error ? err.message : String(err)}`, namespace);
      } finally {
        if (--pending < maxPending && paused) {
          paused = false;
          input.resume();
        }
      }
    });
  };

  input.on('data', chunk => {
    const lines = (partial + (typeof chunk === 'string' ? chunk : chunk.toString('latin1'))).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      if (discarding) { // the end of an overlong line, already reported
        discarding = false;
      } else {
        onLine(line);
      }
    }
    if (partial.length > MAX_LINE_LENGTH) {
      if (!discarding) {
        discarding = true;
        ignore(tooLong);
      }
      partial = '';
    }
  });

  return new Promise(resolve => {
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      sending.then(() => {
        const ignored = count - queued;
        logger.info(`Outbound frame input (stdin) ended after ${queued} frame(s)${ignored ? ` and ${ignored} ignored line(s)` : ''}; no further frames will be sent`, namespace);
        resolve();
      });
    };
    input.on('end', () => {
      if (partial.trim() && !discarding) { // possibly truncated, never send it
        ignore('input ended without a line break');
      }
      finish();
    });
    input.on('error', err => {
      logger.error(`Outbound frame input (stdin) failed: ${err instanceof Error ? err.message : String(err)}`, namespace);
      finish();
    });
    input.on('close', finish);
  });
}
