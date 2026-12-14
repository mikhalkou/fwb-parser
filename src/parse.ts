import type {
  ChargeSummary,
  Dimension,
  Envelope,
  FieldEvidence,
  FwbMessage,
  Issue,
  ParseOptions,
  ParseResult,
  Participant,
  Party,
  RateLine,
  SegmentEvidence,
  Severity,
} from './types.js';

// ---------------------------------------------------------------------------------------------
// Small pieces: lines, tokens, formats
// ---------------------------------------------------------------------------------------------

interface Line {
  /** Text without line end, surrounding control characters and trailing spaces. */
  text: string;
  /** 1-based line number in the raw text. */
  no: number;
  /** Characters removed in front of `text`, so that columns still point into the raw line. */
  off: number;
}

interface Tok {
  text: string;
  /** 1-based column in the raw line. */
  col: number;
}

/** Splits a line at every slant. A line that starts with a slant gives an empty first token. */
function toks(line: Line): Tok[] {
  const out: Tok[] = [];
  let start = 0;
  for (let i = 0; i <= line.text.length; i++) {
    if (i === line.text.length || line.text[i] === '/') {
      out.push({ text: line.text.slice(start, i), col: line.off + start + 1 });
      start = i + 1;
    }
  }
  return out;
}

function sub(tok: Tok, start: number, end?: number): Tok {
  return { text: tok.text.slice(start, end), col: tok.col + start };
}

interface Fmt {
  desc: string;
  test(value: string): boolean;
  /** Free text: characters outside the Cargo-IMP set are reported as a warning, not an error. */
  text?: boolean;
}

const re = (pattern: RegExp, desc: string): Fmt => ({ desc, test: (v) => pattern.test(v) });
const letters = (n: number) => re(new RegExp(`^[A-Z]{${n}}$`), `${n} letter${n > 1 ? 's' : ''}`);
const digits = (min: number, max = min) =>
  re(new RegExp(`^[0-9]{${min},${max}}$`), min === max ? `${min} digits` : `${min} to ${max} digits`);
const mixed = (min: number, max = min) =>
  re(new RegExp(`^[A-Z0-9]{${min},${max}}$`), `${min === max ? min : `${min} to ${max}`} letters or digits`);
/** Numeric with an optional decimal point, at most `max` characters in all. */
const decimal = (max: number): Fmt => ({
  desc: `a number of at most ${max} characters`,
  test: (v) => v.length <= max && /^[0-9]*\.?[0-9]*$/.test(v) && /[0-9]/.test(v),
});
const text = (max: number): Fmt => ({
  desc: `text of at most ${max} characters`,
  test: (v) => v.length <= max,
  text: true,
});
const oneOf = (...values: string[]): Fmt => ({ desc: `one of ${values.join(', ')}`, test: (v) => values.includes(v) });
const either = (a: Fmt, b: Fmt): Fmt => ({ desc: `${a.desc} or ${b.desc}`, test: (v) => a.test(v) || b.test(v) });

const TEXT_CHARSET = /^[A-Z0-9 .-]*$/;
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const AIRPORT = letters(3);
/** Two letters, or a letter and a digit in either order (general note GEN4). */
const CARRIER = re(/^([A-Z]{2}|[A-Z][0-9]|[0-9][A-Z])$/, 'a 2-character carrier code');
const COUNTRY = letters(2);
const AMOUNT = decimal(12);
const OFFICE_ADDRESS = re(/^[A-Z]{3}[A-Z0-9]{4}$/, 'an office address of 7 characters (airport, function, company)');

// ---------------------------------------------------------------------------------------------
// Context: collects evidence and issues
// ---------------------------------------------------------------------------------------------

class Ctx {
  /** Version 16: the name, address and place lines of a party start with a slant, without NAM, ADR, LOC. */
  unlabelledParties = false;
  fields: FieldEvidence[] = [];
  issues: Issue[] = [];
  constructor(private readonly severities: Record<string, Severity | 'off'>) {}

  issue(severity: Severity, code: string, message: string, line: number, column: number, ref?: string, path?: string) {
    // The most specific setting wins: the code at a place (`MISSING_FIELD:shipper.address`), then the code.
    const where = (path ?? ref)?.replace(/\[[0-9]+\]/g, '[]');
    const chosen = (where === undefined ? undefined : this.severities[`${code}:${where}`]) ?? this.severities[code] ?? severity;
    if (chosen === 'off') return;
    const issue: Issue = { severity: chosen, code, message, line, column };
    if (ref) issue.ref = ref;
    if (path) issue.path = path;
    this.issues.push(issue);
  }

  error(code: string, message: string, line: Line, column: number, ref?: string, path?: string) {
    this.issue('error', code, message, line.no, column, ref, path);
  }

  /** Records a value with its position and checks its format. Returns undefined when it is absent. */
  take(tok: Tok | undefined, line: Line, ref: string, path: string, fmt: Fmt, required = false): string | undefined {
    if (!tok || tok.text === '') {
      if (required) {
        const col = tok?.col ?? line.off + line.text.length + 1;
        this.error('MISSING_FIELD', `${path} is mandatory and is missing`, line, col, ref, path);
      }
      return undefined;
    }
    this.fields.push({ ref, path, value: tok.text, line: line.no, column: tok.col, length: tok.text.length });
    if (!fmt.test(tok.text)) {
      this.error('INVALID_FORMAT', `${path} "${tok.text}" must be ${fmt.desc}`, line, tok.col, ref, path);
    } else if (fmt.text && !TEXT_CHARSET.test(tok.text)) {
      this.issue(
        'warning',
        'TEXT_CHARSET',
        `${path} contains characters outside A-Z, 0-9, space, full stop and hyphen`,
        line.no,
        tok.col,
        ref,
        path,
      );
    }
    return tok.text;
  }

  /** Reports tokens beyond what the element allows. */
  extra(tokens: Tok[], allowed: number, line: Line, ref: string) {
    const first = tokens[allowed];
    if (first) {
      this.error('UNEXPECTED_DATA', `unexpected data "${line.text.slice(first.col - line.off - 2)}"`, line, first.col - 1, ref);
    }
  }

