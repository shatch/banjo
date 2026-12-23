---
paths:
  - "src/telephony/**"
  - "src/session/**"
  - "src/voice/**"
  - "src/server.ts"
  - "tests/telephony/**"
  - "tests/session/**"
---

# Telephony

- **`src/telephony/`** — `TelephonyProvider` interface, Twilio is the only implementation (`providers/twilio.ts`); a LiveKit adapter was scaffolded and later deleted outright as unmaintained dead code rather than kept around. `dtmf.ts` handles the `press_digits` tool by synthesizing DTMF tones as outbound audio (Twilio's WS protocol has no signaling-level way to inject DTMF). Twilio's own `<Gather>` doesn't hear those tones, so the same digits pressed again within 90s go out as a real key press (#225): `TwilioProvider.pressDigitsOnCall` redirects the call to `<Play digits>` then a fresh `<Connect><Stream>`, and the stream closing and reopening is the same call (`streamSwap`; no second `connected`, no `ended`). Banjo is deaf for a second or two meanwhile, which is why the first press stays tones. `wait_on_hold` (#151, `voice/tools/callTools.ts`, `openai` and `openai-live`: `canWaitOnHold()` in `voice/systemPrompt.ts`) puts the call on hold in `CallSession` (`session/hold.ts`): no replies, held turns dropped, each new line judged person, menu, voicemail or recording out of band; on a person Banjo opens again with the disclosure, on a phone menu asking for input it's handed back to answer it (a menu once judged a recording left Banjo silent until the IVR hung up), and on a voicemail greeting it's handed back to leave its message (#238). A phone's call screen isn't voicemail: Banjo answers it once, then waits on hold (#238). `transfer.ts` defines `transfer_to_owner`: cold by default (`TwilioProvider.transferCall`, a REST redirect to `<Dial>`), or warm with `TRANSFER_MODE=warm` (#149: `loopInOwner` briefs the owner on a second line and bridges both into a conference only on a 1; otherwise the call stays Banjo's), offered on both directions only when `TRANSFER_ENABLED` — and on inbound calls only to a caller recognized from contacts on a number the carrier fully vouches for (#66: `server.ts` sets `transferAllowed` from `resolveCallerContext` and `isFullyAttested`, gating both the tool and its prompt rules); each direction records it through its own `onTransferred` hook. `audio/codec.ts` handles µ-law↔PCM16 conversion — passthrough (no conversion) when both telephony and voice-AI sides support µ-law directly, which is the current OpenAI+Twilio path.
