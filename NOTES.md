# NOTES — porting this core into an OpenChamber React panel

Implementation note for a future agent. What the protocol actually does, which
parts are framework-free and reusable, and where the three seams are.

The whole point of this app is that it is small enough to read in one sitting
and has no framework in it. Everything below is written so it can be lifted
into React without a rewrite.

## 1. What is framework-free and reusable already

| File | What is reusable | What is not |
|---|---|---|
| `server.mjs` | all of it — it is plain Node `http` | nothing; it has no UI |
| `public/app.js` | the protocol constants, `chunkByBytes`, `splitForAppend`, `estimateTokens`, `clampForAppend`, `flattenForSpeech`, `progressFragment`, `reconstructTask`, `isMeaningfulTask`, the job shape, `sendEvent`, the SDP dance, `teardownTransport` | the DOM helpers (`$`, `addEntry`, `setStatus`, `showQuestion`) |
| `public/styles.css` | the token block at the top | the rest is this page's layout |

`app.js` exposes its module-level client as `window.liveVoice` so a headless
check (or you, in devtools) can inspect `dc.readyState`, `pc.connectionState`
and `running` without a build step, and the narration helpers as
`window.liveVoiceTest`. Nothing in the app reads either back.

The gate in `server.mjs` (`gate()`, `TOKEN`, `readJsonBody`) is not porting
decoration: any handler that can reach the agent needs it in front of it.

Recreating `public/index.html` from a React panel means replacing three DOM
helpers, not rewriting logic.

If you port to React, keep `server.mjs` **verbatim** (it becomes an Express
router or a Hono app with the same six handlers) and re-implement only the
DOM-touching top and bottom of `app.js`.

Natural shape in React:

- `useVoiceSession()` — owns the peer connection, the data channel and the
  inbound event dispatch. Replaces `start` / `stop` / `teardownTransport`.
- `useDelegationBridge(sessionId)` — owns the transcript store, the job queue
  and the outbound appends. Replaces `handleDelegation` / `runJob` / the
  `/api/stream` `EventSource`.
- `useBrainStream(sessionId)` — the `EventSource`, exposed as state instead of
  transcript DOM nodes.
- A `<Transcript />` presentational component and a `<Config />` form bound to
  the same `localStorage` key shape.

## 2. Protocol facts that are easy to get wrong

These were verified against the live server; do not re-derive them casually.

### Minting

- `POST http://127.0.0.1:49374/api/experimental/voice/session`
- HTTP Basic, username literally `opencode`, password from `service.json`.
  The file's shape is inspected at runtime (`{ "password": "…" }` here) rather
  than assumed.
- Body: `{ model, transport: { type: "webrtc", sdp }, session }`.
  `model` must be `gpt-live` or start with `gpt-live-`.
- The `session` object is forwarded to OpenAI with the model overridden, so
  **delegation is set by us, in that object**: `{ delegation: { type: "client" } }`.
- Response: `{ data: { transport: { type: "webrtc", sdp } } }`.
- Errors are `{ _tag, message }` (observed live: `{"_tag":"SessionNotFoundError",
  "sessionID":"ses_…","message":"Session not found: …"}`). Some also carry
  `kind`; do not rely on it being present. HTTP 400 or 401. A body of `{}`
  returns `Missing key at ["model"]` — useful as a liveness/auth probe, since
  a 401 means the credential is wrong and a 400 means it worked.

### Creating a session

- `POST /api/session` accepts `{ id?, parentID?, title?, agent?, model?,
  location?, metadata?, permissions? }` and **rejects unknown keys**
  (`additionalProperties: false`), so guessing a field name fails loudly.
- The working directory is `location: { directory: "/absolute/path" }`
  (`Location.PublicRef`). Without it the daemon roots the session in `$HOME` —
  which is how an app-created agent ends up with no project context.
- `POST /api/session/{id}/move` with `{ directory }` moves an existing session.
  `GET /api/session` takes a `?directory=` filter (query params do **not** set
  the location on create).
- `POST /api/session/{id}/interrupt` (optional `?resume=`) is the only way to
  stop a running job. Response: `{ interrupted: boolean }`.

### The session

- Data channel name is exactly `oai-events`. Anything else is silently ignored.
- `session.delegation.created` carries `{ offset_ms, delegation: { id, type } }`
  where `type` is `"delegation"`. There is **no `target` field** and **no task
  text**. Reconstructing the task from accumulated `session.input_transcript.delta`
  is mandatory, not optional.
  (The `{ type: "client" }` you may remember is what *we* put in the mint
  payload to ask for client-side delegation. The event that comes back says
  `"delegation"`. Do not compare them.)