  /** Reports lines a segment did not expect. */
  leftover(lines: Line[], from: number, ref: string, name: string) {
    for (const line of lines.slice(from)) {
      this.error('UNEXPECTED_LINE', `line "${line.text}" does not belong to ${name}`, line, line.off + 1, ref);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Segment table
// ---------------------------------------------------------------------------------------------

type SegmentParser = (ctx: Ctx, msg: FwbMessage, lines: Line[]) => void;

interface SegmentDef {
  ref: string;
  name: string;
  mandatory?: boolean;
  repeatable?: boolean;
  parse: SegmentParser;
}

/** In the order the specification requires. */
const SEGMENTS: Record<string, SegmentDef> = {
  FLT: { ref: '3', name: 'Flight Bookings', parse: flightBookings },
  RTG: { ref: '4', name: 'Routing', mandatory: true, parse: routing },
  SHP: { ref: '5', name: 'Shipper', mandatory: true, parse: (c, m, l) => void (m.shipper = party(c, l, '5', 'shipper')) },
  CNE: { ref: '6', name: 'Consignee', mandatory: true, parse: (c, m, l) => void (m.consignee = party(c, l, '6', 'consignee')) },
  AGT: { ref: '7', name: 'Agent', parse: agent },
  SSR: { ref: '8', name: 'Special Service Request', parse: (c, m, l) => void (m.specialServiceRequest = freeText(c, l, '8.3', 'specialServiceRequest', 'Special Service Request')) },
  NFY: { ref: '9', name: 'Also Notify', parse: (c, m, l) => void (m.alsoNotify = party(c, l, '9', 'alsoNotify')) },
  ACC: { ref: '10', name: 'Accounting Information', parse: accounting },
  CVD: { ref: '11', name: 'Charge Declarations', mandatory: true, parse: chargeDeclarations },
  RTD: { ref: '12', name: 'Rate Description', mandatory: true, parse: rateDescription },
  OTH: { ref: '13', name: 'Other Charges', parse: otherCharges },
  PPD: { ref: '14', name: 'Prepaid Charge Summary', parse: (c, m, l) => void (m.prepaid = chargeSummary(c, l, '14', 'prepaid', 'Prepaid Charge Summary')) },
  COL: { ref: '15', name: 'Collect Charge Summary', parse: (c, m, l) => void (m.collect = chargeSummary(c, l, '15', 'collect', 'Collect Charge Summary')) },
  CER: { ref: '16', name: "Shipper's Certification", parse: shipperCertification },
  ISU: { ref: '17', name: "Carrier's Execution", mandatory: true, parse: carrierExecution },
  OSI: { ref: '18', name: 'Other Service Information', parse: (c, m, l) => void (m.otherServiceInformation = freeText(c, l, '18.3', 'otherServiceInformation', 'Other Service Information')) },
  CDC: { ref: '19', name: 'CC Charges in Destination Currency', parse: destinationCurrency },
  REF: { ref: '20', name: 'Sender Reference', mandatory: true, parse: senderReference },
  COR: { ref: '21', name: 'Customs Origin', parse: customsOrigin },
  COI: { ref: '22', name: 'Commission Information', parse: commission },
  SII: { ref: '23', name: 'Sales Incentive Information', parse: salesIncentive },
  ARD: { ref: '24', name: 'Agent Reference Data', parse: agentReference },
  SPH: { ref: '25', name: 'Special Handling Details', parse: specialHandling },
  NOM: { ref: '26', name: 'Nominated Handling Party', parse: nominatedHandlingParty },
  SRI: { ref: '27', name: 'Shipment Reference Information', parse: shipmentReference },
  OPI: { ref: '28', name: 'Other Participant Information', repeatable: true, parse: otherParticipant },
  OCI: { ref: '29', name: 'Other Customs, Security and Regulatory Control Information', parse: otherCustoms },
};
const SEGMENT_ORDER = Object.keys(SEGMENTS);
/** Identifiers that open a line inside the shipper, consignee and also-notify segments. */
const INNER_IDS = new Set(['NAM', 'ADR', 'LOC']);

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

/**
 * Severity settings for a caller that wants to go on with messages as senders really write them.
 * Each entry is a fault after which every value that was read is still certain and no data of the
 * message was left unread; the fault is still reported, as a warning. It is a starting point: which
 * faults a message may have is a business decision.
 */
export const TOLERANT_SEVERITIES: Readonly<Record<string, Severity>> = Object.freeze({
  DUPLICATE_OTHER_CHARGE: 'warning',
  'MISSING_FIELD:shipper.address': 'warning',
  'MISSING_FIELD:shipper.place': 'warning',
  'MISSING_FIELD:consignee.address': 'warning',
  'MISSING_FIELD:consignee.place': 'warning',
  'MISSING_FIELD:alsoNotify.address': 'warning',
  'MISSING_FIELD:alsoNotify.place': 'warning',
  'MISSING_FIELD:agent.place': 'warning',
  'MISSING_FIELD:sender.airport': 'warning',
  'MISSING_FIELD:shipper.contacts[].id': 'warning',
  'MISSING_FIELD:consignee.contacts[].id': 'warning',
  'MISSING_FIELD:alsoNotify.contacts[].id': 'warning',
});

export function parseFwb(raw: string, options: ParseOptions = {}): ParseResult {
  const severities: Record<string, Severity | 'off'> = { ...(options.severities ?? {}) };
  if (options.awbCheckDigit && !severities.AWB_CHECK_DIGIT) severities.AWB_CHECK_DIGIT = options.awbCheckDigit;
  const ctx = new Ctx(severities);
  const msg: FwbMessage = {
    flights: [],
    routing: [],
    specialServiceRequest: [],
    accounting: [],
    rateLines: [],
    otherCharges: [],
    otherServiceInformation: [],
    specialHandlingCodes: [],
    otherParticipants: [],
    otherCustomsInformation: [],
  };
  const segments: SegmentEvidence[] = [];
  const result: ParseResult = { ok: false, raw, message: msg, fields: ctx.fields, segments, issues: ctx.issues };

  const lines = readLines(raw);
  // The identification line is "FWB/<version>". A gateway header may hold a bare "FWB" (message
  // type) or another "FWB/.." tag before it, so a line with a numeric version wins.
  let start = lines.findIndex((l) => /^FWB\/[0-9]{1,3}$/.test(l.text));
  if (start < 0) start = lines.findIndex((l) => /^FWB(\/|$)/.test(l.text));
  if (start < 0) {
    ctx.issue('error', 'NOT_FWB', 'no line starting with "FWB/" was found', lines[0]?.no ?? 0, 1, '1.1');
    return result;
  }
  // A reply (FMA, FNA) quotes the first lines of the FWB it answers: that is not an FWB to read.
  const reply = lines.slice(0, Math.max(start, 0)).find((l) => /^(FMA|FNA)(\/|$)/.test(l.text));
  if (reply) {
    ctx.issue('error', 'NOT_FWB', `this is an ${reply.text.slice(0, 3)} reply that quotes an FWB, not an FWB`, reply.no, reply.off + 1, '1.1');
    return result;
  }
  if (start > 0) result.envelope = readEnvelope(lines.slice(0, start));

  // Blank lines carry nothing; one inside the message is reported, trailing ones are not.
  const body: Line[] = [];
  const rest = lines.slice(start);
  const lastWithText = rest.findLastIndex((l) => l.text !== '');
  rest.forEach((line, i) => {
    if (line.text !== '') body.push(line);
    else if (i < lastWithText) ctx.issue('warning', 'BLANK_LINE', 'blank line inside the message', line.no, 1);
  });

  // 1. Standard message identification
  const first = body[0] as Line;
  const ft = toks(first);
  msg.version = ctx.take(ft[1], first, '1.3', 'version', digits(1, 3), true);
  ctx.extra(ft, 2, first, '1');
  segments.push({ id: 'FWB', ref: '1', name: 'Standard Message Identification', firstLine: first.no, lastLine: first.no });
  if (msg.version !== undefined && msg.version !== '17' && msg.version !== '16') {
    // Another version has another layout: reading on would only report its differences as errors.
    ctx.error('UNSUPPORTED_VERSION', `FWB version ${msg.version} is not supported, only 16 and 17`, first, ft[1]?.col ?? 1, '1.3', 'version');
    return result;
  }
  ctx.unlabelledParties = msg.version === '16';

  // 2. AWB consignment details: the only line without an identifier
  let i = 1;
  const second = body[1];
  if (!second || isSegmentHead(second) || second.text.startsWith('/')) {
    ctx.issue('error', 'MISSING_SEGMENT', 'AWB Consignment Details (the line after FWB/17) is missing', 0, 0, '2');
  } else {
    consignment(ctx, msg, second);
    segments.push({ id: 'AWB', ref: '2', name: 'AWB Consignment Details', firstLine: second.no, lastLine: second.no });
    i = 2;
  }

  // Group the remaining lines into segments
  const seen = new Map<string, number>();
  let highest = -1;
  while (i < body.length) {
    const head = body[i] as Line;
    const id = head.text.slice(0, 3);
    if (!isSegmentHead(head)) {
      const looksLikeId = /^[A-Z]{3}(\/|$)/.test(head.text) && !INNER_IDS.has(id);
      ctx.error(
        looksLikeId ? 'UNKNOWN_SEGMENT' : 'UNRECOGNISED_LINE',
        looksLikeId ? `"${id}" is not an FWB line identifier` : `line "${head.text}" cannot be assigned to a segment`,
        head,
        head.off + 1,
      );
      i++;
      // Lines that hang under an unreadable head cannot be trusted either.
      while (i < body.length && !isSegmentHead(body[i] as Line)) {
        const orphan = body[i] as Line;
        ctx.error('UNRECOGNISED_LINE', `line "${orphan.text}" cannot be assigned to a segment`, orphan, orphan.off + 1);
        i++;
      }
      continue;
    }
    let end = i + 1;
    while (end < body.length && isContinuation(body[end] as Line)) end++;
    const group = body.slice(i, end);
    i = end;

    const def = SEGMENTS[id] as SegmentDef;
    const last = group[group.length - 1] as Line;
    segments.push({ id, ref: def.ref, name: def.name, firstLine: head.no, lastLine: last.no });
    const order = SEGMENT_ORDER.indexOf(id);
    if (seen.has(id) && !def.repeatable) {
      ctx.error('DUPLICATE_SEGMENT', `${id} (${def.name}) occurs more than once; first on line ${seen.get(id)}`, head, head.off + 1, def.ref);
      continue; // the first occurrence stands, the second is not read
    }
    if (order < highest) {
      ctx.error('SEGMENT_ORDER', `${id} (${def.name}) is out of the order the specification requires`, head, head.off + 1, def.ref);
    }
    highest = Math.max(highest, order);
    if (!seen.has(id)) seen.set(id, head.no);
    def.parse(ctx, msg, group);
  }

  for (const [id, def] of Object.entries(SEGMENTS)) {
    if (def.mandatory && !seen.has(id)) {
      ctx.issue('error', 'MISSING_SEGMENT', `${id} (${def.name}) is mandatory and is missing`, 0, 0, def.ref);
    }
  }
  crossChecks(ctx, msg, body, segments);

  result.ok = !ctx.issues.some((x) => x.severity === 'error');
  return result;
}

function readLines(raw: string): Line[] {
  return raw.split(/\r\n|\n|\r/).map((full, index) => {
    // SOH, STX and ETX frame a transmitted message; they are not part of it.
    const lead = /^[\x01-\x03]*/.exec(full)?.[0].length ?? 0;
    const text = full.slice(lead).replace(/[\x01-\x03 \t]+$/, '');
    return { text, no: index + 1, off: lead };
  });
}

function isSegmentHead(line: Line): boolean {
  return /^[A-Z]{3}(\/|$)/.test(line.text) && Object.hasOwn(SEGMENTS, line.text.slice(0, 3));
}

function isContinuation(line: Line): boolean {
  return line.text.startsWith('/') || (/^[A-Z]{3}\//.test(line.text) && INNER_IDS.has(line.text.slice(0, 3)));
}

/** Reads the address lines in front of the message, when they look like a Type B header. */
function readEnvelope(lines: Line[]): Envelope {
  const envelope: Envelope = { lines: lines.map((l) => l.text) };
  if (lines.some((l) => l.text.startsWith('='))) return readSections(lines, envelope);
  for (const line of lines) {
    const to = /^(Q[A-Z])((?:\s+[A-Z0-9]{7})+)$/.exec(line.text);
    if (to && !envelope.recipients) {
      envelope.priority = to[1] as string;
      envelope.recipients = (to[2] as string).trim().split(/\s+/);
      continue;
    }
    const from = /^\.([A-Z0-9]{7})(?:\s+([0-9]{6}))?(?:\s|$)/.exec(line.text);
    if (from && !envelope.origin) {
      envelope.origin = from[1] as string;
      if (from[2]) envelope.dateTimeGroup = from[2];
    }
  }
  return envelope;
}

/**
 * Reads a header made of `=NAME` section lines (`=HEADER`, `=PRIORITY`, `=ORIGIN`, `=MSGID`, `=SMI`,
 * `=TEXT`), as a message gateway writes it around the FWB text.
 */
function readSections(lines: Line[], envelope: Envelope): Envelope {
  const sections: Record<string, string[]> = {};
  let current: string[] | undefined;
  for (const line of lines) {
    if (line.text.startsWith('=')) {
      current = sections[line.text.slice(1).trim()] ??= [];
    } else if (current && line.text !== '') {
      current.push(line.text);
    }
  }
  envelope.sections = sections;
  const first = (name: string) => sections[name]?.[0];
  const received = sections.HEADER?.map((l) => /^RCV,(.+)$/.exec(l)?.[1]).find((v) => v !== undefined);
  if (received) envelope.received = received.trim();
  if (first('PRIORITY')) envelope.priority = first('PRIORITY') as string;
  const destinations = Object.entries(sections).filter(([name]) => name.startsWith('DESTINATION')).flatMap(([, v]) => v);
  if (destinations.length) envelope.recipients = destinations.map((l) => l.slice(l.indexOf(',') + 1));
  if (first('ORIGIN')) envelope.origin = first('ORIGIN') as string;
  if (first('MSGID')) envelope.messageId = first('MSGID') as string;
  if (first('SMI')) envelope.messageType = first('SMI') as string;
  return envelope;
}

// ---------------------------------------------------------------------------------------------
// 2. AWB consignment details
// ---------------------------------------------------------------------------------------------

function consignment(ctx: Ctx, msg: FwbMessage, line: Line) {
  let pos = 0;
  const s = line.text;
  /** Reads the next piece with a sticky pattern, or reports what was expected there and gives up. */
  const eat = (pattern: RegExp, what: string, ref: string, optional = false): Tok | undefined => {
    const sticky = new RegExp(pattern.source, 'y');
    sticky.lastIndex = pos;
    const m = sticky.exec(s);
    if (!m) {
      if (!optional) {
        ctx.error('INVALID_FORMAT', `expected ${what} at column ${line.off + pos + 1}, found "${s.slice(pos, pos + 12)}"`, line, line.off + pos + 1, ref);
      }
      return undefined;
    }
    const tok = { text: m[0], col: line.off + pos + 1 };
    pos += m[0].length;
    return tok;
  };
  const any = text(99);

  const prefix = eat(/[0-9]{3}/, 'a 3-digit airline prefix', '2.1.1');
  if (!prefix) return;
  if (!eat(/-/, 'a hyphen after the airline prefix', '2.1.2')) return;
  const serial = eat(/[0-9]{8}/, 'an 8-digit AWB serial number', '2.1.3');
  if (!serial) return;
  ctx.take(prefix, line, '2.1.1', 'awb.prefix', any);
  ctx.take(serial, line, '2.1.3', 'awb.serial', any);
  msg.awb = { prefix: prefix.text, serial: serial.text, number: `${prefix.text}-${serial.text}` };
  if (Number(serial.text.slice(0, 7)) % 7 !== Number(serial.text[7])) {
    ctx.issue('warning', 'AWB_CHECK_DIGIT', `AWB serial number ${serial.text} fails the modulo-7 check digit`, line.no, serial.col, '2.1.3', 'awb.serial');
  }

  const origin = eat(/[A-Z]{3}/, 'a 3-letter airport of origin', '2.2.1');
  if (!origin) return;
  msg.origin = ctx.take(origin, line, '2.2.1', 'origin', AIRPORT);
  const destination = eat(/[A-Z]{3}/, 'a 3-letter airport of destination', '2.2.2');
  if (!destination) return;
  msg.destination = ctx.take(destination, line, '2.2.2', 'destination', AIRPORT);

  if (!eat(/\//, 'a slant before the quantity', '2.3.1')) return;
  const code = eat(/[A-Z]/, 'the shipment description code', '2.3.2');
  if (!code) return;
  const pieces = eat(/[0-9]+/, 'the number of pieces', '2.3.3');
  if (!pieces) return;
  const weightCode = eat(/[A-Z]/, 'the weight code', '2.3.4');
  if (!weightCode) return;
  const weight = eat(/[0-9.]+/, 'the weight', '2.3.5');
  if (!weight) return;
  ctx.take(code, line, '2.3.2', 'quantity.shipmentDescriptionCode', oneOf('T'));
  ctx.take(pieces, line, '2.3.3', 'quantity.pieces', digits(1, 4));
  ctx.take(weightCode, line, '2.3.4', 'quantity.weightCode', oneOf('K', 'L'));
  ctx.take(weight, line, '2.3.5', 'quantity.weight', decimal(7));
  msg.quantity = { shipmentDescriptionCode: code.text, pieces: pieces.text, weightCode: weightCode.text, weight: weight.text };

  if (/^[A-Z]/.test(s.slice(pos)) && !s.startsWith('DG', pos)) {
    const volumeCode = eat(/[A-Z]{2}/, 'a volume code or DG', '2.4.1');
    if (!volumeCode) return;
    const amount = eat(/[0-9.]+/, 'the volume amount', '2.4.2');
    if (!amount) return;
    ctx.take(volumeCode, line, '2.4.1', 'volume.code', oneOf('MC', 'CC', 'CI', 'CF'));
    ctx.take(amount, line, '2.4.2', 'volume.amount', decimal(9));
    msg.volume = { code: volumeCode.text, amount: amount.text };
  }
  if (s.startsWith('DG', pos)) {
    pos += 2;
    const group = eat(/[0-9]+/, 'the density group', '2.5.2');
    if (!group) return;
    msg.densityGroup = ctx.take(group, line, '2.5.2', 'densityGroup', digits(1, 2));
    if (msg.volume) {
      ctx.error('CONDITION_NOT_MET', 'a density group may be given only when there is no volume', line, group.col - 2, '2.5');
    }
  }
  if (pos < s.length) {
    ctx.error('UNEXPECTED_DATA', `unexpected data "${s.slice(pos)}"`, line, line.off + pos + 1, '2');
  }
}

// ---------------------------------------------------------------------------------------------
// 3. to 29.
// ---------------------------------------------------------------------------------------------

function flightBookings(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  if (t.length < 3) ctx.take(undefined, line, '3.2', 'flights[0]', text(1), true);
  for (let k = 0; 1 + k * 2 < t.length && k < 2; k++) {
    const flight = t[1 + k * 2] as Tok;
    const path = `flights[${k}]`;
    const carrier = ctx.take(sub(flight, 0, 2), line, '3.2.2', `${path}.carrier`, CARRIER, true);
    const number = ctx.take(sub(flight, 2), line, '3.2.3', `${path}.flightNumber`, re(/^[0-9]{3,4}[A-Z]?$/, '3 or 4 digits and an optional letter'), true);
    const day = ctx.take(t[2 + k * 2], line, '3.2.5', `${path}.day`, re(/^(0[1-9]|[12][0-9]|3[01])$/, 'a day of the month, 01 to 31'), true);
    msg.flights.push({ carrier: carrier ?? '', flightNumber: number ?? '', day: day ?? '' });
  }
  ctx.extra(t, 5, line, '3');
  ctx.leftover(lines, 1, '3', 'Flight Bookings');
}

function routing(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  if (t.length < 2) ctx.take(undefined, line, '4.2', 'routing[0]', text(1), true);
  t.slice(1, 4).forEach((stop, k) => {
    const refs = k === 0 ? ['4.2.2', '4.2.3'] : ['4.3.2', '4.3.3'];
    const airport = ctx.take(sub(stop, 0, 3), line, refs[0] as string, `routing[${k}].airport`, AIRPORT, true);
    const carrier = ctx.take(sub(stop, 3), line, refs[1] as string, `routing[${k}].carrier`, CARRIER, true);
    msg.routing.push({ airport: airport ?? '', carrier: carrier ?? '' });
  });
  ctx.extra(t, 4, line, '4');
  ctx.leftover(lines, 1, '4', 'Routing');
}

/** Shipper (5), consignee (6) and also-notify (9) share one layout. */
function party(ctx: Ctx, lines: Line[], base: '5' | '6' | '9', path: string): Party {
  const p: Party = { name: [], address: [], contacts: [] };
  const r =
    base === '9'
      ? { name: '9.3.3', address: '9.4.3', place: '9.5.3', state: '9.5.5', country: '9.6.2', post: '9.6.4', contactId: '9.7.2', contactNo: '9.7.4', coded: '9.6' }
      : { name: `${base}.4.3`, address: `${base}.5.3`, place: `${base}.6.3`, state: `${base}.6.5`, country: `${base}.7.2`, post: `${base}.7.4`, contactId: `${base}.8.2`, contactNo: `${base}.8.4`, coded: `${base}.7` };
  const head = lines[0] as Line;
  const ht = toks(head);
  // Version 16 gives the name of the notify party on the NFY line itself.
  const nameOnHead = base === '9' && ctx.unlabelledParties && ht[1] !== undefined && ht[1].text !== '';
  if (nameOnHead) {
    const value = ctx.take(ht[1], head, r.name, `${path}.name[0]`, text(35), true);
    if (value !== undefined) p.name.push(value);
    ctx.extra(ht, 2, head, r.name);
  } else if (base === '9') {
    ctx.extra(ht, 1, head, base);
  } else {
    const account = ctx.take(ht[1], head, `${base}.2.2`, `${path}.accountNumber`, text(14));
    if (account !== undefined) p.accountNumber = account;
    ctx.extra(ht, 2, head, base);
  }

  const missing = (key: 'name' | 'address' | 'place' | 'country', what: string, ref: string) =>
    ctx.issue('error', 'MISSING_FIELD', `${path}.${key} (${what}) is mandatory and is missing`, head.no, head.off + 1, ref, `${path}.${key}`);
  const readPlace = (loc: Line) => {
    const t = toks(loc);
    const place = ctx.take(t[1], loc, r.place, `${path}.place`, text(17), true);
    if (place !== undefined) p.place = place;
    const state = ctx.take(t[2], loc, r.state, `${path}.state`, text(9));
    if (state !== undefined) p.state = state;
    ctx.extra(t, 3, loc, r.place);
  };
  const readCoded = (coded: Line) => {
    const t = toks(coded);
    const country = ctx.take(t[1], coded, r.country, `${path}.country`, COUNTRY, true);
    if (country !== undefined) p.country = country;
    const post = ctx.take(t[2], coded, r.post, `${path}.postCode`, text(9));
    if (post !== undefined) p.postCode = post;
    for (let k = 3; k < t.length; k += 2) {
      const n = p.contacts.length;
      const id = ctx.take(t[k], coded, r.contactId, `${path}.contacts[${n}].id`, mixed(1, 3), true);
      const number = ctx.take(t[k + 1], coded, r.contactNo, `${path}.contacts[${n}].number`, mixed(1, 25), true);
      p.contacts.push({ id: id ?? '', number: number ?? '' });
    }
    if (coded.text.length > 69) {
      ctx.error('LENGTH_EXCEEDED', `coded location and contact details of ${path} exceed 69 characters`, coded, coded.off + 70, r.coded);
    }
  };

  // Version 16 has one unlabelled line each for name, address and place, told apart by position,
  // then the coded location line.
  if (ctx.unlabelledParties) {
    const slots: ('name' | 'address' | 'place')[] = nameOnHead ? ['address', 'place'] : ['name', 'address', 'place'];
    const rest = lines.slice(1);
    let before = rest.slice(0, slots.length);
    let coded = rest[slots.length];
    const last = rest[rest.length - 1];
    // A line is missing. The coded location line is then known by its place (the last line) and its
    // shape (it starts with a two-letter country code), so that it is not read as a place.
    if (rest.length <= slots.length) {
      const lastIsCoded = last !== undefined && /^\/[A-Z]{2}(\/|$)/.test(last.text);
      before = lastIsCoded ? rest.slice(0, -1) : rest;
      coded = lastIsCoded ? last : undefined;
    }
    let slot = 0;
    for (const line of before) {
      if (!line.text.startsWith('/')) {
        // NAM, ADR and LOC labels belong to version 17.
        ctx.error('UNEXPECTED_LINE', `line "${line.text}" has a label that version 16 does not use`, line, line.off + 1, base);
        slot++;
        continue;
      }
      const t = toks(line);
      // Only the place line has a second element (the state), so such a line is the place line and
      // the lines that should stand before it are the missing ones.
      if (before.length < slots.length && t.length >= 3) {
        for (; slots[slot] !== undefined && slots[slot] !== 'place'; slot++) {
          const key = slots[slot] as 'name' | 'address';
          missing(key, `${key} line`, r[key]);
        }
      }
      const key = slots[slot++];
      if (key === 'place') readPlace(line);
      else if (key !== undefined) {
        const value = ctx.take(t[1], line, r[key], `${path}.${key}[0]`, text(35), true);
        if (value !== undefined) p[key].push(value);
        ctx.extra(t, 2, line, r[key]);
      }
    }
    for (; slot < slots.length; slot++) {
      const key = slots[slot] as 'name' | 'address' | 'place';
      missing(key, `${key} line`, r[key]);
    }
    if (coded) readCoded(coded);
    else missing('country', 'coded location line', r.country);
    ctx.leftover(lines, 1 + before.length + (coded ? 1 : 0), base, path);
    return p;
  }

  let i = 1;
  const block = (id: 'NAM' | 'ADR', key: 'name' | 'address', ref: string) => {
    const line = lines[i];
    if (!line?.text.startsWith(`${id}/`)) {
      missing(key, `${id} line`, ref);
      return;
    }
    for (let k = 0; k < 2; k++) {
      const l = lines[i];
      if (!l || (k === 0 ? false : !l.text.startsWith('/'))) break;
      const t = toks(l);
      const value = ctx.take(t[1], l, ref, `${path}.${key}[${k}]`, text(35), true);
      if (value !== undefined) p[key].push(value);
      ctx.extra(t, 2, l, ref);
      i++;
    }
  };
  block('NAM', 'name', r.name);
  block('ADR', 'address', r.address);

  const loc = lines[i];
  if (loc?.text.startsWith('LOC/')) {
    readPlace(loc);
    i++;
  } else {
    missing('place', 'LOC line', r.place);
  }

  const coded = lines[i];
  if (coded?.text.startsWith('/')) {
    readCoded(coded);
    i++;
  } else {
    missing('country', 'coded location line', r.country);
  }
  ctx.leftover(lines, i, base, path);
  return p;
}

function agent(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const a: NonNullable<FwbMessage['agent']> = {};
  const head = lines[0] as Line;
  const t = toks(head);
  const set = <K extends keyof typeof a>(key: K, value: string | undefined) => {
    if (value !== undefined) a[key] = value;
  };
  set('accountNumber', ctx.take(t[1], head, '7.2.2', 'agent.accountNumber', text(14)));
  set('iataCode', ctx.take(t[2], head, '7.2.4', 'agent.iataCode', digits(7), true));
  set('cassAddress', ctx.take(t[3], head, '7.2.6', 'agent.cassAddress', digits(4)));
  set('participantId', ctx.take(t[4], head, '7.2.8', 'agent.participantId', oneOf('CAG')));
  ctx.extra(t, 5, head, '7.2');
  const fields: ['name' | 'place', string, number][] = [
    ['name', '7.4.2', 35],
    ['place', '7.5.2', 17],
  ];
  fields.forEach(([key, ref, max], k) => {
    const line = lines[k + 1];
    if (!line?.text.startsWith('/')) {
      ctx.issue('error', 'MISSING_FIELD', `agent.${key} is mandatory and is missing`, head.no, head.off + 1, ref, `agent.${key}`);
      return;
    }
    const lt = toks(line);
    set(key, ctx.take(lt[1], line, ref, `agent.${key}`, text(max), true));
    ctx.extra(lt, 2, line, ref);
  });
  ctx.leftover(lines, 3, '7', 'Agent');
  msg.agent = a;
}

/** SSR (8) and OSI (18): up to three lines of free text. */
function freeText(ctx: Ctx, lines: Line[], ref: string, path: string, name: string): string[] {
  const out: string[] = [];
  lines.slice(0, 3).forEach((line, k) => {
    if (k > 0 && !line.text.startsWith('/')) {
      ctx.error('UNEXPECTED_LINE', `line "${line.text}" does not belong to ${name}`, line, line.off + 1, ref);
      return;
    }
    const t = toks(line);
    const value = ctx.take(t[1], line, ref, `${path}[${out.length}]`, text(65), true);
    if (value !== undefined) out.push(value);
    ctx.extra(t, 2, line, ref);
  });
  ctx.leftover(lines, 3, ref, name);
  return out;
}

function accounting(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  lines.slice(0, 6).forEach((line, k) => {
    if (k > 0 && !line.text.startsWith('/')) {
      ctx.error('UNEXPECTED_LINE', `line "${line.text}" does not belong to Accounting Information`, line, line.off + 1, '10');
      return;
    }
    const t = toks(line);
    const n = msg.accounting.length;
    const id = ctx.take(t[1], line, '10.2.2', `accounting[${n}].id`, letters(3), true);
    const information = ctx.take(t[2], line, '10.2.4', `accounting[${n}].information`, text(34), true);
    msg.accounting.push({ id: id ?? '', information: information ?? '' });
    ctx.extra(t, 3, line, '10.2');
  });
  ctx.leftover(lines, 6, '10', 'Accounting Information');
}

function chargeDeclarations(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const c: NonNullable<FwbMessage['chargeDeclarations']> = {};
  const set = <K extends keyof typeof c>(key: K, value: string | undefined) => {
    if (value !== undefined) c[key] = value;
  };
  set('currency', ctx.take(t[1], line, '11.3', 'chargeDeclarations.currency', letters(3), true));
  set('chargeCode', ctx.take(t[2], line, '11.5', 'chargeDeclarations.chargeCode', letters(2)));
  const pc = t[3];
  if (pc && pc.text !== '') {
    const ind = oneOf('P', 'C');
    set('weightValuation', ctx.take(sub(pc, 0, 1), line, '11.7.1', 'chargeDeclarations.weightValuation', ind, true));
    set('otherCharges', ctx.take(sub(pc, 1), line, '11.7.2', 'chargeDeclarations.otherCharges', ind, true));
  }
  set('valueForCarriage', ctx.take(t[4], line, '11.8.2', 'chargeDeclarations.valueForCarriage', either(decimal(12), oneOf('NVD')), true));
  set('valueForCustoms', ctx.take(t[5], line, '11.10.1', 'chargeDeclarations.valueForCustoms', either(decimal(12), oneOf('NCV')), true));
  set('amountOfInsurance', ctx.take(t[6], line, '11.11.2', 'chargeDeclarations.amountOfInsurance', either(decimal(11), oneOf('XXX')), true));
  ctx.extra(t, 7, line, '11');
  ctx.leftover(lines, 1, '11', 'Charge Declarations');
  msg.chargeDeclarations = c;
}

const newRateLine = (): RateLine => ({ awbLineNumbers: [], goodsDescription: [], consolidation: [], dimensions: [], ulds: [], harmonisedCodes: [] });

function rateDescription(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  let current: RateLine | undefined;
  let previousNumber = 0;

  lines.forEach((line, lineIndex) => {
    if (lineIndex > 0 && !line.text.startsWith('/')) {
      ctx.error('UNEXPECTED_LINE', `line "${line.text}" does not belong to Rate Description`, line, line.off + 1, '12');
      return;
    }
    const t = toks(line);
    let k = 1;
    // The AWB rate line number: mandatory on the RTD line, optional on the goods line right after it.
    let numberTok: Tok | undefined;
    if (t[k] && /^[0-9]+$/.test(t[k]?.text ?? '')) {
      numberTok = t[k];
      k++;
    } else if (lineIndex === 0) {
      ctx.take(t[k]?.text === '' ? t[k] : undefined, line, '12.2.2', 'rateLines[0].awbLineNumbers[0]', digits(1, 2), true);
      if (t[k]?.text === '') k++;
    }

    // A line that carries rate details opens a new rate line; any other belongs to the current one.
    const isRate = (x: Tok | undefined) => !!x && /^(P[0-9]|[KL][0-9.]|C[A-Z]$|S[A-Z0-9]|W[0-9.]|R[0-9.]|T[0-9.])/.test(x.text);
    if (!current || (lineIndex > 0 && isRate(t[k]))) {
      current = newRateLine();
      msg.rateLines.push(current);
    }
    const rl = current;
    const path = `rateLines[${msg.rateLines.length - 1}]`;
    if (numberTok) {
      const value = ctx.take(numberTok, line, '12.2.2', `${path}.awbLineNumbers[${rl.awbLineNumbers.length}]`, digits(1, 2)) as string;
      rl.awbLineNumbers.push(value);
      rl.lineNumber ??= value;
      if (Number(value) <= previousNumber) {
        ctx.issue('warning', 'RATE_LINE_NUMBER', `rate line number ${value} does not follow ${previousNumber}`, line.no, numberTok.col, '12.2.2');
      }
      previousNumber = Number(value);
    }
    const once = (key: keyof RateLine, tok: Tok, ref: string) => {
      if (rl[key] !== undefined) ctx.error('DUPLICATE_ELEMENT', `${path}.${key} is given more than once`, line, tok.col, ref, `${path}.${key}`);
    };

    while (k < t.length) {
      const tok = t[k] as Tok;
      const v = tok.text;
      const next = t[k + 1];
      if (v === 'NG' || v === 'NC') {
        const key = v === 'NG' ? 'goodsDescription' : 'consolidation';
        const value = ctx.take(next, line, v === 'NG' ? '12.11.5' : '12.12.5', `${path}.${key}[${rl[key].length}]`, text(20), true);
        if (value !== undefined) rl[key].push(value);
        k += 2;
      } else if (v === 'ND') {
        k = dimension(ctx, rl, path, line, t, k);
      } else if (v === 'NV') {
        once('volume', tok, '12.14');
        if (next && next.text !== '') {
          const code = ctx.take(sub(next, 0, 2), line, '12.14.5', `${path}.volume.code`, oneOf('MC', 'CC', 'CI', 'CF'), true);
          const amount = ctx.take(sub(next, 2), line, '12.14.6', `${path}.volume.amount`, decimal(9), true);
          rl.volume = { code: code ?? '', amount: amount ?? '' };
        } else ctx.take(next, line, '12.14.5', `${path}.volume.code`, text(1), true);
        k += 2;
      } else if (v === 'NU') {
        const n = rl.ulds.length;
        if (next && next.text !== '') {
          const m = /^([A-Z][A-Z0-9]{2})([A-Z0-9][0-9]{3,4})([A-Z0-9]{2})$/.exec(next.text);
          if (m) {
            const type = m[1] as string;
            const serial = m[2] as string;
            ctx.take(sub(next, 0, 3), line, '12.15.5', `${path}.ulds[${n}].type`, text(3));
            ctx.take(sub(next, 3, 3 + serial.length), line, '12.15.6', `${path}.ulds[${n}].serial`, text(5));
            ctx.take(sub(next, 3 + serial.length), line, '12.15.7', `${path}.ulds[${n}].owner`, text(2));
            rl.ulds.push({ type, serial, owner: m[3] as string });
          } else {
            ctx.error('INVALID_FORMAT', `${path}.ulds[${n}] "${next.text}" must be a ULD type, serial number and owner code`, line, next.col, '12.15', `${path}.ulds[${n}]`);
          }
        } else ctx.take(next, line, '12.15.5', `${path}.ulds[${n}].type`, text(1), true);
        k += 2;
      } else if (v === 'NS') {
        once('slac', tok, '12.16.5');
        const value = ctx.take(next, line, '12.16.5', `${path}.slac`, digits(1, 5), true);
        if (value !== undefined) rl.slac = value;
        k += 2;
      } else if (v === 'NH') {
        const value = ctx.take(next, line, '12.17.5', `${path}.harmonisedCodes[${rl.harmonisedCodes.length}]`, mixed(6, 18), true);
        if (value !== undefined) rl.harmonisedCodes.push(value);
        k += 2;
      } else if (v === 'NO') {
        once('countryOfOrigin', tok, '12.18.5');
        const value = ctx.take(next, line, '12.18.5', `${path}.countryOfOrigin`, COUNTRY, true);
        if (value !== undefined) rl.countryOfOrigin = value;
        k += 2;
      } else if (/^P[0-9]/.test(v)) {
        once('pieces', tok, '12.3.3');
        const m = /^P([0-9]*)(.*)$/.exec(v) as RegExpExecArray;
        const count = m[1] as string;
        const value = ctx.take(sub(tok, 1, 1 + count.length), line, '12.3.3', `${path}.pieces`, digits(1, 4), true);
        if (value !== undefined) rl.pieces = value;
        const rcp = ctx.take(sub(tok, 1 + count.length), line, '12.3.3', `${path}.rateCombinationPoint`, AIRPORT);
        if (rcp !== undefined) rl.rateCombinationPoint = rcp;
        k++;
      } else if (/^[KL][0-9.]/.test(v)) {
        once('weight', tok, '12.4.3');
        rl.weightCode = v[0] as string;
        ctx.take(sub(tok, 0, 1), line, '12.4.2', `${path}.weightCode`, oneOf('K', 'L'));
        const value = ctx.take(sub(tok, 1), line, '12.4.3', `${path}.weight`, decimal(7), true);
        if (value !== undefined) rl.weight = value;
        k++;
      } else if (/^C[A-Z]$/.test(v)) {
        once('rateClass', tok, '12.5.3');
        const value = ctx.take(sub(tok, 1), line, '12.5.3', `${path}.rateClass`, letters(1), true);
        if (value !== undefined) rl.rateClass = value;
        k++;
      } else if (/^S[A-Z0-9]/.test(v)) {
        // A commodity item number (4 to 7 digits), a ULD rate class type (a digit and up to two
        // letters, 2BG) or a class rate as a rate class and a percentage (N100).
        once('commodityItemNumber', tok, '12.6.3');
        const fmt = re(/^([0-9]{4,7}|[0-9][A-Z]{0,2}|[A-Z][0-9]{1,3})$/, 'a commodity item number of 4 to 7 digits, a ULD rate class type, or a rate class and a percentage');
        const value = ctx.take(sub(tok, 1), line, '12.6.3', `${path}.commodityItemNumber`, fmt, true);
        if (value !== undefined) rl.commodityItemNumber = value;
        k++;
      } else if (/^[WRT][0-9.]/.test(v)) {
        const [key, ref, fmt] = (
          { W: ['chargeableWeight', '12.7.3', decimal(7)], R: ['rate', '12.8.3', decimal(8)], T: ['total', '12.9.3', AMOUNT] } as const
        )[v[0] as 'W' | 'R' | 'T'];
        once(key, tok, ref);
        const value = ctx.take(sub(tok, 1), line, ref, `${path}.${key}`, fmt, true);
        if (value !== undefined) rl[key] = value;
        k++;
      } else if (/^[A-Z]$/.test(v) && k === t.length - 1) {
        once('serviceCode', tok, '12.19.2');
        const value = ctx.take(tok, line, '12.19.2', `${path}.serviceCode`, letters(1));
        if (value !== undefined) rl.serviceCode = value;
        k++;
      } else {
        ctx.error('INVALID_FORMAT', `"${v}" is not a rate description element`, line, tok.col, '12', path);
        k++;
      }
    }
  });
}

/** `/ND/<weight>/<unit><length>-<width>-<height>/<pieces>` or `/ND/<weight>/NDA`. Returns the next token index. */
function dimension(ctx: Ctx, rl: RateLine, path: string, line: Line, t: Tok[], k: number): number {
  const d: Dimension = {};
  const p = `${path}.dimensions[${rl.dimensions.length}]`;
  rl.dimensions.push(d);
  const weight = t[k + 1];
  if (weight && weight.text !== '') {
    const code = ctx.take(sub(weight, 0, 1), line, '12.13.5', `${p}.weightCode`, oneOf('K', 'L'));
    if (code !== undefined) d.weightCode = code;
    const value = ctx.take(sub(weight, 1), line, '12.13.6', `${p}.weight`, decimal(7), true);
    if (value !== undefined) d.weight = value;
  }
  const size = t[k + 2];
  if (!size || size.text === '') {
    ctx.take(size, line, '12.13.8', `${p}.unit`, text(3), true);
    return k + 3;
  }
  if (size.text === 'NDA') {
    d.unit = ctx.take(size, line, '12.13.8', `${p}.unit`, text(3)) as string;
    return k + 3;
  }
  const m = /^([A-Z0-9]{3})([0-9]*)-([0-9]*)-([0-9]*)$/.exec(size.text);
  if (!m) {
    ctx.error('INVALID_FORMAT', `${p} "${size.text}" must be a unit and length-width-height, or NDA`, line, size.col, '12.13', p);
    return k + 4;
  }
  let at = 0;
  const part = (len: number, ref: string, key: 'unit' | 'length' | 'width' | 'height', fmt: Fmt) => {
    const value = ctx.take(sub(size, at, at + len), line, ref, `${p}.${key}`, fmt, true);
    if (value !== undefined) d[key] = value;
    at += len + (key === 'unit' ? 0 : 1);
  };
  part(3, '12.13.8', 'unit', oneOf('CMT', 'INH', 'MMT', 'FOT', 'MTR', 'YRD'));
  part((m[2] as string).length, '12.13.9', 'length', digits(1, 5));
  part((m[3] as string).length, '12.13.11', 'width', digits(1, 5));
  part((m[4] as string).length, '12.13.13', 'height', digits(1, 5));
  const pieces = ctx.take(t[k + 3], line, '12.13.15', `${p}.pieces`, digits(1, 4), true);
  if (pieces !== undefined) d.pieces = pieces;
  return k + 4;
}

function otherCharges(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  lines.forEach((line, lineIndex) => {
    if (lineIndex > 0 && !line.text.startsWith('/')) {
      ctx.error('UNEXPECTED_LINE', `line "${line.text}" does not belong to Other Charges`, line, line.off + 1, '13');
      return;
    }
    const t = toks(line);
    const pc = ctx.take(t[1], line, '13.2.2', `otherCharges[${msg.otherCharges.length}].prepaidCollect`, oneOf('P', 'C'), true);
    const items = t[2];
    if (!items || items.text === '') {
      ctx.take(items, line, '13.3.1', `otherCharges[${msg.otherCharges.length}].code`, text(1), true);
      return;
    }
    const item = /([A-Z]{2})([A-Z])([0-9.]+)/y;
    let pos = 0;
    let count = 0;
    while (pos < items.text.length) {
      item.lastIndex = pos;
      const m = item.exec(items.text);
      if (!m) {
        ctx.error('INVALID_FORMAT', `"${items.text.slice(pos)}" is not an other-charge item (code, entitlement, amount)`, line, items.col + pos, '13.3');
        break;
      }
      const n = msg.otherCharges.length;
      const code = ctx.take(sub(items, pos, pos + 2), line, '13.3.1', `otherCharges[${n}].code`, letters(2)) as string;
      const entitlement = ctx.take(sub(items, pos + 2, pos + 3), line, '13.3.2', `otherCharges[${n}].entitlement`, oneOf('A', 'C')) as string;
      const amount = ctx.take(sub(items, pos + 3, pos + m[0].length), line, '13.3.3', `otherCharges[${n}].amount`, AMOUNT) as string;
      if (msg.otherCharges.some((x) => x.code === code && x.entitlement === entitlement)) {
        ctx.error('DUPLICATE_OTHER_CHARGE', `other charge ${code} with entitlement ${entitlement} occurs more than once`, line, items.col + pos, '13.3');
      }
      msg.otherCharges.push({ prepaidCollect: pc ?? '', code, entitlement, amount });
      pos += m[0].length;
      if (++count > 3) {
        ctx.error('UNEXPECTED_DATA', 'more than three other-charge items on one line', line, items.col + pos - m[0].length, '13.3');
      }
    }
    ctx.extra(t, 3, line, '13');
  });
}

/** PPD (14) and COL (15). */
function chargeSummary(ctx: Ctx, lines: Line[], base: '14' | '15', path: string, name: string): ChargeSummary {
  const s: ChargeSummary = {};
  const map: Record<string, [keyof ChargeSummary, string]> = {
    WT: ['weightCharge', '2.3'],
    VC: ['valuationCharge', '3.3'],
    TX: ['taxes', '4.3'],
    OA: ['otherChargesDueAgent', '6.3'],
    OC: ['otherChargesDueCarrier', '7.3'],
    CT: ['total', '8.3'],
  };
  lines.slice(0, 2).forEach((line, lineIndex) => {
    if (lineIndex > 0 && !line.text.startsWith('/')) {
      ctx.error('UNEXPECTED_LINE', `line "${line.text}" does not belong to ${name}`, line, line.off + 1, base);
      return;
    }
    for (const tok of toks(line).slice(1)) {
      const id = tok.text.slice(0, 2);
      const entry = map[id];
      if (!entry) {
        ctx.error('INVALID_FORMAT', `"${tok.text}" is not a charge summary item (WT, VC, TX, OA, OC or CT and an amount)`, line, tok.col, base);
        continue;
      }
      // WT, VC and TX stand on the first line; OA, OC and CT on the second.
      if (['WT', 'VC', 'TX'].includes(id) !== (lineIndex === 0)) {
        ctx.error('UNEXPECTED_DATA', `${id} belongs on the ${lineIndex === 0 ? 'second' : 'first'} line of ${name}`, line, tok.col, base, `${path}.${entry[0]}`);
      }
      const [key, suffix] = entry;
      // The specification spells out the references for PPD only; COL "as per" the same elements.
      const ref = `14.${suffix}`;
      if (s[key] !== undefined) {
        ctx.error('DUPLICATE_ELEMENT', `${path}.${key} is given more than once`, line, tok.col, ref, `${path}.${key}`);
        continue;
      }
      const value = ctx.take(sub(tok, 2), line, ref, `${path}.${key}`, AMOUNT, true);
      if (value !== undefined) s[key] = value;
    }
  });
  if (s.total === undefined) {
    const head = lines[0] as Line;
    ctx.issue('error', 'MISSING_FIELD', `${path}.total (CT) is mandatory and is missing`, head.no, head.off + 1, '14.8.3', `${path}.total`);
  }
  ctx.leftover(lines, 2, base, name);
  return s;
}

function shipperCertification(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const value = ctx.take(t[1], line, '16.3', 'shipperCertification', text(20), true);
  if (value !== undefined) msg.shipperCertification = value;
  ctx.extra(t, 2, line, '16');
  ctx.leftover(lines, 1, '16', "Shipper's Certification");
}

function carrierExecution(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const date = t[1];
  if (!date || date.text === '') {
    ctx.take(date, line, '17.2.2', 'issue.date', text(7), true);
  } else {
    const m = /^([0-9]{2})([A-Z]{3})([0-9]{2})$/.exec(date.text);
    if (!m) {
      ctx.error('INVALID_FORMAT', `issue.date "${date.text}" must be day, month and year as in 01OCT26`, line, date.col, '17.2', 'issue.date');
    } else {
      const [day, month, year] = [m[1] as string, m[2] as string, m[3] as string];
      ctx.take(sub(date, 0, 2), line, '17.2.2', 'issue.day', digits(2));
      ctx.take(sub(date, 2, 5), line, '17.2.3', 'issue.month', oneOf(...MONTHS));
      ctx.take(sub(date, 5), line, '17.2.4', 'issue.year', digits(2));
      msg.issue = { day, month, year, date: date.text };
      const monthIndex = MONTHS.indexOf(month);
      if (monthIndex >= 0) {
        const daysInMonth = new Date(Date.UTC(2000 + Number(year), monthIndex + 1, 0)).getUTCDate();
        if (Number(day) < 1 || Number(day) > daysInMonth) {
          ctx.error('INVALID_FORMAT', `issue.date "${date.text}" is not a calendar date`, line, date.col, '17.2', 'issue.date');
        }
      }
    }
  }
  const place = ctx.take(t[2], line, '17.2.6', 'issue.place', text(17), true);
  const signature = ctx.take(t[3], line, '17.3.2', 'issue.signature', text(20));
  if (msg.issue) {
    if (place !== undefined) msg.issue.place = place;
    if (signature !== undefined) msg.issue.signature = signature;
  }
  ctx.extra(t, 4, line, '17');
  ctx.leftover(lines, 1, '17', "Carrier's Execution");
}

function destinationCurrency(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const c: NonNullable<FwbMessage['collectChargesInDestinationCurrency']> = {};
  const set = <K extends keyof typeof c>(key: K, value: string | undefined) => {
    if (value !== undefined) c[key] = value;
  };
  const first = t[1];
  if (first && first.text !== '') {
    set('currency', ctx.take(sub(first, 0, 3), line, '19.3.1', 'collectChargesInDestinationCurrency.currency', letters(3), true));
    set('rateOfExchange', ctx.take(sub(first, 3), line, '19.4.1', 'collectChargesInDestinationCurrency.rateOfExchange', decimal(11), true));
  } else ctx.take(first, line, '19.3.1', 'collectChargesInDestinationCurrency.currency', letters(3), true);
  set('chargesInDestinationCurrency', ctx.take(t[2], line, '19.6.1', 'collectChargesInDestinationCurrency.chargesInDestinationCurrency', AMOUNT, true));
  set('chargesAtDestination', ctx.take(t[3], line, '19.8.1', 'collectChargesInDestinationCurrency.chargesAtDestination', AMOUNT, true));
  set('totalCollectCharges', ctx.take(t[4], line, '19.10.1', 'collectChargesInDestinationCurrency.totalCollectCharges', AMOUNT, true));
  ctx.extra(t, 5, line, '19');
  ctx.leftover(lines, 1, '19', 'CC Charges in Destination Currency');
  msg.collectChargesInDestinationCurrency = c;
}

/** Office address, file reference and participant identification: REF (20) and the second OPI line (28). */
function participant(ctx: Ctx, line: Line, t: Tok[], from: number, base: '20' | '28', path: string): Participant {
  const r = base === '20' ? { office: '20.3', file: '20.5.1', id: '20.6.2', code: '20.6.4', airport: '20.6.6' } : { office: '28.6', file: '28.8.1', id: '28.9.2', code: '28.9.4', airport: '28.9.6' };
  const p: Participant = {};
  const set = <K extends keyof Participant>(key: K, value: string | undefined) => {
    if (value !== undefined) p[key] = value;
  };
  set('officeAddress', ctx.take(t[from], line, r.office, `${path}.officeAddress`, OFFICE_ADDRESS));
  set('fileReference', ctx.take(t[from + 1], line, r.file, `${path}.fileReference`, text(15)));
  if (t.length > from + 2) {
    set('participantId', ctx.take(t[from + 2], line, r.id, `${path}.participantId`, mixed(1, 3), true));
    set('participantCode', ctx.take(t[from + 3], line, r.code, `${path}.participantCode`, mixed(1, 17), true));
    set('airport', ctx.take(t[from + 4], line, r.airport, `${path}.airport`, AIRPORT, true));
  }
  ctx.extra(t, from + 5, line, base);
  if (p.officeAddress === undefined && p.participantId === undefined) {
    ctx.error('CONDITION_NOT_MET', `${path} needs an office address or a participant identification`, line, line.off + 1, r.office, path);
  }
  return p;
}

function senderReference(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  msg.sender = participant(ctx, line, toks(line), 1, '20', 'sender');
  ctx.leftover(lines, 1, '20', 'Sender Reference');
}

function otherParticipant(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const head = lines[0] as Line;
  const path = `otherParticipants[${msg.otherParticipants.length}]`;
  const t = toks(head);
  const name = ctx.take(t[1], head, '28.3', `${path}.name`, text(35), true);
  ctx.extra(t, 2, head, '28');
  const second = lines[1];
  let entry: Participant & { name?: string } = {};
  if (second?.text.startsWith('/')) {
    entry = participant(ctx, second, toks(second), 1, '28', path);
  } else {
    ctx.issue('error', 'MISSING_FIELD', `${path} needs a second line with an office address or a participant identification`, head.no, head.off + 1, '28.6', path);
  }
  if (name !== undefined) entry.name = name;
  msg.otherParticipants.push(entry);
  ctx.leftover(lines, 2, '28', 'Other Participant Information');
}

function customsOrigin(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const value = ctx.take(t[1], line, '21.3', 'customsOrigin', mixed(1, 2), true);
  if (value !== undefined) msg.customsOrigin = value;
  ctx.extra(t, 2, line, '21');
  ctx.leftover(lines, 1, '21', 'Customs Origin');
}

function commission(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const c: NonNullable<FwbMessage['commission']> = {};
  const no = ctx.take(t[1], line, '22.3.1', 'commission.noCommission', letters(1));
  const amount = ctx.take(t[2], line, '22.5.1', 'commission.amount', AMOUNT);
  const percentage = ctx.take(t[3], line, '22.7.1', 'commission.percentage', AMOUNT);
  if (no !== undefined) c.noCommission = no;
  if (amount !== undefined) c.amount = amount;
  if (percentage !== undefined) c.percentage = percentage;
  const given = [no, amount, percentage].filter((x) => x !== undefined).length;
  if (given !== 1) {
    ctx.error('CONDITION_NOT_MET', 'commission needs exactly one of: no-commission indication, amount, percentage', line, line.off + 1, '22');
  }
  ctx.extra(t, 4, line, '22');
  ctx.leftover(lines, 1, '22', 'Commission Information');
  msg.commission = c;
}

function salesIncentive(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const s: NonNullable<FwbMessage['salesIncentive']> = {};
  const amount = ctx.take(t[1], line, '23.3.1', 'salesIncentive.amount', AMOUNT, true);
  const indicator = ctx.take(t[2], line, '23.5.1', 'salesIncentive.indicator', letters(1));
  if (amount !== undefined) s.amount = amount;
  if (indicator !== undefined) s.indicator = indicator;
  ctx.extra(t, 3, line, '23');
  ctx.leftover(lines, 1, '23', 'Sales Incentive Information');
  msg.salesIncentive = s;
}

function agentReference(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const value = ctx.take(t[1], line, '24.3.1', 'agentReference', text(15), true);
  if (value !== undefined) msg.agentReference = value;
  ctx.extra(t, 2, line, '24');
  ctx.leftover(lines, 1, '24', 'Agent Reference Data');
}

function specialHandling(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  if (t.length < 2) ctx.take(undefined, line, '25.2.2', 'specialHandlingCodes[0]', letters(3), true);
  t.slice(1, 10).forEach((tok, k) => {
    const value = ctx.take(tok, line, '25.2.2', `specialHandlingCodes[${k}]`, letters(3), true);
    if (value !== undefined) msg.specialHandlingCodes.push(value);
  });
  ctx.extra(t, 10, line, '25');
  ctx.leftover(lines, 1, '25', 'Special Handling Details');
}

function nominatedHandlingParty(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const n: NonNullable<FwbMessage['nominatedHandlingParty']> = {};
  const name = ctx.take(t[1], line, '26.3', 'nominatedHandlingParty.name', text(35), true);
  const place = ctx.take(t[2], line, '26.5', 'nominatedHandlingParty.place', text(17), true);
  if (name !== undefined) n.name = name;
  if (place !== undefined) n.place = place;
  ctx.extra(t, 3, line, '26');
  ctx.leftover(lines, 1, '26', 'Nominated Handling Party');
  msg.nominatedHandlingParty = n;
}

function shipmentReference(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  const line = lines[0] as Line;
  const t = toks(line);
  const s: NonNullable<FwbMessage['shipmentReference']> = {};
  const reference = ctx.take(t[1], line, '27.3', 'shipmentReference.referenceNumber', text(14));
  const first = ctx.take(t[2], line, '27.5', 'shipmentReference.supplementary1', text(12));
  const second = ctx.take(t[3], line, '27.7', 'shipmentReference.supplementary2', text(12));
  if (reference !== undefined) s.referenceNumber = reference;
  if (first !== undefined) s.supplementary1 = first;
  if (second !== undefined) s.supplementary2 = second;
  if (reference === undefined && first === undefined && second === undefined) {
    ctx.error('CONDITION_NOT_MET', 'shipment reference information is empty', line, line.off + 1, '27');
  }
  ctx.extra(t, 4, line, '27');
  ctx.leftover(lines, 1, '27', 'Shipment Reference Information');
  msg.shipmentReference = s;
}

function otherCustoms(ctx: Ctx, msg: FwbMessage, lines: Line[]) {
  lines.forEach((line, lineIndex) => {
    if (lineIndex > 0 && !line.text.startsWith('/')) {
      ctx.error('UNEXPECTED_LINE', `line "${line.text}" does not belong to Other Customs Information`, line, line.off + 1, '29');
      return;
    }
    const t = toks(line);
    const path = `otherCustomsInformation[${msg.otherCustomsInformation.length}]`;
    const entry: FwbMessage['otherCustomsInformation'][number] = {};
    const country = ctx.take(t[1], line, '29.3', `${path}.country`, COUNTRY);
    const informationId = ctx.take(t[2], line, '29.5', `${path}.informationId`, letters(3));
    const controlId = ctx.take(t[3], line, '29.7', `${path}.controlId`, re(/^[A-Z]{1,2}$/, '1 or 2 letters'));
    const supplementary = ctx.take(t[4], line, '29.9', `${path}.supplementary`, text(35), true);
    if (country !== undefined) entry.country = country;
    if (informationId !== undefined) entry.informationId = informationId;
    if (controlId !== undefined) entry.controlId = controlId;
    if (supplementary !== undefined) entry.supplementary = supplementary;
    if (country === undefined && informationId === undefined && controlId === undefined) {
      ctx.error('CONDITION_NOT_MET', `${path} needs a country, an information identifier or a control information identifier`, line, line.off + 1, '29');
    }
    ctx.extra(t, 5, line, '29');
    msg.otherCustomsInformation.push(entry);
  });
}

// ---------------------------------------------------------------------------------------------
// Rules of the specification that span elements
// ---------------------------------------------------------------------------------------------

function crossChecks(ctx: Ctx, msg: FwbMessage, body: Line[], segments: SegmentEvidence[]) {
  // One or both of the charge summaries must be included (note FWB76).
  if (!msg.prepaid && !msg.collect) {
    ctx.issue('error', 'CONDITION_NOT_MET', 'a prepaid (PPD) or a collect (COL) charge summary must be included', 0, 0, '14');
  }
  // A line holds at most 69 characters, a message at most 3500 (general notes GEN1 and GEN3).
  for (const line of body) {
    if (line.text.length > 69) {
      ctx.issue('warning', 'LENGTH_EXCEEDED', `line has ${line.text.length} characters, more than 69`, line.no, line.off + 70);
    }
  }
  const size = body.reduce((sum, l) => sum + l.text.length + 2, 0);
  if (size > 3500) {
    ctx.issue('warning', 'LENGTH_EXCEEDED', `message has ${size} characters, more than 3500; it should have been split`, body[0]?.no ?? 0, 1);
  }
  // Dimensions or volume must be given unless a ULD is (notes FWB47 and FWB78).
  const rtd = segments.find((s) => s.id === 'RTD');
  if (rtd && msg.rateLines.length > 0) {
    const has = (pick: (r: RateLine) => boolean) => msg.rateLines.some(pick);
    if (!has((r) => r.ulds.length > 0) && !has((r) => r.dimensions.length > 0) && !has((r) => r.volume !== undefined)) {
      ctx.issue('error', 'CONDITION_NOT_MET', 'rate description needs dimensions (ND), a volume (NV) or a ULD number (NU)', rtd.firstLine, 1, '12.13', 'rateLines');
    }
  }
  // SSR, NFY, OSI and COR together may not exceed 216 characters (note FWB35). The note does not say
  // whether identifiers and separators count; here every character of those lines does.
  const limited = segments.filter((s) => ['SSR', 'NFY', 'OSI', 'COR'].includes(s.id));
  const total = body.filter((l) => limited.some((s) => l.no >= s.firstLine && l.no <= s.lastLine)).reduce((sum, l) => sum + l.text.length, 0);
  if (total > 216) {
    const first = limited[0] as SegmentEvidence;
    ctx.issue('warning', 'LENGTH_EXCEEDED', `SSR, NFY, OSI and COR together have ${total} characters, more than 216`, first.firstLine, 1, first.ref);
  }
}
