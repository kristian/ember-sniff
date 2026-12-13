# Ember Sniff

A packet sniffer for capturing ZigBee traffic from EmberZNet-based adapters. Ember Sniff interfaces EmberZNet-based adapters (over serial or TCP) for capturing IEEE 802.15.4 ZigBee traffic at 2.4 GHz.

The utility reads packets from the EmberZNet adapter, converts them to (P)CAP format and writes to standard output or a file.

## Installation

```bash
npm install -g ember-sniff
```

## Usage

```bash
ember-sniff -p <path> -c <channel> [options]
```

### Options

- `-p, --path <path>` - Serial port path or TCP address (required)
- `-c, --channel <number>` - ZigBee channel to sniff, 11-26 (required)
- `-b, --baud-rate <rate>` - Serial port baud rate
- `-r, --rtscts` - Enable RTS/CTS flow control
- `-P, --radio-power <dBm>` - Radio transmit power, also for frames sent with `--send`, default: 5
- `-o, --out <file>` - Output file (default: stdout)
- `-s, --send` - Transmit frames read from standard input, see [Sending frames](#sending-frames)
- `-g, --graceful` - Graceful restarts on adapter failure: `-g` (single attempt), `-gg` (continuously)
- `-v, --verbose` - Logging: `-v` (basic), `-vv` (more), `-vvv` (debug)
- `--version` - Print the installed version and exit

### Examples

```bash
# Sniff channel 15 and pipe to Wireshark
ember-sniff -p tcp://192.168.1.42:6638 -c 15 | wireshark -k -i -

# Sniff channel 20 from serial port and save to file
ember-sniff -p /dev/ttyUSB0 -c 20 -o capture.pcap
```

## Sending frames

With `-s, --send`, Ember Sniff also transmits while it sniffs. It reads frames from standard input, one complete IEEE 802.15.4 frame per line as hex, each line ending in a line break. It sends each frame with `mfglibInternalSendPacket` on the same manufacturing-library session, so a single adapter can capture and send at once without switching modes. Frames are sent one at a time, in input order. While 16 frames wait for the adapter, Ember Sniff stops reading, so the pipe holds back a faster producer. Standard output stays a pure PCAP stream; send results are logged to stderr. Without `--send`, standard input is never read and nothing is transmitted.

The radio overwrites the last two bytes of each frame with the CRC, so every frame must include a 2-byte FCS placeholder and be longer than 3 and shorter than 123 bytes. Ember Sniff is a dumb transport: the producer (for example ViLocal's active-sniffing mode) is responsible for building, addressing and securing the frame.

With `-vv`, every frame is logged to stderr as it passes each stage, numbered in input order:

```
[2026-12-01T12:00:00.000Z] ember-sniff: Reading outbound frames from stdin
[2026-12-01T12:00:05.000Z] ember-sniff: TX #1: read 53-byte frame from stdin
[2026-12-01T12:00:05.000Z] ember-sniff: TX #1: submitting 53 bytes to mfglibInternalSendPacket
[2026-12-01T12:00:05.000Z] ember-sniff: TX #1: mfglibInternalSendPacket returned status=OK (0x0000)
```

A non-OK status and a failed submission (for example while the adapter re-initializes) are logged as errors, even without `-v`. `OK` only means the adapter accepted the frame for transmission, not that any device received it. An invalid line, a line longer than 512 characters and a last line without a line break are logged as errors and not sent. When the producer closes standard input, or reading it fails (logged as an error), Ember Sniff keeps sniffing. Once every frame it read has been submitted, it logs (with `-vv`) that no further frames will be sent.

```bash
# Sniff channel 15 and send one prebuilt frame
printf '%s\n' "$FRAME_HEX" | ember-sniff -p /dev/ttyUSB0 -c 15 -o capture.pcap --send
```

## Author

Ember Sniff for Node.js by [Kristian Kraljić](https://kra.lc/).

## Bugs

Please file any questions / issues [on Github](https://github.com/kristian/ember-sniff/issues).

## License

This library is licensed under the [Apache 2.0](LICENSE) license.