- Transcripts are **deltas only**. There is no final transcript event. You own
  turn segmentation.
- `session.started` carries `expires_at`. `session.closed` carries `reason` ∈
  `close_requested | expired | content | remote_hangup | connection_lost`.
- There is **no delegation cancel, no supersede, and no documented timeout**.
  Anything that claims to cancel is inventing behaviour.

### Outbound

```
{ type: "session.thinking.append",    delegation_id, content: "plain string" }
{ type: "session.commentary.append",  delegation_id, content: "plain string" }
{ type: "session.instructions.append", delegation_id, content: "plain string" }
```

- `content` is a **plain string**, not an object. Max 500 tokens per append.
- `thinking.append` is silent. Send it *immediately* on delegation or the model
  auto-acknowledges with "okay, on it" — which is exactly the filler you do not
  want.
  **Correction from live testing: it does not reliably suppress that
  acknowledgement.** Across six real runs the model still said "On it.",
  "Checking that.", "Sure, I'm checking that now." The append was on the wire
  with the right delegation id each time. Treat `thinking.append` as context,
  not as a mute button, and do not build anything that depends on silence.
- `commentary.append` is the only way words reach the user's ears.
- `instructions.append` is the **only** verb that interrupts speech. Treat it
  as a scalpel, not a progress channel.

### The brain

- `POST /api/session/{id}/prompt` with `{ text }` returns immediately.
- `GET /api/event` is one SSE feed for **every** session on the server. Filter
  by `data.sessionID`. Frames are `data: {json}\n\n` — no `event:`, no `id:`,
  plus `: heartbeat` comments.
- `session.text.delta` is ephemeral; `session.text.ended` carries the
  authoritative full text for that assistant message.

#### One prompt, one execution

Verified by capturing raw event order for a single prompted session:

```
session.inbox.enqueued
session.execution.started        <- the prompt begins
  session.step.started
  session.tool.input.started -> ...called -> ...success
  session.step.ended             (finish: "tool-calls")
  session.step.started
  session.text.started -> .delta* -> .ended
  session.step.ended             (finish: "stop")
session.execution.succeeded      <- the prompt is finished
```

So the end of a turn is `session.execution.succeeded|failed|interrupted`, and
nothing else.

**This was the bug that cost the most time.** The first implementation ended
the browser's job on `session.step.ended`. A prompt that calls a tool ends a
step after every tool call, so the job closed on an empty step, the stream was
torn down, and the real answer arrived with nobody listening. The user heard
nothing. Do not use `step.ended` for anything but display.

Two more consequences worth keeping:

- **Guard against a backlog.** If you post a prompt into a session that already
  has queued work, `execution.succeeded` from the *previous* run can arrive
  right after your POST. Track `awaitingStart` (set on prompt, cleared on
  `execution.started`) and ignore completions until you have seen your own
  start. Without this, a busy session ends your turn two seconds in.
- **Keep a quiescence fallback** for the case where you never see an execution
  event at all — a late attach, or a server restart mid-job. Only fire it when
  you have not seen `execution.started`, and make the window generous (8s).

#### Short answers still have to be spoken

Do not gate the *final* answer on a minimum length. A `min chars to speak`
rule is right for progress fragments and catastrophic for answers: "main",
"4", "green kite" are all real answers the voice model needs. This was a live
bug — every short answer was silently dropped.

## 3. The three seams

Everything reusable sits on exactly three seams. Port them as units.

### Seam A — transport minting

`server.mjs` → `handleVoiceSession`, plus `loadCredentials` / `authHeader`.

Contract: `{sdp, sessionConfig} → {sdp}`. It is the only place the credential
is touched. Keep it server-side in React too. A browser must never hold the
password, so this cannot become a client-side call no matter how tempting.

Two policy decisions baked in here, both deliberate:

- `delegation: { type: "client" }` is **forced**, not defaulted from the
  client payload. A caller that forgets it would silently get an
  auto-acknowledging session.
- Upstream validation errors are passed through with their original status, so
  a wrong credential is visible as a 401 rather than a generic 502.

### Seam B — delegation bridge

`app.js` → `recordInputDelta`, `reconstructTask`, `handleDelegation`,
`runJob`, `openJobStream`, `finishJob`.

Contract: one delegation in, one job out; job emits `thinking`, optional
progress `commentary`, and a final chunked `commentary`.

Decisions worth preserving:

