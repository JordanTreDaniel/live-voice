# live-voice

A minimal, self-contained live voice MVP. You open a local page, press Start,
speak, and a voice model answers you — but the answers come from a **real
OpenCode agent session** doing real work.

```
        your mic / speakers
                 │
         ┌───────▼────────────┐
         │  gpt-live-1        │   front of house: listens, speaks,
         │  (WebRTC, browser) │   decides when to hand off work
         └───────┬────────────┘
                 │  session.delegation.created   (client delegation)
         ┌───────▼────────────┐
         │  app.js            │   delegation bridge
         │  server.mjs        │   narration policy
         └───────┬────────────┘
                 │  POST /api/session/{id}/prompt, GET /api/event
         ┌───────▼────────────┐
         │  OpenCode session  │   back of house: the actual brain
         └────────────────────┘
```

The voice model never sees the work itself. It hears our summary of it.
Everything you hear is spoken by the voice model — we never synthesise speech.

## Run it

```bash
git clone https://github.com/JordanTreDaniel/live-voice.git
cd live-voice
node server.mjs                 # sessions root in this directory
node server.mjs --dir ~/dev/x   # or root them somewhere explicit
```

Open <http://127.0.0.1:4321>, press **Start**, allow the microphone, talk.

No install step, no build step, no `npm install`. Node 18+ and a running
OpenCode server on `127.0.0.1:49374` is the whole dependency list.

### Prerequisites

1. **OpenCode server on `127.0.0.1:49374`.** Its `service.json` must exist so
   the server can authenticate. Looked for, in order:
   - `$OPENCODE_SERVICE_JSON`
   - `$OPENCODE_CONFIG_DIR/service.json`
   - `$XDG_CONFIG_HOME/opencode/service.json` (default `~/.config/opencode/`)
   - `~/.config/opencode/service.json`
   - the local OpenCode v2 test checkout
2. **A brain session.** Leave *brain session id* empty and press Start — the
   app creates one for you using the selected agent, rooted in the working
   directory shown in the config panel. Or paste an existing `ses_…` id.

### Configuration

The config panel persists to `localStorage` and is read on the next Start:

| Field | Meaning |
|---|---|
| brain session id | the OpenCode session the voice model talks through |
| agent | which agent to use when creating a session (`build`, `general`, `explore`, `plan`, `orchestrator`) |
| working directory | read-only; where new sessions are rooted (server `--dir`) |
| voice | the gpt-live output voice (`marin` by default) |
| front-of-house instructions | what the voice model believes it is |

