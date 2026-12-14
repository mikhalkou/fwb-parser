import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseFwb, TOLERANT_SEVERITIES } from '../src/index.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const FULL = fixture('valid-full.fwb');
const MINIMAL = fixture('valid-minimal.fwb');
const codes = (text: string, options = {}) => parseFwb(text, options).issues.map((i) => `${i.severity}:${i.code}`);
/** Replaces the one line that starts with `start`. */
const swap = (text: string, start: string, replacement: string | null) => {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith(start));
  if (at < 0) throw new Error(`no line starts with ${start}`);
  if (replacement === null) lines.splice(at, 1);
  else lines[at] = replacement;
  return lines.join('\n');
};

describe('valid messages', () => {
  it('reads the full message without any issue', () => {
    const r = parseFwb(FULL);
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
    const m = r.message;
    expect(m.version).toBe('17');
    expect(m.awb).toEqual({ prefix: '080', serial: '12345675', number: '080-12345675' });
    expect([m.origin, m.destination]).toEqual(['BRU', 'WAW']);
    expect(m.quantity).toEqual({ shipmentDescriptionCode: 'T', pieces: '2', weightCode: 'K', weight: '150.0' });
    expect(m.volume).toEqual({ code: 'MC', amount: '0.85' });
    expect(m.flights).toEqual([{ carrier: 'LO', flightNumber: '236', day: '15' }]);
    expect(m.routing).toEqual([{ airport: 'WAW', carrier: 'LO' }]);
    expect(m.shipper).toEqual({ name: ['BELGA TOOLS NV'], address: ['INDUSTRIELAAN 12'], place: 'ANTWERPEN', country: 'BE', postCode: '2000', contacts: [] });
    expect(m.consignee?.contacts).toEqual([{ id: 'TE', number: '48221234567' }]);
    expect(m.agent).toEqual({ iataCode: '0847123', cassAddress: '0015', name: 'NORTH SEA FORWARDING', place: 'BRUSSELS' });
    expect(m.specialServiceRequest).toEqual(['HANDLE WITH CARE']);
    expect(m.accounting).toEqual([{ id: 'GEN', information: 'FREIGHT PREPAID' }]);
    expect(m.chargeDeclarations).toEqual({ currency: 'EUR', chargeCode: 'PP', weightValuation: 'P', otherCharges: 'P', valueForCarriage: 'NVD', valueForCustoms: 'NCV', amountOfInsurance: 'XXX' });
    expect(m.rateLines).toHaveLength(1);
    expect(m.rateLines[0]).toMatchObject({
      lineNumber: '1', awbLineNumbers: ['1', '2', '3'], pieces: '2', weightCode: 'K', weight: '150.0', rateClass: 'Q', chargeableWeight: '150.0', rate: '1.20', total: '180.00',
      goodsDescription: ['MACHINE PARTS'],
      dimensions: [{ unit: 'CMT', length: '80', width: '60', height: '50', pieces: '2' }],
      volume: { code: 'MC', amount: '0.85' },
    });
    expect(m.otherCharges).toEqual([
      { prepaidCollect: 'P', code: 'AW', entitlement: 'C', amount: '15.00' },
      { prepaidCollect: 'P', code: 'MY', entitlement: 'C', amount: '22.50' },
    ]);
    expect(m.prepaid).toEqual({ weightCharge: '180.00', otherChargesDueCarrier: '37.50', total: '217.50' });
    expect(m.shipperCertification).toBe('BELGA TOOLS NV');
    expect(m.issue).toEqual({ day: '08', month: 'DEC', year: '26', date: '08DEC26', place: 'BRUSSELS', signature: 'NORTH SEA FWD' });
    expect(m.sender).toEqual({ officeAddress: 'BRUFFNS', fileReference: 'JOB4471', participantId: 'AGT', participantCode: 'NORTHSEAFWD', airport: 'BRU' });
    expect(m.specialHandlingCodes).toEqual(['GEN']);
    expect(m.otherCustomsInformation).toEqual([
      { country: 'BE', informationId: 'ISS', controlId: 'RA', supplementary: '00123-01' },
      { controlId: 'ED', supplementary: '1227' },
    ]);
  });

  it('reads the minimal message without any issue', () => {
    const r = parseFwb(MINIMAL);
    expect(r.issues).toEqual([]);
    expect(r.message.agent).toBeUndefined();
    expect(r.message.chargeDeclarations?.chargeCode).toBeUndefined();
    expect(r.message.rateLines[0]?.dimensions).toEqual([{ unit: 'NDA' }]);
    expect(r.message.sender).toEqual({ officeAddress: 'BRUFFNS' });
  });

  it('gives the same result for CRLF, LF and trailing blank lines', () => {
    const lf = parseFwb(FULL);
    const crlf = parseFwb(`${FULL.trimEnd().split('\n').join('\r\n')}\r\n\r\n`);
    expect(crlf.issues).toEqual([]);
    expect(crlf.message).toEqual(lf.message);
    expect(crlf.fields).toEqual(lf.fields);
  });

  it('keeps the raw text and lists the segments with their lines', () => {
    const r = parseFwb(FULL);
    expect(r.raw).toBe(FULL);
    expect(r.segments.map((s) => s.id)).toEqual(['FWB', 'AWB', 'FLT', 'RTG', 'SHP', 'CNE', 'AGT', 'SSR', 'ACC', 'CVD', 'RTD', 'OTH', 'PPD', 'CER', 'ISU', 'REF', 'SPH', 'OCI']);
    expect(r.segments.find((s) => s.id === 'RTD')).toMatchObject({ ref: '12', firstLine: 21, lastLine: 24 });
  });
});

