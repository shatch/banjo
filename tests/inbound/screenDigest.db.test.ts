import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// DB-backed (banjo_test — see vitest.config.ts): the daily digest of screened
// calls (INBOUND_MODE=screen) is a query over inbound_calls, and "once a day"
// is read back from inbound_calls.digested_at.

const sendOwnerMessage = vi.fn(async (_body: string) => true);
vi.mock('../../src/notifications/owner.js', () => ({ sendOwnerMessage }));

let db: any;
let contacts: any;
let inboundCalls: any;
let inboundBookings: any;
let callTranscriptTurns: any;
let screenDigest: typeof import('../../src/inbound/screenDigest.js');

beforeAll(async () => {
  process.env.DATABASE_URL = 'postgresql://banjo:banjo@localhost:5432/banjo_test';
  db = (await import('../../src/db/index.js')).db;
  contacts = (await import('../../src/contacts/schema.js')).contacts;
  ({ inboundCalls, inboundBookings } = await import('../../src/inbound/schema.js'));
  ({ callTranscriptTurns } = await import('../../src/transcripts/schema.js'));
  screenDigest = await import('../../src/inbound/screenDigest.js');
});

async function clearTables() {
  await db.delete(callTranscriptTurns);
  await db.delete(inboundBookings);
  await db.delete(inboundCalls);
  await db.delete(contacts);
}

beforeEach(async () => {
  await clearTables();
  sendOwnerMessage.mockClear();
  sendOwnerMessage.mockImplementation(async () => true);
});
afterAll(clearTables);

// CALENDAR_TIMEZONE is America/New_York in tests; the digest hour defaults to 20.
const BEFORE_HOUR = new Date('2026-12-09T23:30:00Z'); // 6:30 PM ET
const AFTER_HOUR = new Date('2026-12-10T01:05:00Z'); // 8:05 PM ET, Dec 9
const NEXT_DAY_AFTER_HOUR = new Date('2026-12-11T01:05:00Z'); // 8:05 PM ET, Dec 10

let seq = 0;
async function call(values: Record<string, unknown>) {
  seq += 1;
  const [row] = await db
    .insert(inboundCalls)
    .values({ twilioCallSid: `CA-digest-${seq}`, callerPhoneNumber: '+12025550111', status: 'ended', screened: true, createdAt: new Date('2026-12-09T21:21:00Z'), ...values })
    .returning();
  return row;
}

describe('buildScreenDigest', () => {
  it('counts each outcome, lists every call with its time, and notes messages already went out', () => {
    const text = screenDigest.buildScreenDigest(
      [
        { callerPhoneNumber: '+12025550111', contactName: null, screenResult: 'unwanted', createdAt: new Date('2026-12-09T21:21:00Z') },
        { callerPhoneNumber: '+12025550112', contactName: 'Gema', screenResult: null, createdAt: new Date('2026-12-09T21:36:00Z') },
        { callerPhoneNumber: '+12025550113', contactName: null, screenResult: 'message', createdAt: new Date('2026-12-09T22:00:00Z') },
      ],
      'America/New_York',
    );
    expect(text).toBe(
      [
        'Banjo screened 3 calls since the last summary: 1 message, 1 spam, 1 hung up.',
        '',
        'Wed 4:21 PM: +12025550111, spam',
        'Wed 4:36 PM: Gema (+12025550112), hung up',
        'Wed 5:00 PM: +12025550113, message',
        '',
        'Messages were sent to you when they came in.',
      ].join('\n'),
    );
  });
});

describe('sendScreenDigestIfDue', () => {
  it('waits for the digest hour', async () => {
    await call({});
    expect(await screenDigest.sendScreenDigestIfDue(BEFORE_HOUR)).toBe('not_due');
    expect(sendOwnerMessage).not.toHaveBeenCalled();
  });

  it('sends screened calls only, then not again the same day, then the next day only new calls', async () => {
    await call({ screenResult: 'unwanted' });
    await call({ screenResult: null, callerPhoneNumber: '+12025550112' });
    await call({ screened: false, callerPhoneNumber: '+12025550199' }); // the booking line's

    expect(await screenDigest.sendScreenDigestIfDue(AFTER_HOUR)).toBe('sent');
    const body = sendOwnerMessage.mock.calls[0]![0];
    expect(body).toContain('Banjo screened 2 calls');
    expect(body).not.toContain('+12025550199');

    await call({ screenResult: 'unwanted', callerPhoneNumber: '+12025550114', createdAt: new Date('2026-12-10T01:30:00Z') });
    expect(await screenDigest.sendScreenDigestIfDue(new Date('2026-12-10T02:00:00Z'))).toBe('already_sent');

    expect(await screenDigest.sendScreenDigestIfDue(NEXT_DAY_AFTER_HOUR)).toBe('sent');
    const second = sendOwnerMessage.mock.calls[1]![0];
    expect(second).toContain('Banjo screened 1 call since');
    expect(second).toContain('+12025550114');
  });

  it('sends nothing on a day with no screened calls', async () => {
    expect(await screenDigest.sendScreenDigestIfDue(AFTER_HOUR)).toBe('nothing');
    expect(sendOwnerMessage).not.toHaveBeenCalled();
  });

  it('leaves calls still in progress for the next digest', async () => {
    await call({ status: 'active' });
    expect(await screenDigest.sendScreenDigestIfDue(AFTER_HOUR)).toBe('nothing');
  });

  it('keeps the calls for the next check when the message is not delivered', async () => {
    await call({});
    sendOwnerMessage.mockImplementationOnce(async () => false);
    expect(await screenDigest.sendScreenDigestIfDue(AFTER_HOUR)).toBe('not_delivered');
    expect(await screenDigest.sendScreenDigestIfDue(AFTER_HOUR)).toBe('sent');
  });
});