- **Sequential job queue.** Not concurrency with suppression. Concurrency
  means two `/api/stream` subscriptions against one session, which double-counts
  `turn_end`. A queue is honest and simple.
- **Subscribe before prompting.** Otherwise a fast answer lands between
  `POST /api/prompt` and the `EventSource` connecting.
- **Evidence in the UI too.** Every spoken chunk is also written to the
  transcript pane, so a wrong paraphrase is diagnosable.
- **The session id is resolved when the job starts**, not when it was
  delegated: a queued job must follow the config the user has by then.


### Seam C — narration policy

`app.js` → `LIMITS`, `clampForAppend`, `chunkByBytes`, `flattenForSpeech`,
`progressFragment`, `maybeSpeakProgress`, `speakAnswer`.

Contract: how much gets said, how often, and in what shape.

| Knob | Value | Why |
|---|---|---|
| `THINKING_EVERY_MS` | 4000 | frequent enough to feel alive, silent so it cannot collide with speech — **only fires when the buffer is non-empty** |
| `COMMENTARY_EVERY_MS` | 10000 | spoken progress is expensive attention; 10s is the floor. Progress only: the final answer is never throttled |
| `PROGRESS_MAX_CHARS` | 110 | one fragment, not a status report |
| `MIN_SPOKEN_CHARS` | 12 | progress fragments below this are **not spoken at all** (enforced in `maybeSpeakProgress`); never applied to final answers |
| `CHUNK_BYTES` | 400 | byte ceiling for a commentary chunk; byte-aware so multibyte text is not split |
| `APPEND_TOKEN_BUDGET` | 420 | the real limit. A token is ~4 ASCII chars but ~1 CJK char, so a character count cannot serve both — see `estimateTokens`/`charCost` |
| `ANSWER_PACE_MS` | 120 | answers are appended in order; without pacing three chunks land in the same millisecond and are read as one garbled block |
| `ANSWER_PREFIX_WINDOW_MS` | 10000 | a progress fragment that is a prefix of the answer, said this recently, is not repeated |
| `DEDUPE_WINDOW_MS` | 5000 | two identical delegations inside this window are one request |
| `MAX_TASK_CHARS` | 8000 | outbound task cap; longer is truncated with a visible note |
| `TURN_GAP_MS` | 700 | speaker-turn boundary, since the protocol gives none |

Two limits, not one. `APPEND_TOKEN_BUDGET` is what the protocol enforces (500
tokens); `CHUNK_BYTES` is what keeps a single append comfortably readable.
Applying a character count where a token count belongs is what let a
1400-character CJK append through and get it rejected upstream.


`flattenForSpeech` is load-bearing, not cosmetic. In a live run the brain
answered with a fenced code block, and the progress fragment read the fence
characters out. Stripping fences, backticks, markdown emphasis, bullets and
links before appending is what keeps the paraphrase clean. Apply it to
progress fragments as well as final answers.

This is the seam to rewrite first for a different product feel. A terse panel
might drop progress commentary entirely and speak only final answers; an
instructional one might raise `COMMENTARY_EVERY_MS` and lengthen
`PROGRESS_MAX_CHARS`. Nothing else in the app needs to change.

## 4. Known sharp edges

- **Turn state is per connection, not per room.** `server.mjs` keys the text
  buffer, the turn-end timer, `awaitingStart` and `sawExecution` on the SSE
  response object. A room-level version was clobbered by a second tab on the
  same session: one tab's prompt reset the other's buffer and stole its
  `turn_end`. If you port this to React, keep the state keyed by subscription.
- **One teardown, called from everywhere.** `teardownTransport()` is idempotent
  and is the single exit for `dc.onclose`, `pc.onconnectionstatechange`
  (failed/disconnected/closed), `pc.oniceconnectionstatechange` (failed),
  `stop()` and `beforeunload`. It stops every mic track *before* closing the
  peer connection: `pc.close()` does not end local tracks, so a teardown that
  only closes the pc leaves the microphone live. `start()` guards on
  `client.running`, so a teardown that forgets to clear it makes Reconnect a
  dead button — that was the bug.
- **Dedupe before you prompt, not after you speak.** `emitTurnEnd` and
  `speakAnswer` dedupe *speech*; they cannot un-send a prompt. The duplicate
  check in `handleDelegation` (same reconstructed task, same in-flight job,
  inside `DEDUPE_WINDOW_MS`) is what stops the second `/api/prompt`.
- **An empty delegation must prompt nothing.** `reconstructTask` may only reuse
  a previous turn if no delegation has already consumed it (`lastDelegatedTask`).
  The old unconditional fallback made an empty delegation re-fire the previous
  request — the worst possible failure, because it looks like the user asked.