describe('evidence', () => {
  it('points every value at the exact place in the raw text', () => {
    for (const text of [FULL, MINIMAL, `QD WAWFMLO\n.BRUFFNS 081030\n${FULL}`]) {
      const r = parseFwb(text);
      const lines = text.split('\n');
      expect(r.fields.length).toBeGreaterThan(30);
      for (const f of r.fields) {
        expect(lines[f.line - 1]?.slice(f.column - 1, f.column - 1 + f.length), `${f.path} at ${f.line}:${f.column}`).toBe(f.value);
        expect(f.ref).toMatch(/^\d+(\.\d+){1,2}$/);
      }
    }
  });

  it('gives the position of a value', () => {
    const r = parseFwb(FULL);
    expect(r.fields.find((f) => f.path === 'quantity.weight')).toEqual({ ref: '2.3.5', path: 'quantity.weight', value: '150.0', line: 2, column: 23, length: 5 });
    expect(r.fields.find((f) => f.path === 'consignee.country')).toMatchObject({ ref: '6.7.2', line: 14, column: 2 });
  });

  it('has no two values with the same path', () => {
    const paths = parseFwb(FULL).fields.map((f) => f.path);
    expect(new Set(paths).size).toBe(paths.length);
  });
});

describe('envelope', () => {
  it('reads the address lines in front of the message', () => {
    const r = parseFwb(`\x01QD WAWFMLO WAWKKLO\n.BRUFFNS 081030\n\x02${FULL}\x03`);
    expect(r.issues).toEqual([]);
    expect(r.envelope).toEqual({ lines: ['QD WAWFMLO WAWKKLO', '.BRUFFNS 081030'], priority: 'QD', recipients: ['WAWFMLO', 'WAWKKLO'], origin: 'BRUFFNS', dateTimeGroup: '081030' });
    expect(r.message.awb?.number).toBe('080-12345675');
  });

  it('reads a header made of =NAME sections', () => {
    const header = '=HEADER\nRCV,2026/12/08 10:31\n=PRIORITY\nQD\n=DESTINATION TYPE B\nSTX,WAWFMLO\nSTX,WAWKKLO\n=ORIGIN\nBRUFFNS\n=MSGID\n20261208103100\n=SMI\nFWB\n=TEXT\nFWB/FHL\n';
    const r = parseFwb(header + FULL);
    expect(r.issues).toEqual([]);
    expect(r.message.awb?.number).toBe('080-12345675');
    expect(r.envelope).toMatchObject({
      received: '2026/12/08 10:31',
      priority: 'QD',
      recipients: ['WAWFMLO', 'WAWKKLO'],
      origin: 'BRUFFNS',
      messageId: '20261208103100',
      messageType: 'FWB',
    });
    expect(r.envelope?.sections?.TEXT).toEqual(['FWB/FHL']);
    for (const f of r.fields) expect(r.raw.split('\n')[f.line - 1]?.slice(f.column - 1, f.column - 1 + f.length)).toBe(f.value);
  });

  it('is absent when the text starts with FWB', () => {
    expect(parseFwb(FULL).envelope).toBeUndefined();
  });
});

