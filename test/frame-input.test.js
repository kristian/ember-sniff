import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { parseOutboundFrame } from '../frame-input.js';

test('parses a valid even-length hex frame within mfglib bounds', () => {
  const frame = parseOutboundFrame('618855de8c4749'); // 7 bytes
  assert.ok(Buffer.isBuffer(frame));
  assert.equal(frame.toString('hex'), '618855de8c4749');
});

test('tolerates surrounding whitespace and newline', () => {
  assert.equal(parseOutboundFrame('  618855de8c4749\n').length, 7);
});

test('rejects odd-length hex', () => {
  assert.throws(() => parseOutboundFrame('618'), /even-length/);
});

test('rejects non-hex input', () => {
  assert.throws(() => parseOutboundFrame('zzzz1234'), /even-length/);
});

test('rejects frames at or below the mfglib lower bound (3 bytes)', () => {
  assert.throws(() => parseOutboundFrame('112233'), /mfglib bounds/);
});

test('rejects frames at or above the mfglib upper bound (123 bytes)', () => {
  assert.throws(() => parseOutboundFrame('ab'.repeat(123)), /mfglib bounds/);
  assert.equal(parseOutboundFrame('ab'.repeat(122)).length, 122);
});

// --- readOutboundFrames: stdin framing -> submit, with a stderr-style log per stage ---
import { PassThrough } from 'node:stream';
import { readOutboundFrames, MAX_LINE_LENGTH } from '../frame-input.js';

const OK = 0x0000, FAIL = 0x0001;
const statusName = status => ({ [OK]: 'OK', [FAIL]: 'FAIL' })[status];