- **`MIN_SPOKEN_CHARS` belongs to progress only.** It is enforced in
  `maybeSpeakProgress`. Never gate a final answer: "main", "4" and "green kite"
  are real answers.
- **`finishJob` is called from three paths** (turn end, prompt failure, stream
  error). It is idempotent via `job.finished`; keep that guard. It can hold the
  queue (`{holdQueue: true}`) while an answer burst is still being paced, so two
  delegations' appends never interleave.
- **The question watchdog is the only thing standing between a blocked agent
  and silence.** The protocol has no form event; `GET /api/session/{id}/form` is
  the only way to know. Both the watchdog and the quiescence fallback ask before
  concluding anything, because a false "done" is worse than a slow answer.
- `EventSource` reconnects on its own. The client treats `readyState === CLOSED`
  as terminal and surfaces an error — it does not try to out-reconnect the
  browser. Note that `EventSource` cannot set headers, which is why the SSE
  route accepts the token as a query parameter.
- `waitForIce` exists because the mint endpoint takes one non-trickle SDP offer.
  Without it, `pc.localDescription.sdp` can be sent before candidate gathering
  finishes and the answer fails to connect.
- In React, strict mode double-invokes effects. Both `start` and `stop` must
  stay idempotent (`client.running` guard) or you will mint two voice sessions.
- Do not put the credential in a React context, a state atom, or a devtools
  serialisable store. Leave it in the Node process.
- `window.liveVoiceTest` exposes the narration helpers (and `estimateTokens`)
  so a headless run can prove behaviour that otherwise needs a microphone. It is
  a test seam only; nothing in the app reads it, and it holds no credential.


## 5. What was and was not verified

Verified live, against the real OpenAI endpoint and a real OpenCode agent:

- `service.json` discovery and runtime shape inspection (found
  `~/.config/opencode/service.json` and the dev-checkout copy; both are a single
  `password` key).
- Basic auth against `/api/agent`, `/api/session`, and
  `/api/experimental/voice/session`.
- Payload schema for the mint endpoint, down to OpenAI's SDP validation
  (`Offer did not have an audio media section` for a garbage offer) — proves
  the request shape and the auth are both accepted.
- A **real mint**: `200` with a working answer SDP, `RTCPeerConnection`
  `connected`, `oai-events` data channel `open`, `session.started` received.
- `session.thinking.append` accepted on a live session with
  `{type, delegation_id, content}` and the channel staying open.
- SSE feed shape and the one-prompt lifecycle documented above.
- **The whole loop, end to end, driven by synthesised speech played into a fake
  microphone**: transcript deltas → `session.delegation.created` (with
  `delegation.type === "delegation"`) → task reconstructed from the transcript
  with no task text in the event → `thinking.append` → real shell command
  executed by the agent → `execution.succeeded` → paced `commentary.append`
  chunks carrying the real answer → voice model speaking it.
- **The question deadlock, and its fix.** An agent asked a real question
  (`frm_…`, "Questions — Target branch"), the watchdog found the pending form,
  the page showed the banner with that text, and the interrupt button stopped
  the job. Nothing was claimed "done" while it was blocked.
- **Transcript loss and recovery.** `pc.close()` mid-session ends the mic
  tracks, clears `running`, and the Reconnect button issues a fresh mint.

Defect-level checks live in `/Users/jordanc/dev/opencode-v2-test/tmp/opencode/lv-verify.cjs`
(17 cases: origin gate, reconnect, working directory, dedupe, empty delegation,
progress gating, status transitions, pacing, prefix suppression, token clamp,
protocol errors, health/HEAD/malformed-path).


Not verified, and how you would:

- **A human voice, a real microphone, and a human ear.** The proof above used
  macOS `say` piped through Chrome's
  `--use-file-for-fake-audio-capture`. Accents, interruptions and crosstalk are
  untested.
- **Barge-in.** No test talked over a running job, because the fake audio is a
  fixed file. The code never cancels work, but "the model resumes cleanly after
  being interrupted" is unproven.
- **Long multi-minute jobs.** The longest observed run kept narrating correctly
  for ~110s; nothing tested past that.
- **Paraphrase quality.** We know the model receives the commentary. Whether it
  paraphrases 400-byte chunks gracefully, or reads the first one verbatim, was
  not judged by ear.

Helper scripts used for the live checks (not shipped with the app) live in
`/Users/jordanc/dev/opencode-v2-test/tmp/opencode/lv-*.cjs`.