describe('failures are reported, never guessed around', () => {
  it('rejects text that is not an FWB', () => {
    const r = parseFwb('FHL/4\nMBI/080-12345675BRUWAW/T2K150');
    expect(r.ok).toBe(false);
    expect(codes(r.raw)).toEqual(['error:NOT_FWB']);
    expect(parseFwb('').ok).toBe(false);
  });

  it('rejects another version', () => {
    const r = parseFwb(FULL.replace('FWB/17', 'FWB/15'));
    expect(r.ok).toBe(false);
    expect(r.issues[0]).toMatchObject({ code: 'UNSUPPORTED_VERSION', line: 1, column: 5, ref: '1.3' });
    expect(r.issues).toHaveLength(1);
    expect(r.message.version).toBe('15');
    expect(r.message.awb).toBeUndefined();
  });

  it('reads version 16, where party lines have no NAM, ADR, LOC labels', () => {
    const v16 = MINIMAL.replace('FWB/17', 'FWB/16').replace(/^(NAM|ADR|LOC)\//gm, '/').replace('/KRAKOW', '/KRAKOW/MA');
    const r = parseFwb(v16);
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.message.version).toBe('16');
    expect(r.message.shipper).toMatchObject({ name: ['FLANDERS LAB SUPPLIES'], address: ['KERKSTRAAT 4'], place: 'GENT', country: 'BE' });
    expect(r.message.consignee).toMatchObject({ name: ['INSTYTUT BADAWCZY'], place: 'KRAKOW', state: 'MA', country: 'PL' });
    for (const f of r.fields) expect(r.raw.split('\n')[f.line - 1]?.slice(f.column - 1, f.column - 1 + f.length)).toBe(f.value);
  });

  it('does not accept version 17 labels in version 16, nor the reverse', () => {
    expect(parseFwb(MINIMAL.replace('FWB/17', 'FWB/16')).ok).toBe(false);
    expect(parseFwb(MINIMAL.replace(/^(NAM|ADR|LOC)\//gm, '/')).ok).toBe(false);
  });

  it('reports a missing party line in version 16', () => {
    const v16 = MINIMAL.replace('FWB/17', 'FWB/16').replace(/^(NAM|ADR|LOC)\//gm, '/').replace('/GENT\n', '');
    const r = parseFwb(v16);
    expect(r.ok).toBe(false);
  });

  it.each(['RTG', 'SHP', 'CNE', 'CVD', 'RTD', 'ISU', 'REF'])('reports the missing mandatory segment %s', (id) => {
    const lines = MINIMAL.split('\n');
    const from = lines.findIndex((l) => l.startsWith(id));
    let to = from + 1;
    while (to < lines.length && /^(\/|NAM|ADR|LOC)/.test(lines[to] as string)) to++;
    lines.splice(from, to - from);
    const r = parseFwb(lines.join('\n'));
    expect(r.ok).toBe(false);
    expect(r.issues.filter((i) => i.code === 'MISSING_SEGMENT').map((i) => i.message)).toEqual([expect.stringContaining(`${id} (`)]);
  });

  it('reports a missing AWB line', () => {
    expect(codes(swap(MINIMAL, '080-', null))).toContain('error:MISSING_SEGMENT');
  });

  it.each([
    ['08-12345675BRUWAW/T1K12.5', 1, '2.1.1'],
    ['080-1234567BRUWAW/T1K12.5', 5, '2.1.3'],
    ['080-76543213BRWAW/T1K12.5', 16, '2.2.2'],
    ['080-76543213BRUWAW/T1K', 23, '2.3.5'],
    ['080-76543213BRUWAW', 19, '2.3.1'],
  ])('says where the AWB line %s stops making sense', (line, column, ref) => {
    const r = parseFwb(swap(MINIMAL, '080-', line));
    expect(r.ok).toBe(false);
    expect(r.issues[0]).toMatchObject({ code: 'INVALID_FORMAT', line: 2, column, ref });
  });

  it.each([
    ['080-76543213BRUWAW/X1K12.5', 'quantity.shipmentDescriptionCode'],
    ['080-76543213BRUWAW/T12345K12.5', 'quantity.pieces'],
    ['080-76543213BRUWAW/T1X12.5', 'quantity.weightCode'],
    ['080-76543213BRUWAW/T1K12345.67', 'quantity.weight'],
    ['080-76543213BRUWAW/T1K1.2.5', 'quantity.weight'],
    ['080-76543213BRUWAW/T1K12.5XX1.0', 'volume.code'],
  ])('reports the wrong value in %s', (line, path) => {
    const r = parseFwb(swap(MINIMAL, '080-', line));
    expect(r.issues.filter((i) => i.severity === 'error').map((i) => [i.code, i.path])).toEqual([['INVALID_FORMAT', path]]);
  });

  it('warns about a failed AWB check digit, and lets the caller decide how strict that is', () => {
    const bad = swap(MINIMAL, '080-', '080-76543210BRUWAW/T1K12.5');
    expect(codes(bad)).toEqual(['warning:AWB_CHECK_DIGIT']);
    expect(parseFwb(bad).ok).toBe(true);
    expect(parseFwb(bad, { awbCheckDigit: 'error' }).ok).toBe(false);
    expect(codes(bad, { awbCheckDigit: 'off' })).toEqual([]);
    expect(codes(bad, { severities: { AWB_CHECK_DIGIT: 'error' } })).toEqual(['error:AWB_CHECK_DIGIT']);
  });

  it.each([
    ['NAM/FLANDERS', null, 'shipper.name'],
    ['ADR/KERKSTRAAT', null, 'shipper.address'],
    ['LOC/GENT', null, 'shipper.place'],
    ['/BE', null, 'shipper.country'],
    ['LOC/GENT', 'LOC/', 'shipper.place'],
    ['ISU/', 'ISU/08DEC26', 'issue.place'],
    ['CVD/', 'CVD///PP/NVD/NCV/XXX', 'chargeDeclarations.currency'],
    ['CVD/', 'CVD/EUR//PP/NVD/NCV', 'chargeDeclarations.amountOfInsurance'],
  ])('reports the missing mandatory field when %s becomes %s', (start, replacement, path) => {
    const r = parseFwb(swap(MINIMAL, start, replacement));
    expect(r.ok).toBe(false);
    expect(r.issues.filter((i) => i.code === 'MISSING_FIELD').map((i) => i.path)).toContain(path);
  });

  it.each([
    ['RTG/', 'RTG/WAW', 'routing[0].carrier', 'MISSING_FIELD'],
    ['RTG/', 'RTG/WA1LO', 'routing[0].airport', 'INVALID_FORMAT'],
    ['/BE', '/BEL', 'shipper.country', 'INVALID_FORMAT'],
    ['NAM/FLANDERS', `NAM/${'A'.repeat(36)}`, 'shipper.name[0]', 'INVALID_FORMAT'],
    ['CVD/', 'CVD/EUR//PX/NVD/NCV/XXX', 'chargeDeclarations.otherCharges', 'INVALID_FORMAT'],
    ['CVD/', 'CVD/EUR//PP/ABC/NCV/XXX', 'chargeDeclarations.valueForCarriage', 'INVALID_FORMAT'],
    ['ISU/', 'ISU/31NOV26/BRUSSELS', 'issue.date', 'INVALID_FORMAT'],
    ['ISU/', 'ISU/08DEZ26/BRUSSELS', 'issue.month', 'INVALID_FORMAT'],
    ['ISU/', 'ISU/8DEC2026/BRUSSELS', 'issue.date', 'INVALID_FORMAT'],
    ['REF/', 'REF/BRUFF', 'sender.officeAddress', 'INVALID_FORMAT'],
    ['REF/', 'REF///AGT/NORTHSEAFWD', 'sender.airport', 'MISSING_FIELD'],
    ['REF/', 'REF/', 'sender', 'CONDITION_NOT_MET'],
    ['RTD/', 'RTD/1/P1/K12.5/CM/W12.5/R75.00/T75.00/T80.00', 'rateLines[0].total', 'DUPLICATE_ELEMENT'],
    ['RTD/', 'RTD/1/P1/K12.5/CM/W12.5/R75.00/T75.00/Q9', 'rateLines[0]', 'INVALID_FORMAT'],
    ['/2/ND', '/2/ND//CMT80-60/1', 'rateLines[0].dimensions[0]', 'INVALID_FORMAT'],
    ['/2/ND', '/2/ND//CMT80-60-50', 'rateLines[0].dimensions[0].pieces', 'MISSING_FIELD'],
    ['/2/ND', '/2/ND//XYZ80-60-50/1', 'rateLines[0].dimensions[0].unit', 'INVALID_FORMAT'],
  ])('reports the problem when %s becomes %s', (start, replacement, path, code) => {
    const r = parseFwb(swap(MINIMAL, start, replacement));
    expect(r.ok).toBe(false);
    expect(r.issues.filter((i) => i.severity === 'error').map((i) => [i.code, i.path])).toEqual([[code, path]]);
  });

  it('reports data after the last element of a line', () => {
    const r = parseFwb(swap(MINIMAL, 'RTG/', 'RTG/WAWLO/KRKLO/GDNLO/POZLO'));
    expect(r.issues).toEqual([expect.objectContaining({ code: 'UNEXPECTED_DATA', line: 3, column: 22 })]);
    expect(codes(swap(MINIMAL, 'ISU/', 'ISU/08DEC26/BRUSSELS/SIGNED/EXTRA'))).toEqual(['error:UNEXPECTED_DATA']);
    expect(codes(swap(MINIMAL, '080-', '080-76543213BRUWAW/T1K12.5/EXTRA'))).toEqual(['error:UNEXPECTED_DATA']);
  });

  it('reports lines it cannot place', () => {
    expect(codes(swap(MINIMAL, 'ISU/', 'ISU/08DEC26/BRUSSELS\nXYZ/SOMETHING'))).toEqual(['error:UNKNOWN_SEGMENT']);
    expect(codes(swap(MINIMAL, 'ISU/', 'ISU/08DEC26/BRUSSELS\nsome stray words'))).toEqual(['error:UNRECOGNISED_LINE']);
    expect(codes(swap(MINIMAL, 'ISU/', 'ISU/08DEC26/BRUSSELS\n/CONTINUED'))).toEqual(['error:UNEXPECTED_LINE']);
    expect(codes(swap(MINIMAL, 'RTG/', 'RTG/WAWLO\nNAM/NOBODY'))).toEqual(['error:UNEXPECTED_LINE']);
  });

  it('reports a segment given twice and reads only the first', () => {
    const r = parseFwb(swap(MINIMAL, 'RTG/', 'RTG/WAWLO\nRTG/KRKLO'));
    expect(codes(r.raw)).toEqual(['error:DUPLICATE_SEGMENT']);
    expect(r.message.routing).toEqual([{ airport: 'WAW', carrier: 'LO' }]);
  });

  it('reports segments out of order', () => {
    const moved = `${swap(MINIMAL, 'RTG/', null).trimEnd()}\nRTG/WAWLO\n`;
    expect(parseFwb(moved).issues).toEqual([expect.objectContaining({ code: 'SEGMENT_ORDER', ref: '4', line: 21 })]);
  });

  it('requires dimensions, a volume or a ULD in the rate description', () => {
    expect(codes(swap(MINIMAL, '/2/ND', null))).toEqual(['error:CONDITION_NOT_MET']);
    expect(codes(swap(MINIMAL, '/2/ND', '/2/NV/MC0.10'))).toEqual([]);
    expect(codes(swap(MINIMAL, '/2/ND', '/2/NU/AKE12345LO'))).toEqual([]);
  });

  it('warns about lower case and other characters in text, without failing', () => {
    const r = parseFwb(swap(MINIMAL, 'NAM/FLANDERS', 'NAM/Flanders Lab & Co'));
    expect(r.ok).toBe(true);
    expect(r.issues).toEqual([expect.objectContaining({ severity: 'warning', code: 'TEXT_CHARSET', path: 'shipper.name[0]', line: 5, column: 5 })]);
    expect(r.message.shipper?.name).toEqual(['Flanders Lab & Co']);
  });

  it('warns about a line longer than 69 characters and accepts only real carrier codes', () => {
    expect(codes(swap(MINIMAL, 'ISU/', `ISU/08DEC26/BRUSSELS\nSSR/${'A'.repeat(66)}`))).toContain('error:INVALID_FORMAT');
    expect(codes(swap(MINIMAL, '/BE', `/BE/1000${'/TE/123456789012345678901234'.repeat(2)}/TE/12345`))).toEqual(['error:LENGTH_EXCEEDED', 'warning:LENGTH_EXCEEDED']);
    expect(codes(swap(MINIMAL, 'RTG/', 'RTG/WAW3V'))).toEqual([]);
    expect(codes(swap(MINIMAL, 'RTG/', 'RTG/WAW12'))).toEqual(['error:INVALID_FORMAT']);
  });

  it('warns about a blank line inside the message', () => {
    expect(codes(swap(MINIMAL, 'RTG/', '\nRTG/WAWLO'))).toEqual(['warning:BLANK_LINE']);
  });
});

describe('less common segments', () => {
  const withExtra = (extra: string, before = 'ISU/') => swap(MINIMAL, before, `${extra}\n${MINIMAL.split('\n').find((l) => l.startsWith(before))}`);

  it('reads two name and address lines, a state and several contacts', () => {
    const text = swap(swap(swap(MINIMAL, 'NAM/FLANDERS', 'NAM/FLANDERS LAB SUPPLIES\n/DIVISION EXPORT'), 'ADR/KERK', 'ADR/KERKSTRAAT 4\n/BUS 12'), 'LOC/GENT', 'LOC/GENT/OVL');
    const r = parseFwb(swap(text, '/BE', '/BE//TE/3292345678/FX/3292345679'));
    expect(r.issues).toEqual([]);
    expect(r.message.shipper).toEqual({
      name: ['FLANDERS LAB SUPPLIES', 'DIVISION EXPORT'], address: ['KERKSTRAAT 4', 'BUS 12'], place: 'GENT', state: 'OVL', country: 'BE',
      contacts: [{ id: 'TE', number: '3292345678' }, { id: 'FX', number: '3292345679' }],
    });
  });

  it('reads two flights and onward routing', () => {
    const r = parseFwb(swap(swap(MINIMAL, 'RTG/', 'FLT/LO236/15/LO3923A/16\nRTG/WAWLO/KRKLO'), 'ISU/', 'ISU/08DEC26/BRUSSELS'));
    expect(r.issues).toEqual([]);
    expect(r.message.flights).toEqual([{ carrier: 'LO', flightNumber: '236', day: '15' }, { carrier: 'LO', flightNumber: '3923A', day: '16' }]);
    expect(r.message.routing).toEqual([{ airport: 'WAW', carrier: 'LO' }, { airport: 'KRK', carrier: 'LO' }]);
  });

  it('reads several rate lines with their goods data', () => {
    const rtd = ['RTD/1/P1/K12.5/CM/W12.5/R75.00/T75.00', '/NG/LAB SAMPLES', '/2/ND/K12.5/CMT30-20-10/1', '/3/P4BRU/K80/CC/S4402/W80/R2.10/T168.00', '/NC/CONSOLIDATION', '/4/NU/AKE12345LO', '/5/NS/40', '/6/NH/382200', '/7/NO/BE/X'];
    const lines = MINIMAL.split('\n');
    const from = lines.findIndex((l) => l.startsWith('RTD/'));
    lines.splice(from, 3, ...rtd);
    const r = parseFwb(lines.join('\n'));
    expect(r.issues).toEqual([]);
    expect(r.message.rateLines).toHaveLength(2);
    expect(r.message.rateLines[0]?.dimensions).toEqual([{ weightCode: 'K', weight: '12.5', unit: 'CMT', length: '30', width: '20', height: '10', pieces: '1' }]);
    expect(r.message.rateLines[1]).toEqual({
      lineNumber: '3', awbLineNumbers: ['3', '4', '5', '6', '7'], pieces: '4', rateCombinationPoint: 'BRU', weightCode: 'K', weight: '80', rateClass: 'C', commodityItemNumber: '4402', chargeableWeight: '80', rate: '2.10', total: '168.00',
      goodsDescription: [], consolidation: ['CONSOLIDATION'], dimensions: [], ulds: [{ type: 'AKE', serial: '12345', owner: 'LO' }], slac: '40', harmonisedCodes: ['382200'], countryOfOrigin: 'BE', serviceCode: 'X',
    });
  });

  it('reads a class rate given as a rate class and a percentage', () => {
    const r = parseFwb(swap(MINIMAL, 'RTD/', 'RTD/1/P1/K12.5/CS/SN150/W12.5/R75.00/T75.00'));
    expect(r.issues).toEqual([]);
    expect(r.message.rateLines[0]).toMatchObject({ rateClass: 'S', commodityItemNumber: 'N150' });
    expect(codes(swap(MINIMAL, 'RTD/', 'RTD/1/P1/K12.5/CS/S12/W12.5/R75.00/T75.00'))).toEqual(['error:INVALID_FORMAT']);
  });

  it('reads other charges over several lines and rejects a repeated one', () => {
    const ok = parseFwb(withExtra('OTH/P/AWC15.00MYC22.50\n/C/AWA5.00', 'PPD/'));
    expect(ok.issues).toEqual([]);
    expect(ok.message.otherCharges).toHaveLength(3);
    expect(ok.message.otherCharges[2]).toEqual({ prepaidCollect: 'C', code: 'AW', entitlement: 'A', amount: '5.00' });
    expect(codes(withExtra('OTH/P/AWC15.00AWC1.00', 'PPD/'))).toEqual(['error:DUPLICATE_OTHER_CHARGE']);
    expect(codes(withExtra('OTH/P/AWC15.00??', 'PPD/'))).toEqual(['error:INVALID_FORMAT']);
  });

  it('reads the charge summaries and requires their total', () => {
    const noSummary = MINIMAL.replace('PPD/WT75.00\n/CT75.00\n', '');
    const summary = (lines: string) => noSummary.replace('ISU/', `${lines}\nISU/`);
    const r = parseFwb(summary('PPD/WT75.00/VC1.00/TX2.00\n/OA3.00/OC4.00/CT85.00\nCOL/WT1.00\n/CT1.00'));
    expect(r.issues).toEqual([]);
    expect(r.message.prepaid).toEqual({ weightCharge: '75.00', valuationCharge: '1.00', taxes: '2.00', otherChargesDueAgent: '3.00', otherChargesDueCarrier: '4.00', total: '85.00' });
    expect(r.message.collect).toEqual({ weightCharge: '1.00', total: '1.00' });
    expect(parseFwb(summary('PPD/WT75.00')).issues).toEqual([expect.objectContaining({ code: 'MISSING_FIELD', path: 'prepaid.total' })]);
    expect(parseFwb(summary('COL\n/CT75.00')).issues).toEqual([]);
    expect(parseFwb(summary('PPD/WT75.00/CT75.00')).issues).toEqual([expect.objectContaining({ code: 'UNEXPECTED_DATA', path: 'prepaid.total' })]);
    expect(parseFwb(noSummary).issues).toEqual([expect.objectContaining({ code: 'CONDITION_NOT_MET', ref: '14' })]);
  });

  it('reads the segments after the sender reference', () => {
    const tail = ['COR/T1', 'COI//12.50', 'SII/10.00/N', 'ARD/FILE778', 'SPH/EAP/PER/COL', 'NOM/WAW CARGO HANDLING/WARSZAWA', 'SRI/SHIPREF001/SUPP1/SUPP2', 'OPI/CUSTOMS BROKER ONE', '/WAWFFCB/FILE9', 'OPI/SECOND PARTY', '///AIR/LOTCARGO/WAW', 'OCI/PL/IMP/M/26PL1234567890'];
    const r = parseFwb(`${MINIMAL.trimEnd()}\n${tail.join('\n')}\n`);
    expect(r.issues).toEqual([]);
    const m = r.message;
    expect(m.customsOrigin).toBe('T1');
    expect(m.commission).toEqual({ amount: '12.50' });
    expect(m.salesIncentive).toEqual({ amount: '10.00', indicator: 'N' });
    expect(m.agentReference).toBe('FILE778');
    expect(m.specialHandlingCodes).toEqual(['EAP', 'PER', 'COL']);
    expect(m.nominatedHandlingParty).toEqual({ name: 'WAW CARGO HANDLING', place: 'WARSZAWA' });
    expect(m.shipmentReference).toEqual({ referenceNumber: 'SHIPREF001', supplementary1: 'SUPP1', supplementary2: 'SUPP2' });
    expect(m.otherParticipants).toEqual([
      { name: 'CUSTOMS BROKER ONE', officeAddress: 'WAWFFCB', fileReference: 'FILE9' },
      { name: 'SECOND PARTY', participantId: 'AIR', participantCode: 'LOTCARGO', airport: 'WAW' },
    ]);
    expect(m.otherCustomsInformation).toEqual([{ country: 'PL', informationId: 'IMP', controlId: 'M', supplementary: '26PL1234567890' }]);
  });

  it('reads the notify party, free text lines and the destination currency', () => {
    const r = parseFwb(swap(swap(MINIMAL, 'CVD/', 'SSR/LINE ONE\n/LINE TWO\nNFY\nNAM/NOTIFY CO\nADR/STREET 1\nLOC/LODZ\n/PL\nCVD/EUR//PP/NVD/NCV/XXX'), 'REF/', 'OSI/KEEP DRY\nCDC/PLN4.3125/323.44/10.00/333.44\nREF/BRUFFNS'));
    expect(r.issues).toEqual([]);
    expect(r.message.specialServiceRequest).toEqual(['LINE ONE', 'LINE TWO']);
    expect(r.message.alsoNotify).toMatchObject({ name: ['NOTIFY CO'], place: 'LODZ', country: 'PL' });
    expect(r.message.otherServiceInformation).toEqual(['KEEP DRY']);
    expect(r.message.collectChargesInDestinationCurrency).toEqual({ currency: 'PLN', rateOfExchange: '4.3125', chargesInDestinationCurrency: '323.44', chargesAtDestination: '10.00', totalCollectCharges: '333.44' });
  });

  it('applies the conditions of the commission and customs lines', () => {
    expect(codes(`${MINIMAL.trimEnd()}\nCOI/N/12.50\n`)).toEqual(['error:CONDITION_NOT_MET']);
    expect(codes(`${MINIMAL.trimEnd()}\nOCI////TEXT ONLY\n`)).toEqual(['error:CONDITION_NOT_MET']);
    expect(codes(`${MINIMAL.trimEnd()}\nOCI/PL/IMP/M\n`)).toEqual(['error:MISSING_FIELD']);
  });
});

describe('messages as senders really write them', () => {
  const V16 = MINIMAL.replace('FWB/17', 'FWB/16').replace(/^(NAM|ADR|LOC)\//gm, '/');
  const issuesOf = (text: string, options = {}) => parseFwb(text, options).issues.map((i) => `${i.severity}:${i.code}:${i.path ?? i.ref}`);

  it('reads a ULD rate class type in the rate description', () => {
    const r = parseFwb(swap(MINIMAL, 'RTD/', 'RTD/1/P1/K12.5/CU/S2BG/W12.5/R75.00/T75.00'));
    expect(r.issues).toEqual([]);
    expect(r.message.rateLines[0]?.commodityItemNumber).toBe('2BG');
    expect(codes(swap(MINIMAL, 'RTD/', 'RTD/1/P1/K12.5/CU/S2BGX/W12.5/R75.00/T75.00'))).toEqual(['error:INVALID_FORMAT']);
  });

  it('reads the notify party of version 16, whose name stands on the NFY line', () => {
    const r = parseFwb(swap(V16, 'CVD/', 'NFY/HARBOUR AGENCY\n/QUAY 7\n/GDANSK\n/PL/80001\nCVD/EUR//PP/NVD/NCV/XXX'));
    expect(r.issues).toEqual([]);
    expect(r.message.alsoNotify).toMatchObject({ name: ['HARBOUR AGENCY'], address: ['QUAY 7'], place: 'GDANSK', country: 'PL', postCode: '80001' });
  });

  it('names the one missing line of a version 16 party and still reads the country', () => {
    // No address line: a line with a state can only be the place line.
    const noAddress = parseFwb(V16.replace('/KERKSTRAAT 4\n/GENT\n', '/GENT/OV\n'));
    expect(issuesOf(V16.replace('/KERKSTRAAT 4\n/GENT\n', '/GENT/OV\n'))).toEqual(['error:MISSING_FIELD:shipper.address']);
    expect(noAddress.message.shipper).toMatchObject({ name: ['FLANDERS LAB SUPPLIES'], address: [], place: 'GENT', state: 'OV', country: 'BE' });
    // One line of text between the name and the country: read as the address, as its position says.
    const noPlace = parseFwb(V16.replace('/GENT\n', ''));
    expect(noPlace.issues.map((i) => i.path)).toEqual(['shipper.place']);
    expect(noPlace.message.shipper).toMatchObject({ address: ['KERKSTRAAT 4'], country: 'BE' });
    expect(noPlace.message.shipper?.place).toBeUndefined();
  });

  it('does not read a reply that quotes an FWB', () => {
    const r = parseFwb('FMA\nACK/RECEIVED\nFWB/16\n080-76543213BRUWAW/T1K12.5\n');
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toEqual(['NOT_FWB']);
    expect(r.fields).toEqual([]);
  });

  it('lets the caller set the severity of a code at one place only', () => {
    const noAddress = MINIMAL.replace('ADR/KERKSTRAAT 4\n', '');
    expect(issuesOf(noAddress)).toEqual(['error:MISSING_FIELD:shipper.address']);
    expect(issuesOf(noAddress, { severities: { 'MISSING_FIELD:shipper.address': 'warning' } })).toEqual(['warning:MISSING_FIELD:shipper.address']);
    expect(parseFwb(noAddress, { severities: { 'MISSING_FIELD:consignee.address': 'warning' } }).ok).toBe(false);
    expect(parseFwb(noAddress, { severities: { MISSING_FIELD: 'warning', 'MISSING_FIELD:shipper.address': 'error' } }).ok).toBe(false);
  });

  it('goes on with common faults under the tolerant settings, and still reports them', () => {
    const faulty = swap(MINIMAL.replace('ADR/KERKSTRAAT 4\n', ''), 'PPD/', 'OTH/P/MYC10.00MYC5.00\nPPD/WT75.00');
    expect(parseFwb(faulty).ok).toBe(false);
    const r = parseFwb(faulty, { severities: TOLERANT_SEVERITIES });
    expect(r.ok).toBe(true);
    expect(r.issues.map((i) => `${i.severity}:${i.code}`).sort()).toEqual(['warning:DUPLICATE_OTHER_CHARGE', 'warning:MISSING_FIELD']);
    // A fault that leaves data unread stays an error.
    expect(parseFwb(swap(MINIMAL, 'REF/', 'REF/BRUFFNS\n/STRAY LINE'), { severities: TOLERANT_SEVERITIES }).ok).toBe(false);
  });
});

describe('robustness', () => {
  it('never throws and never reports ok for a message cut off at any character', () => {
    const cut = FULL.trimEnd();
    const mandatoryEnd = cut.indexOf('REF/BRUFFNS') + 'REF/BRUFFNS'.length + 1;
    for (let n = 0; n < cut.length; n++) {
      const r = parseFwb(cut.slice(0, n));
      if (n < mandatoryEnd - 1) expect(r.ok, `cut at ${n}: ${JSON.stringify(cut.slice(Math.max(0, n - 20), n))}`).toBe(false);
    }
  });

  it('never throws when any single line is removed, doubled or filled with noise', () => {
    const lines = FULL.trimEnd().split('\n');
    for (let i = 0; i < lines.length; i++) {
      for (const variant of [lines.toSpliced(i, 1), lines.toSpliced(i, 0, lines[i] as string), lines.toSpliced(i, 1, '/////'), lines.toSpliced(i, 1, '\u0000ÿ///-..--'), lines.toSpliced(i, 1, 'RTD'), lines.toSpliced(i, 1, 'OTH/P/')]) {
        const r = parseFwb(variant.join('\n'));
        for (const f of r.fields) expect(variant[f.line - 1]?.slice(f.column - 1, f.column - 1 + f.length)).toBe(f.value);
        for (const issue of r.issues) expect(issue.line).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
