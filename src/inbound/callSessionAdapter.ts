import { logger } from '../lib/logger.js';
import type { CalendarProvider } from '../calendar/types.js';
import type { CallSessionOptions } from '../session/callSession.js';
import type { TelephonyProvider } from '../telephony/providers/types.js';
import { updateInboundCall } from './service.js';
import { screeningTools } from './screening.js';
import { inboundToolsFor } from './tools.js';
import type { InboundCall } from './schema.js';
import type { InboundCallContext } from './types.js';
import { saveTranscriptTurn } from '../transcripts/service.js';

/**
 * Inbound counterpart of src/tasks/callSessionAdapter.ts's
 * buildOutboundCallSessionOptions — reproduces the same CallSessionOptions
 * seam for an inbound call. Used by src/server.ts's
 * `POST /telephony/twilio/inbound` route.
 */
export function buildInboundCallSessionOptions(params: {
  inboundCall: InboundCall;
  callerPhoneNumber: string;
  telephony: TelephonyProvider;
  calendar: CalendarProvider;
  systemPrompt: string;
  frontendSystemPrompt?: string;
  /** Whether this caller may be transferred to the principal (#66): a recognized contact. */
  transferAllowed: boolean;
  /** INBOUND_MODE=screen: take a message or end an unwanted call, with no booking or transfer tools. */
  screening?: boolean;
}): CallSessionOptions<InboundCallContext> {
  const { inboundCall, callerPhoneNumber, telephony, calendar, systemPrompt, frontendSystemPrompt, transferAllowed, screening = false } = params;

  return {
    // Twilio's own CallSid — the id every TelephonyProvider method is keyed
    // by for this call (see TwilioProvider.registerInboundCall). NOT
    // inboundCall.id, which is our DB row id, used only as the FK target
    // for inboundBookings (see InboundCallContext's doc comment).
    callId: inboundCall.twilioCallSid,
    telephony,
    systemPrompt,
    frontendSystemPrompt,
    tools: screening ? screeningTools : inboundToolsFor({ transferAllowed }),
    greetOnConnect: true,

    async beginCall() {
      // The call already exists by the time this runs — it was registered
      // via telephony.registerInboundCall() in the webhook route (src/
      // server.ts), before this CallSession was ever constructed. There is
      // nothing to originate; just report back the identity CallSession
      // already knows as `callId` above.
      return { providerCallId: inboundCall.twilioCallSid };
    },

    async buildToolContext(estimatedAudioDoneAt: number): Promise<InboundCallContext> {
      return {
        inboundCallId: inboundCall.id,
        callId: inboundCall.twilioCallSid,
        callerPhoneNumber,
        callerKnown: !!inboundCall.contactId,
        telephony,
        calendar,
        estimatedAudioDoneAt,
      };
    },

    async onTranscript(turn) {
      // No-op unless PERSIST_TRANSCRIPTS is on (#6).
      await saveTranscriptTurn({ inboundCallId: inboundCall.id }, turn);
    },

    async onStatusChange(patch) {
      switch (patch.kind) {
        case 'started':
          // providerCallId is already inboundCall.twilioCallSid, known
          // before this CallSession was even constructed — nothing new to
          // persist.
          break;
        case 'recording_started':
          // Inbound never sets recordCalls (the recording notice is part of
          // the outbound DISCLOSURE_LINE), so this is unreachable today.
          break;
        case 'answer_judged':
          // Outbound only (#187): the inbound adapter never sets judgeFirstLine.
          break;
        case 'verbatim_failed':
          // Inbound has no voicemail tool, and no attempt row to save this on.
          break;
        case 'answering_machine_detected':
          // AMD is an outbound-only concept — Twilio's MachineDetection is
          // only ever requested on originateCall (see
          // src/tasks/callSessionAdapter.ts), never on an inbound leg, so
          // this case is unreachable in practice for an inbound call.
          // Handled explicitly (not folded into `default`) so a future
          // change to CallSessionStatusPatch can't silently regress this
          // into an unhandled case.
          break;
        case 'ended':
        case 'failed':
          // #8: inbound has no per-call notification, so a missed disclosure
          // is a log line here rather than a note to the owner.
          if (patch.disclosure === 'missed') {
            logger.warn({ inboundCallId: inboundCall.id }, "inbound call did not open by saying it's an AI");
          }
          await updateInboundCall(inboundCall.id, { status: patch.kind === 'ended' ? 'ended' : 'error' });
          break;
        default: {
          // Exhaustiveness check: if CallSessionStatusPatch grows a new
          // `kind` without this switch being updated, this becomes a
          // compile-time error instead of a silently-ignored patch.
          const _exhaustive: never = patch;
          throw new Error(`Unhandled CallSessionStatusPatch kind: ${JSON.stringify(_exhaustive)}`);
        }
      }
    },

    async onFailure() {
      // No task-equivalent "outcome" to fail for an inbound call — status
      // is already persisted to 'error' via onStatusChange's 'failed' case
      // above (CallSession's fail() calls onStatusChange before onFailure).
    },

    async notifyIfTerminal() {
      // No-op — inbound has no call-level "outcome" notification the way
      // outbound's buildOutcomeSummary/createNotificationChannel does. Each
      // booking/reschedule already sent its own SMS inline (see
      // src/inbound/tools.ts's sendOwnerMessage calls) at the moment it
      // happened, not deferred to call-end.
    },
  };
}
