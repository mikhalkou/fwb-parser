# fwb-parser

Reads an IATA Cargo-IMP **FWB** message (air waybill data, versions 17 and 16) into a typed object, and says
exactly where every value came from and what is wrong with the message.

It is a parser only. It knows the syntax of the message as the Cargo-IMP manual defines it. It knows
nothing about senders' rights, cut-off times, shipment status or which fields may be updated: those
are business rules and belong to the caller.

No runtime dependencies, no Node APIs: it runs in Node 20+ and in a browser.

## Use

```ts
import { parseFwb } from 'fwb-parser';

const result = parseFwb(text);

result.ok;        // false when any issue has severity "error"
result.message;   // the parsed message; never apply it without checking `ok`
result.fields;    // one entry per value: ref, path, value, line, column, length
result.issues;    // what is wrong: severity, code, message, ref, path, line, column
result.segments;  // which segment sits on which lines
result.envelope;  // header found before "FWB/17", if any: origin, message id, time received
result.raw;       // the text exactly as given
```

```ts
result.message.awb;               // { prefix: '080', serial: '12345675', number: '080-12345675' }
result.message.quantity?.weight;  // '150.0'
result.fields.find((f) => f.path === 'quantity.weight');
// { ref: '2.3.5', path: 'quantity.weight', value: '150.0', line: 2, column: 23, length: 5 }
```

## Test it with your own messages

You need Node 20 or later.

```sh
git clone https://github.com/mikhalkou/fwb-parser.git
cd fwb-parser
npm install
npm run build
```

**1. Put your messages in `samples/`**, one message per file, as plain text and exactly as received.
Do not tidy them up: a fault in the message is something the parser should report. The file may
hold only the FWB text, or the text with its header in front. Git ignores this folder, so real
messages, which contain names, addresses and customs numbers, cannot be committed by accident.

```sh
mkdir -p samples
```

**2. Run the parser.**

```sh
node cli.mjs samples/one.fwb            # one message
node cli.mjs samples/*                  # all of them
node cli.mjs samples/* --save           # also write the result next to each: one.fwb -> one.json
node cli.mjs samples/one.fwb --fields   # every value with its position
node cli.mjs samples/one.fwb --json     # the whole result on the screen
node cli.mjs                            # paste a message, then Ctrl+D
```

The exit code is 1 when any message is not ok.

**3. Read the result.** A message that is fine:

```
samples/one.fwb: OK - 0 error(s), 0 warning(s)
  AWB 080-12345675  BRU-WAW  sender BRUFFNS
  segments: FWB AWB RTG SHP CNE CVD RTD PPD ISU REF
```

A message with a fault shows each issue with its line and the exact place:

```
samples/two.fwb: NOT OK - 1 error(s), 0 warning(s)
  ERROR   INVALID_FORMAT  expected an 8-digit AWB serial number at column 5, found "7654321XBRUW"  [line 2, col 5, ref 2.1.3]
          080-7654321XBRUWAW/T1K12.5
              ^
```