### Environment overrides

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4321` | page port |
| `HOST` | `127.0.0.1` | bind address |
| `LIVE_VOICE_DIR` | cwd | working directory for created sessions (`--dir` wins) |
| `WATCHDOG_MS` | `15000` | quiet time before the question watchdog polls for a pending form |
| `OPENCODE_BASE_URL` | `http://127.0.0.1:49374` | where the brain lives |
| `VOICE_MODEL` | `gpt-live-1` | must be `gpt-live` or `gpt-live-*` |
| `TURN_IDLE_MS` | `8000` | fallback quiet time before a turn counts as finished (only used when the prompt's own execution events were never seen) |
| `OPENCODE_SERVICE_JSON` | — | explicit path to `service.json` |

## HTTP surface

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | the page (carries the per-boot token in a `<meta>` tag) |
| `GET` | `/api/config` | `{workDir, port, watchdogMs}` — where sessions are rooted |
| `POST` | `/api/voice/session` | `{sdp, sessionConfig}` → `{sdp}`; mints the WebRTC session |
| `POST` | `/api/prompt` | `{sessionId, text}` → forwards into the brain |
| `POST` | `/api/session` | `{agent?, title?, directory?}` → creates a brain session, rooted in `workDir` (used by Start *and* the "new" button) |
| `POST` | `/api/session/{id}/interrupt` | stops a running job (`POST /api/session/{id}/interrupt` upstream) |
| `GET` | `/api/agents` | agent list |
| `GET` | `/api/stream?sessionId=…` | simplified brain stream: `open`, `delta`, `tool`, `turn_end`, `question`, `stalled`, `error` |
| `GET` | `/api/health` | credential found? endpoint answering? — booleans only, never a path, never the password |

The OpenCode password is read once at startup, kept in this process, and used
only to build a Basic auth header. It is never logged, never written to disk,
and never returned by any endpoint.

## Security

This process holds a live credential and forwards whatever it is told into a
real agent that can run shell commands. The threat is not "who can read the
responses"; it is "who can make the agent act". Two independent locks, both in
`gate()` in `server.mjs`:

1. **Host allowlist.** `Host` must be `127.0.0.1`, `localhost`, `[::1]`, or one
   of those with `:PORT`. This kills DNS rebinding: a page at `evil.example`
   that re-resolves to `127.0.0.1` still sends `Host: evil.example` and is
   refused.
2. **Origin/Referer allowlist.** If either header is present it must be exactly
   `http://127.0.0.1:4321` or `http://localhost:4321`. A page on any other
   localhost port is a different origin and is refused. A missing `Origin` is
   accepted, because `curl` does not send one — the token is what covers that
   case.
3. **Per-boot token.** `crypto.randomBytes(24).toString('hex')`, generated at
   startup and injected into the `index.html` we serve. Required as
   `x-live-voice-token` on every non-GET `/api/*` route, and on the SSE stream
   (also accepted as `?token=` because `EventSource` cannot set headers). A page
   on another origin cannot read our HTML, so it cannot learn the token, and the
   token never appears in a log or in the source tree.
4. **JSON-only bodies.** Every JSON route requires
   `Content-Type: application/json` and answers `415` otherwise. Without this a
   cross-origin page can send `text/plain` — a CORS "simple request" with no
   preflight — and have the body parsed as JSON anyway.

Verified: a page served from `http://127.0.0.1:4399` that POSTs
`{"sessionId":…,"text":"pwned"}` at `/api/prompt` is answered `403
origin not allowed`, and a forged `Host: evil.example` request is answered `403
host not allowed`. The real page at `http://127.0.0.1:4321` is unaffected.

What the token is *not*: protection against another local process. Anything
that can open a socket to the port can `GET /` and read the token, just as it
could read `service.json`. It exists to stop a **browser page from another
origin** — which cannot read our HTML — from driving the agent.

Still true: **do not expose this port.** It is a local tool with a local gate.
If you need it off-machine, put it behind an authenticating proxy.


## How a conversation works

1. You speak. The voice model transcribes as `session.input_transcript.delta`.
2. The model decides the request needs real work and emits
   `session.delegation.created`. This carries **no task text** — only a
   delegation id.
3. `app.js` reconstructs the task from the transcript it has been accumulating
   since the last delegation.
4. It sends `session.thinking.append` immediately. That is silent. In practice
   the model often still says a short "on it" before it — it does not fully
   suppress the acknowledgement.
5. It subscribes to `/api/stream` and posts the task into the OpenCode session.
6. While the agent works: a silent `thinking.append` roughly every 4s, **but
   only when there is buffered agent text to send**. A 120-second tool-only run
   sends zero pings, because there is nothing to ping about.
7. Spoken progress is throttled separately: at most one short
   `commentary.append` every ~10s, taken from the first sentence of the agent's
   current message, and only when that fragment is at least
   `MIN_SPOKEN_CHARS` long. Tools alone produce no speech.
8. When the prompt finishes, the answer is sent as `commentary.append`, chunked
   to stay under both 400 bytes and the 500-token append ceiling and paced
   ~120 ms apart. If a spoken progress fragment turned out to be a prefix of the
   final answer and was said in the last 10s, only the remainder is spoken. The
   voice model paraphrases it. That is what you hear.

"The prompt finishes" means `session.execution.succeeded` for a run we started —
**not** `session.step.ended`. A multi-step job ends a step after every tool
call, and treating that as the end of the turn swallows the real answer.

### When the agent asks a question

An agent that wants input calls the `question` tool and blocks on a form. Nobody
can answer a form from the voice UI, and the protocol has no event for it, so
the job would sit in `WORKING` forever and the user would hear silence.

Both the quiescence fallback and a per-session watchdog (`WATCHDOG_MS`, default
15s) therefore ask the brain `GET /api/session/{id}/form` before concluding
anything. If a form is pending, the page shows a banner with the form's own text
("the agent is waiting on you — Questions — Target branch") and a **stop this
job** button that calls `POST /api/session/{id}/interrupt`. It never claims work
is "done" while the agent is blocked.

### Invalid input is not work

An empty, whitespace-only or punctuation-only delegation prompts nothing — it
says "I didn't catch that" instead of re-firing the previous request. An
outbound task longer than 8,000 characters is truncated, with a visible note.


Barge-in never cancels work. If you talk over a running job, the job keeps
running. A second request queues behind the first rather than interrupting it.

Everything spoken is flattened first: code fences, backticks, markdown
emphasis, list bullets and path-shaped links are stripped, so the model is
never handed something that looks like it should be read out character by
character.

## Cost

Roughly **$0.05 per minute** of connected voice, dominated by the gpt-live audio
session. The OpenCode side is normal agent token cost and only runs while you
are actually asking for work. An idle connected session still costs the audio
rate, so press **Stop** when you are done.

## Known limits

- **Turn segmentation is heuristic.** The protocol sends transcript *deltas*
  with no "final" event, so the user-turn boundary is a ~700 ms gap in
  timestamps. End-of-turn on the brain side is exact
  (`session.execution.succeeded`), with quiescence only as a fallback.
- **One brain session, one job at a time.** Concurrent delegations queue; a
  duplicate delegation inside 5s of an identical in-flight job is dropped. The
  protocol offers no cancel or supersede, so the only way out of a wedged job is
  the interrupt endpoint the question banner calls.
- **A busy brain session makes the first job slower**, not wrong: prompts
  queue inside OpenCode too. The bridge ignores execution events that belong to
  a run it did not start, so a backlog cannot end your turn early.
- **The agent's intermediate text can be spoken.** A multi-step job may emit
  text between tool calls; the throttled progress fragment narrates it.
  Repeated identical text is de-duplicated.
- **Two tabs on one session each keep their own turn state.** The buffer, the
  turn-end timer and the backlog guard are per connection, so one tab prompting
  another tab's session does not steal your answer.
- **Not a network service.** It binds to `127.0.0.1` and is gated by a Host /
  Origin allowlist plus a per-boot token (see **Security**). That gate is for
  local correctness, not for exposure — do not put this port on a network.
- **Browsers require HTTPS or localhost for `getUserMedia`.** `127.0.0.1` is
  fine; a LAN IP is not.
- **The remote audio element may need a gesture** on some browsers. Pressing
  Start is usually enough.
