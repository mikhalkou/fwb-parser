/** Every value is kept as the exact text of the message: nothing is rounded, trimmed or re-cased. */

export type Severity = 'error' | 'warning';

/** One problem found while reading the message. Any `error` makes the result not ok. */
export interface Issue {
  severity: Severity;
  /** Stable machine code, e.g. `MISSING_SEGMENT`, `INVALID_FORMAT`. See README for the list. */
  code: string;
  message: string;
  /** Element reference in the Cargo-IMP FWB specification, e.g. `2.1.3`. */
  ref?: string;
  /** Where the value sits in the parsed message, e.g. `shipper.country`. */
  path?: string;
  /** 1-based line in the raw text (0 when the problem is that something is absent). */
  line: number;
  /** 1-based column in that line. */
  column: number;
}

/** Proof of where a parsed value came from. */
export interface FieldEvidence {
  ref: string;
  path: string;
  value: string;
  line: number;
  column: number;
  length: number;
}

export interface SegmentEvidence {
  /** Line identifier (`RTG`, `SHP`, ...); `FWB` and `AWB` for the first two lines. */
  id: string;
  ref: string;
  name: string;
  firstLine: number;
  lastLine: number;
}

/** The transmission lines found before `FWB/..`, read on a best-effort basis. */
export interface Envelope {
  lines: string[];
  priority?: string;
  recipients?: string[];
  /** Address of the sending office, from the `.XXXXXXX` line. */
  origin?: string;
  dateTimeGroup?: string;
  /** From a `=NAME` sectioned header: the lines of every section, by section name. */
  sections?: Record<string, string[]>;
  /** Time of receipt as the gateway wrote it (`RCV,` in `=HEADER`), not converted. */
  received?: string;
  /** Message identifier given by the gateway (`=MSGID`). */
  messageId?: string;
  /** Message type given by the gateway (`=SMI`). */
  messageType?: string;
}

export interface Party {
  accountNumber?: string;
  name: string[];
  address: string[];
  place?: string;
  state?: string;
  country?: string;
  postCode?: string;
  contacts: { id: string; number: string }[];
}

export interface Participant {
  officeAddress?: string;
  fileReference?: string;
  participantId?: string;
  participantCode?: string;
  airport?: string;
}

export interface Dimension {
  weightCode?: string;
  weight?: string;
  /** `NDA` when no dimensions are available. */
  unit?: string;
  length?: string;
  width?: string;
  height?: string;
  pieces?: string;
}

export interface RateLine {
  /** The AWB line number on which this rate line starts; the first of `awbLineNumbers`. */
  lineNumber?: string;
  /** Every AWB line number given for this rate line, in order. */
  awbLineNumbers: string[];
  pieces?: string;
  rateCombinationPoint?: string;
  weightCode?: string;
  weight?: string;
  rateClass?: string;
  commodityItemNumber?: string;
  chargeableWeight?: string;
  rate?: string;
  total?: string;
  goodsDescription: string[];
  consolidation: string[];
  dimensions: Dimension[];
  volume?: { code: string; amount: string };
  ulds: { type: string; serial: string; owner: string }[];
  slac?: string;
  harmonisedCodes: string[];
  countryOfOrigin?: string;
  serviceCode?: string;
}

export interface ChargeSummary {
  weightCharge?: string;
  valuationCharge?: string;
  taxes?: string;
  otherChargesDueAgent?: string;
  otherChargesDueCarrier?: string;
  total?: string;
}

export interface FwbMessage {
  version?: string;
  awb?: { prefix: string; serial: string; number: string };
  origin?: string;
  destination?: string;
  quantity?: { shipmentDescriptionCode: string; pieces: string; weightCode: string; weight: string };
  volume?: { code: string; amount: string };
  densityGroup?: string;
  flights: { carrier: string; flightNumber: string; day: string }[];
  routing: { airport: string; carrier: string }[];
  shipper?: Party;
  consignee?: Party;
  agent?: {
    accountNumber?: string;
    iataCode?: string;
    cassAddress?: string;
    participantId?: string;
    name?: string;
    place?: string;
  };
  specialServiceRequest: string[];
  alsoNotify?: Party;
  accounting: { id: string; information: string }[];
  chargeDeclarations?: {
    currency?: string;
    chargeCode?: string;
    weightValuation?: string;
    otherCharges?: string;
    valueForCarriage?: string;
    valueForCustoms?: string;
    amountOfInsurance?: string;
  };
  rateLines: RateLine[];
  otherCharges: { prepaidCollect: string; code: string; entitlement: string; amount: string }[];
  prepaid?: ChargeSummary;
  collect?: ChargeSummary;
  shipperCertification?: string;
  issue?: { day: string; month: string; year: string; date: string; place?: string; signature?: string };
  otherServiceInformation: string[];
  collectChargesInDestinationCurrency?: {
    currency?: string;
    rateOfExchange?: string;
    chargesInDestinationCurrency?: string;
    chargesAtDestination?: string;
    totalCollectCharges?: string;
  };
  sender?: Participant;
  customsOrigin?: string;
  commission?: { noCommission?: string; amount?: string; percentage?: string };
  salesIncentive?: { amount?: string; indicator?: string };
  agentReference?: string;
  specialHandlingCodes: string[];
  nominatedHandlingParty?: { name?: string; place?: string };
  shipmentReference?: { referenceNumber?: string; supplementary1?: string; supplementary2?: string };
  otherParticipants: (Participant & { name?: string })[];
  otherCustomsInformation: {
    country?: string;
    informationId?: string;
    controlId?: string;
    supplementary?: string;
  }[];
}

export interface ParseOptions {
  /**
   * How to treat an AWB serial number whose last digit is not the first seven modulo 7.
   * The check comes from the air waybill rules, not from the FWB chapter. Default `warning`.
   */
  awbCheckDigit?: Severity | 'off';
  /**
   * Overrides the severity of an issue code, or switches it off, e.g. `{ TEXT_CHARSET: 'error' }`.
   * Lets the caller's rule set, not the parser, decide how strict a finding is.
   * A key may also name the place: `'MISSING_FIELD:shipper.address'`. The place is the issue's
   * `path`, or its `ref` when it has no path, with list positions written as `[]`
   * (`'MISSING_FIELD:shipper.contacts[].id'`). A key with a place wins over the bare code.
   */
  severities?: Record<string, Severity | 'off'>;
}

export interface ParseResult {
  /** True when there is no issue of severity `error`. Warnings do not change it. */
  ok: boolean;
  /** The text exactly as given. */
  raw: string;
  /** What could be read. Present even when `ok` is false: never apply it without checking `ok`. */
  message: FwbMessage;
  envelope?: Envelope;
  /** One entry per value read, in message order. */
  fields: FieldEvidence[];
  segments: SegmentEvidence[];
  issues: Issue[];
}