`ref` is the element number in the FWB specification. The codes are listed under [Issues](#issues).

**4. Check what was read.** `OK` means the message follows the format, not that every value landed
under the right name. Open the `.json` written by `--save` and compare `message` with the text:

- parties: name, address, place, state, country, post code, contacts;
- the rate lines: pieces, weights, rate class, charge, goods description, dimensions, volume;
- other charges and the prepaid or collect totals;
- the sender in `message.sender`, and for a message with a header, `envelope`.

**5. When the parser and you disagree**, it is one of three things:

| What you see | What it means | What to do |
| --- | --- | --- |
| An issue, and the message really breaks the format | The parser is right | Nothing; decide in your own code how strict to be (see [Issues](#issues)) |
| An issue, but the message is valid | The parser is too strict or wrong | Open an issue |
| No issue, but a value is missing, cut or under the wrong name | The parser read it wrongly | Open an issue |

For an issue report, give the line of the message that is read wrongly and what you expected.
Replace names, addresses, phone numbers and reference numbers with made-up ones of the same shape
first: the repository is public.

The parser's own tests run with `npm test`.

## What it guarantees

- **Values are the message's own text.** Nothing is trimmed, rounded, re-cased or converted to a
  number; `'150.0'` stays `'150.0'`. Comparison rules belong to the caller.
- **Every value has evidence.** `raw.split('\n')[line - 1].slice(column - 1, column - 1 + length)`
  is the value. `ref` is the element number in the FWB specification (`2.3.5`), `path` is the place
  in `message` (`quantity.weight`).
- **Nothing is guessed.** A line that cannot be placed, data after the last element, a segment given
  twice or out of order, a value in the wrong format: each is an issue, and `ok` is false.
- **It does not throw** on any input; the tests cut and corrupt messages at every position.
- **Line ends** may be CRLF or LF. SOH, STX and ETX around the message are ignored.

## Issues

| Code | Severity | Meaning |
| --- | --- | --- |
| `NOT_FWB` | error | No line starts with `FWB/`, or the text is an FMA or FNA reply that quotes an FWB |
| `UNSUPPORTED_VERSION` | error | The version is not 16 or 17 |
| `MISSING_SEGMENT` | error | A mandatory segment is absent |
| `MISSING_FIELD` | error | A mandatory element is absent |
| `INVALID_FORMAT` | error | A value does not match its character format or code list |
| `CONDITION_NOT_MET` | error | A conditional rule of the specification is broken |
| `UNEXPECTED_DATA` | error | Data after the last element of a line |
| `UNEXPECTED_LINE` | error | A line a segment does not allow |
| `UNRECOGNISED_LINE` | error | A line that belongs to no segment |
| `UNKNOWN_SEGMENT` | error | A three-letter identifier FWB does not have |
| `DUPLICATE_SEGMENT` | error | A segment given twice; only the first is read |
| `DUPLICATE_ELEMENT` | error | An element given twice in one segment |
| `DUPLICATE_OTHER_CHARGE` | error | The same other-charge code and entitlement twice |
| `SEGMENT_ORDER` | error | Segments not in the order of the specification |
| `LENGTH_EXCEEDED` | error or warning | A combined length limit is exceeded |
| `AWB_CHECK_DIGIT` | warning | The AWB serial number fails the modulo-7 check |
| `TEXT_CHARSET` | warning | Free text with characters outside A-Z, 0-9, space, full stop, hyphen |
| `RATE_LINE_NUMBER` | warning | Rate line numbers do not increase |
| `BLANK_LINE` | warning | A blank line inside the message |

The caller can change the severity of any code, or switch it off:

```ts
parseFwb(text, { severities: { AWB_CHECK_DIGIT: 'error', TEXT_CHARSET: 'off' } });
```

A key may name the place as well, and then applies there only. The place is the issue's `path`, or
its `ref` when it has no path, with list positions written as `[]`. A key with a place wins over
the bare code:

```ts
parseFwb(text, { severities: { 'MISSING_FIELD:shipper.address': 'warning', 'MISSING_FIELD:shipper.contacts[].id': 'off' } });
```

### Messages as senders really write them

Senders break the format in a few recurring ways: no street address, no place, the same other
charge twice, a contact number without its identifier. `TOLERANT_SEVERITIES` turns exactly those
into warnings. Each is a fault after which every value that was read is still certain and nothing
in the message was left unread; a fault that leaves data unread (a line that belongs nowhere, data
after the last element) stays an error. It is a starting point: which faults a message may have is
a business decision.

```ts
import { parseFwb, TOLERANT_SEVERITIES } from 'fwb-parser';
parseFwb(text, { severities: { ...TOLERANT_SEVERITIES, AWB_CHECK_DIGIT: 'error' } });
```

## Scope and limits

- All 29 segments of FWB/17 are read.
- FWB/16 is read with one known difference: the name, address and place lines of the shipper,
  consignee and also-notify party carry no `NAM`, `ADR`, `LOC` label and are told apart by position,
  one line each, and the name of the also-notify party stands on the `NFY` line. When one of those
  lines is missing, the coded location line is still found (it is the last line and starts with a
  country code), and a line with a state is taken as the place line; a single line of text between
  the name and the country is read as the address, as its position says. This was built from real
  version 16 messages, not from the version 16 specification; any other difference between the
  versions is not handled. Element references
  (`ref`) are those of version 17 in both cases.
- Lines before `FWB/17` are read on a best-effort basis as a header, in one of two layouts: a Type B
  header (priority, recipients, originator, date-time group), or `=NAME` sections as a message
  gateway writes them (`=HEADER` with `RCV,<time>`, `=PRIORITY`, `=DESTINATION ..`, `=ORIGIN`,
  `=MSGID`, `=SMI`, `=TEXT`). Neither is part of the FWB specification; the second was built from a
  single sample. Header values are not validated and never make a message not ok.
- For any other version the only issue is `UNSUPPORTED_VERSION` and nothing else is read.
- Code lists are checked only where the specification fixes them in the FWB chapter (weight, volume
  and dimension units, prepaid/collect, months). Airports, carriers, currencies, countries, special
  handling codes and charge codes are checked for format, not against a list.
- The composition table for `OCI` lines is not enforced beyond "at least one identifier, and the
  supplementary information is mandatory".
- The 216-character limit over `SSR`, `NFY`, `OSI` and `COR` counts every character of those lines;
  the specification does not say whether identifiers and separators count, hence a warning.
- Totals are not recomputed: pieces, weights and charges are not cross-added.
- A line longer than 69 characters and a message longer than 3500 characters are warnings; the
  split procedure for long messages is not implemented.

## Develop

```sh
npm install
npm test          # vitest
npm run typecheck
npm run build     # dist/
```

Test messages in `test/fixtures/` are invented for this package.
