import { and, asc, eq, inArray, isNull, lte, max } from 'drizzle-orm';
import { config } from '../config/index.js';
import { contacts } from '../contacts/schema.js';
import { db } from '../db/index.js';
import { childLogger } from '../lib/logger.js';
import { getZonedParts } from '../lib/timezone.js';
import { sendOwnerMessage } from '../notifications/owner.js';
import { inboundCalls } from './schema.js';

/**
 * The daily digest of screened calls (INBOUND_MODE=screen). A message taken
 * reaches the owner as it happens; spam and hang-ups don't, so this is where
 * the owner sees what Banjo kept from them, and can spot a real caller among
 * them. Banjo writes every word: the digest holds no caller-supplied text,
 * only times, numbers, contact names and how each call ended.
 */

const log = childLogger({ module: 'inbound.screenDigest' });
const CHECK_EVERY_MS = 10 * 60 * 1000;
const MAX_LISTED = 25;

export interface DigestCall {
  callerPhoneNumber: string;
  contactName: string | null;
  screenResult: 'message' | 'unwanted' | null;
  createdAt: Date;
}

function outcomeLabel(call: DigestCall): 'message' | 'spam' | 'hung up' {
  if (call.screenResult === 'message') return 'message';
  if (call.screenResult === 'unwanted') return 'spam';
  return 'hung up';
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function buildScreenDigest(calls: DigestCall[], timeZone: string): string {
  const counts = { message: 0, spam: 0, 'hung up': 0 };
  for (const call of calls) counts[outcomeLabel(call)] += 1;
  const summary = [
    counts.message ? plural(counts.message, 'message') : '',
    counts.spam ? `${counts.spam} spam` : '',
    counts['hung up'] ? `${counts['hung up']} hung up` : '',
  ]
    .filter(Boolean)
    .join(', ');

  const when = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit' });
  const lines = calls.slice(0, MAX_LISTED).map((call) => {
    const who = call.contactName ? `${call.contactName} (${call.callerPhoneNumber})` : call.callerPhoneNumber;
    // ICU puts a narrow no-break space before AM/PM; plain text reads better.
    return `${when.format(call.createdAt).replace(/\s/g, ' ')}: ${who}, ${outcomeLabel(call)}`;
  });
  if (calls.length > MAX_LISTED) lines.push(`and ${calls.length - MAX_LISTED} more`);

  const footer = counts.message ? ['', 'Messages were sent to you when they came in.'] : [];
  return [`Banjo screened ${plural(calls.length, 'call')} since the last summary: ${summary}.`, '', ...lines, ...footer].join('\n');
}

function localDate(instant: Date, timeZone: string): string {
  const { year, month, day } = getZonedParts(instant.toISOString(), timeZone);
  return `${year}-${month}-${day}`;
}

export type DigestOutcome = 'off' | 'not_due' | 'already_sent' | 'nothing' | 'sent' | 'not_delivered';

/**
 * Sends the digest once a day, at or after INBOUND_SCREEN_DIGEST_HOUR. "Once"
 * is read from the database (a call digested earlier today means today's
 * digest went out), so a restart doesn't send it twice. Calls still in
 * progress wait for the next one. A digest that isn't delivered leaves its
 * calls for the next check. Never throws.
 */
export async function sendScreenDigestIfDue(now: Date = new Date()): Promise<DigestOutcome> {
  const hour = config.INBOUND_SCREEN_DIGEST_HOUR;
  if (hour === undefined) return 'off';
  const timeZone = config.CALENDAR_TIMEZONE;
  if (getZonedParts(now.toISOString(), timeZone).hour < hour) return 'not_due';

  try {
    const [last] = await db.select({ at: max(inboundCalls.digestedAt) }).from(inboundCalls);
    if (last?.at && localDate(last.at, timeZone) === localDate(now, timeZone)) return 'already_sent';

    const rows = await db
      .select({
        id: inboundCalls.id,
        callerPhoneNumber: inboundCalls.callerPhoneNumber,
        contactName: contacts.displayName,
        screenResult: inboundCalls.screenResult,
        createdAt: inboundCalls.createdAt,
      })
      .from(inboundCalls)
      .leftJoin(contacts, eq(contacts.id, inboundCalls.contactId))
      .where(
        and(
          eq(inboundCalls.screened, true),
          isNull(inboundCalls.digestedAt),
          inArray(inboundCalls.status, ['ended', 'error']),
          lte(inboundCalls.createdAt, now),
        ),
      )
      .orderBy(asc(inboundCalls.createdAt));
    if (rows.length === 0) return 'nothing';

    const delivered = await sendOwnerMessage(buildScreenDigest(rows, timeZone));
    if (!delivered) {
      log.warn({ calls: rows.length }, 'screened-call digest not delivered; will try again at the next check');
      return 'not_delivered';
    }
    await db
      .update(inboundCalls)
      .set({ digestedAt: now })
      .where(
        inArray(
          inboundCalls.id,
          rows.map((r) => r.id),
        ),
      );
    log.info({ calls: rows.length }, 'sent screened-call digest');
    return 'sent';
  } catch (err) {
    log.error({ err }, 'screened-call digest failed');
    return 'not_delivered';
  }
}

export function startScreenDigestScheduler(): void {
  // With no channel, every check would fail to deliver and warn again.
  if (config.INBOUND_MODE !== 'screen' || config.INBOUND_SCREEN_DIGEST_HOUR === undefined || config.NOTIFICATION_CHANNEL === 'none') return;
  const check = () => void sendScreenDigestIfDue();
  check();
  setInterval(check, CHECK_EVERY_MS).unref();
}