function capture() {
  const lines = [];
  const log = level => message => lines.push(`${level}: ${message}`);
  return { lines, logger: { debug: log('debug'), info: log('info'), warning: log('warning'), error: log('error') } };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

async function run(chunks, submit) {
  const input = new PassThrough();
  const { lines, logger } = capture();
  const done = readOutboundFrames(input, { submit, logger, okStatus: OK, statusName });
  for (const chunk of chunks) {
    input.write(chunk);
  }
  input.end();
  await done; // resolves once input ended and every queued frame was submitted
  return lines;
}

test('submits each newline-delimited frame in order and logs read, submit and status', async () => {
  const sent = [];
  const lines = await run(['618855de8c4749\n61885', '6de8c474a\n'], async frame => {
    sent.push(frame.toString('hex'));
    return OK;
  });
  assert.deepEqual(sent, ['618855de8c4749', '618856de8c474a']); // a frame split across chunks is reassembled
  for (const id of [1, 2]) { // each frame's stages are logged in order
    const stages = [
      `info: TX #${id}: read 7-byte frame from stdin`,
      `info: TX #${id}: submitting 7 bytes to mfglibInternalSendPacket`,
      `info: TX #${id}: mfglibInternalSendPacket returned status=OK (0x0000)`
    ].map(line => lines.indexOf(line));
    assert.ok(stages.every((index, i) => index >= 0 && (i === 0 || index > stages[i - 1])), `stages of TX #${id} missing or out of order: ${lines.join(' | ')}`);
  }
  assert.ok(lines.includes('info: Outbound frame input (stdin) ended after 2 frame(s); no further frames will be sent'));
  assert.equal(lines.length, 7);
});

test('sends frames one at a time', async () => {
  let inFlight = 0, maxInFlight = 0;
  await run(['618855de8c4749\n618856de8c4749\n618857de8c4749\n'], async () => {
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight--;
    return OK;
  });
  assert.equal(maxInFlight, 1);
});

test('reports a non-OK status as a warning with its name and value', async () => {
  const lines = await run(['618855de8c4749\n'], async () => FAIL);
  assert.ok(lines.includes('warning: TX #1: mfglibInternalSendPacket returned status=FAIL (0x0001)'));
});

test('reports a status without a known name', async () => {
  const lines = await run(['618855de8c4749\n'], async () => 0x0c);
  assert.ok(lines.includes('warning: TX #1: mfglibInternalSendPacket returned status=UNKNOWN (0x000c)'));
});

test('reports a submit failure (e.g. adapter not ready or EZSP error) as an error', async () => {
  const lines = await run(['618855de8c4749\n'], () => {
    throw new Error('adapter is not ready');
  });
  assert.ok(lines.includes('error: TX #1: failed to send frame: adapter is not ready'));
});

test('skips blank lines and logs invalid frames without submitting them', async () => {
  const sent = [];
  const lines = await run(['\n  \nzz\n618855de8c4749\r\n'], async frame => {
    sent.push(frame.length);
    return OK;
  });
  assert.deepEqual(sent, [7]);
  assert.ok(lines.includes('error: TX #1: ignoring outbound frame: expected an even-length hex frame'));
  assert.ok(lines.includes('info: TX #2: read 7-byte frame from stdin'));
  assert.equal(lines.at(-1), 'info: Outbound frame input (stdin) ended after 1 frame(s) and 1 ignored line(s); no further frames will be sent');
});

test('logs when stdin ends without any frame', async () => {
  const lines = await run([], async () => OK);
  assert.deepEqual(lines, ['info: Outbound frame input (stdin) ended after 0 frame(s); no further frames will be sent']);
});

test('logs the end of input only after every queued frame was submitted', async () => {
  const lines = await run(['618855de8c4749\n'], async () => {
    await new Promise(resolve => setTimeout(resolve, 10)); // input ends while the frame is still in flight
    return OK;
  });
  assert.deepEqual(lines.slice(-2), [
    'info: TX #1: mfglibInternalSendPacket returned status=OK (0x0000)',
    'info: Outbound frame input (stdin) ended after 1 frame(s); no further frames will be sent'
  ]);
});

test('never sends a last line without a line break, as it may be truncated', async () => {
  const sent = [];
  const lines = await run(['618855de8c4749\n618856de8c474a'], async frame => {
    sent.push(frame.toString('hex'));
    return OK;
  });
  assert.deepEqual(sent, ['618855de8c4749']);
  assert.ok(lines.includes('error: TX #2: ignoring outbound frame: input ended without a line break'));
});

test('reports an input error without throwing, keeps frames already read and stops reading', async () => {
  const input = new PassThrough();
  const { lines, logger } = capture();
  const sent = [];
  const done = readOutboundFrames(input, { submit: async frame => sent.push(frame.toString('hex')) && OK, logger, okStatus: OK, statusName });
  input.write('618855de8c4749\n');
  await tick();
  input.destroy(new Error('read ECONNRESET')); // would be an unhandled 'error' event without a listener
  await done;
  assert.deepEqual(sent, ['618855de8c4749']);
  assert.ok(lines.includes('error: Outbound frame input (stdin) failed: read ECONNRESET'));
  assert.equal(lines.at(-1), 'info: Outbound frame input (stdin) ended after 1 frame(s); no further frames will be sent');
});

test('discards an overlong line as soon as it exceeds the limit and continues with the next line', async () => {
  const input = new PassThrough();
  const { lines, logger } = capture();
  const sent = [];
  const done = readOutboundFrames(input, { submit: async frame => sent.push(frame.toString('hex')) && OK, logger, okStatus: OK, statusName });
  input.write('ab'.repeat(MAX_LINE_LENGTH)); // no line break: must not be buffered until one arrives
  await tick();
  assert.deepEqual(lines, [`error: TX #1: ignoring outbound frame: line exceeds ${MAX_LINE_LENGTH} characters`]);
  input.write('ab'.repeat(MAX_LINE_LENGTH)); // still the same line: reported once
  input.write('ab\n618855de8c4749\n');
  input.write(`${'ab'.repeat(MAX_LINE_LENGTH)}\n`); // an overlong line within one chunk
  input.end();
  await done;
  assert.deepEqual(sent, ['618855de8c4749']);
  assert.deepEqual(lines.filter(line => line.startsWith('error:')), [
    `error: TX #1: ignoring outbound frame: line exceeds ${MAX_LINE_LENGTH} characters`,
    `error: TX #3: ignoring outbound frame: line exceeds ${MAX_LINE_LENGTH} characters`
  ]);
});

test('pauses reading while frames wait for the adapter and resumes as they are submitted', async () => {
  const input = new PassThrough();
  const { lines, logger } = capture();
  const sent = [];
  let hold = true;
  const held = [];
  const submit = async frame => {
    sent.push(frame.toString('hex'));
    if (hold) {
      await new Promise(resolve => held.push(resolve));
    }
    return OK;
  };
  const done = readOutboundFrames(input, { submit, logger, okStatus: OK, statusName, maxPending: 2 });
  input.write('618851de8c4749\n618852de8c4749\n618853de8c4749\n');
  await tick();
  input.write('618854de8c4749\n'); // arrives while two or more frames are pending
  await tick();
  assert.ok(input.isPaused());
  assert.ok(!lines.includes('info: TX #4: read 7-byte frame from stdin'));
  hold = false;
  held.splice(0).forEach(resolve => resolve());
  input.end();
  await done;
  assert.deepEqual(sent, ['618851de8c4749', '618852de8c4749', '618853de8c4749', '618854de8c4749']);
});
