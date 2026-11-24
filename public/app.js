/**
 * live-voice — browser client
 *
 * Front of house: OpenAI gpt-live-1 over WebRTC, in "client delegation" mode.
 * It listens and speaks; when it wants real work done it hands off to us.
 * Back of house: a real OpenCode session. We prompt it, stream its output,
 * and feed everything the user should HEAR back through commentary.append.
 *
 * We never synthesise speech ourselves. Every audible word comes from the
 * voice model paraphrasing something we appended.
 */

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

/** Must equal `gpt-live` or start with `gpt-live-`. */
const VOICE_MODEL = 'gpt-live-1';

/** The data channel name is fixed by the protocol. Anything else is ignored. */
const DATA_CHANNEL = 'oai-events';

/** Events the voice model sends us. */
const INBOUND = {
  // carries expires_at; the session is live from here
  STARTED: 'session.started',
  // carries reason: close_requested | expired | content | remote_hangup | connection_lost
  CLOSED: 'session.closed',
  // { type, offset_ms, delegation: { id, type, target } } — NO task text inside
  DELEGATION_CREATED: 'session.delegation.created',
  // { delta, start_ms, end_ms } — deltas only, there is no "final" event
  INPUT_TRANSCRIPT: 'session.input_transcript.delta',
  // { delta, start_ms, end_ms } — what the voice model actually said
  OUTPUT_TRANSCRIPT: 'session.output_transcript.delta',
};

/** Verbs we send back. `content` is a plain string; `delegation_id` is required. */
const OUTBOUND = {
  // silent context — not spoken. Send immediately so the model does not
  // auto-acknowledge with "ok, on it".
  THINKING: 'session.thinking.append',
  // spoken, paraphrased by the model. This is how answers reach the ears.
  COMMENTARY: 'session.commentary.append',
  // the only verb that interrupts speech. Use sparingly.
  INSTRUCTIONS: 'session.instructions.append',
};

/** Hard protocol limits and our own pacing. */
const LIMITS = {
  APPEND_TOKENS: 500, // per append, protocol maximum
  // Budget we actually spend. A token is ~4 ASCII chars but ~1 CJK char, so a
  // single character count cannot serve both. See estimateTokens().
  APPEND_TOKEN_BUDGET: 420,
  CHUNK_BYTES: 400, // commentary chunk size ceiling (bytes)
  THINKING_EVERY_MS: 4000, // silent progress ping
  COMMENTARY_EVERY_MS: 10000, // spoken progress, throttled hard
  PROGRESS_MAX_CHARS: 110, // one short spoken fragment
  TURN_GAP_MS: 700, // input-transcript gap that starts a new speaker turn
  MIN_SPOKEN_CHARS: 12, // progress fragments below this are never spoken
  ICE_TIMEOUT_MS: 4000,
  // Answers are appended in order; without pacing they arrive in the same
  // millisecond and the model reads them as one garbled block.
  ANSWER_PACE_MS: 120,
  // If a spoken progress fragment is a prefix of the final answer and we said
  // it this recently, say only the remainder instead of repeating it.
  ANSWER_PREFIX_WINDOW_MS: 10000,
  // Two identical delegations this close together are one request.
  DEDUPE_WINDOW_MS: 5000,
  // Outbound task cap. The server accepts far more; the brain does not want it.
  MAX_TASK_CHARS: 8000,
};

/** The per-boot token, injected into this page by server.mjs. */
const TOKEN = (() => {
  const meta = document.querySelector('meta[name="live-voice-token"]');
  return meta ? meta.content : '';
})();

const DEFAULT_INSTRUCTIONS = [
  'You are the voice of a coding agent.',
  'Speak briefly and conversationally — one or two sentences at a time.',
  'When someone asks for work, delegate it rather than guessing at the answer.',
  'Never read out file paths, code, identifiers or long numbers; summarise them instead.',
  'While work is running, narrate progress in short fragments.',
  'Never invent results. If you do not know, say so.',
].join(' ');

const STORAGE_KEY = 'live-voice/config/v1';

// ---------------------------------------------------------------------------
// Small DOM helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

const el = {
  status: $('status'),
  start: $('start'),
  stop: $('stop'),
  error: $('error'),
  log: $('log'),
  empty: $('empty'),
  clear: $('clear'),
  mark: document.querySelector('.mark'),
  remote: $('remote'),
  saved: $('saved'),
  config: $('config'),
  sessionId: $('sessionId'),
  agent: $('agent'),
  voice: $('voice'),
  instructions: $('instructions'),
  newSession: $('newSession'),
  workDir: $('workDir'),
  question: $('question'),
  questionText: $('questionText'),
  interrupt: $('interrupt'),
};

function setStatus(state, label) {
  el.status.dataset.state = state;
  el.status.textContent = label || state;
  el.mark.dataset.live = String(state === 'listening' || state === 'delegating' || state === 'working');
}

function showError(message) {
  if (!message) {
    el.error.hidden = true;
    el.error.textContent = '';
    return;
  }
  el.error.hidden = false;
  el.error.textContent = message;
}

function addEntry(kind, who, text) {
  el.empty.hidden = true;
  const li = document.createElement('li');
  li.className = `entry entry--${kind}`;
  const whoEl = document.createElement('span');
  whoEl.className = 'entry__who';
  whoEl.textContent = who;
  const textEl = document.createElement('span');
  textEl.className = 'entry__text';
  textEl.textContent = text;
  if (kind === 'marker') {
    li.append(textEl);
  } else {
    li.append(whoEl, textEl);
  }
  el.log.append(li);
  el.log.scrollTop = el.log.scrollHeight;
  return { li, textEl };
}

function addMarker(text) {
  return addEntry('marker', '', text);
}

function scrollLog() {
  el.log.scrollTop = el.log.scrollHeight;
}

// ---------------------------------------------------------------------------
// Config persistence
// ---------------------------------------------------------------------------

function readConfig() {
  return {
    sessionId: el.sessionId.value.trim(),
    agent: el.agent.value,
    voice: el.voice.value || 'marin',
    instructions: el.instructions.value.trim() || DEFAULT_INSTRUCTIONS,
  };
}

function applyConfig(config) {
  el.sessionId.value = config.sessionId || '';
  if (config.agent) el.agent.value = config.agent;
  el.voice.value = config.voice || 'marin';
  el.instructions.value = config.instructions || DEFAULT_INSTRUCTIONS;
}

function saveConfig() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(readConfig()));
    el.saved.hidden = false;
    setTimeout(() => {
      el.saved.hidden = true;
    }, 1200);
  } catch {
    /* storage may be unavailable; not fatal */
  }
}

function loadConfig() {
  let stored = null;
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
  } catch {
    stored = null;
  }
  applyConfig({
    sessionId: (stored && stored.sessionId) || '',
    agent: (stored && stored.agent) || 'build',
    voice: (stored && stored.voice) || 'marin',
    instructions: (stored && stored.instructions) || DEFAULT_INSTRUCTIONS,
  });
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/** Byte-aware chunker: never split a multi-byte character. */
function chunkByBytes(text, maxBytes) {
  const encoder = new TextEncoder();
  const chunks = [];
  let current = '';
  let size = 0;
  for (const ch of text) {
    const bytes = encoder.encode(ch).length;
    if (size + bytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = '';
      size = 0;
    }
    current += ch;
    size += bytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Per-character token cost, deliberately pessimistic so we never sail past the
 * protocol's 500-token ceiling:
 *   ASCII          ~4 chars per token
 *   other scripts  ~1 char per token (CJK, Cyrillic, accented Latin)
 *   astral (emoji) ~2.5 tokens per character
 * Counting UTF-16 units instead of code points is what let an emoji append
 * through at double the real character count.
 */
function charCost(ch) {
  const code = ch.codePointAt(0);
  if (code < 128) return 0.26;
  if (code > 0xffff) return 2.5;
  return 1.35;
}

/**
 * Token estimate good enough to stay under a 500-token append. Counting
 * characters alone is what let a 1400-character CJK append through and get
 * rejected upstream.
 */
function estimateTokens(text) {
  let tokens = 0;
  for (const ch of String(text || '')) tokens += charCost(ch);
  return tokens;
}

/**
 * Clamp one append to the token budget, counting characters honestly.
 * Iterates code points, so an emoji counts once, not twice.
 */
function clampForAppend(text, budgetTokens = LIMITS.APPEND_TOKEN_BUDGET) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  if (estimateTokens(trimmed) <= budgetTokens) return trimmed;

  let acc = '';
  let tokens = 0;
  for (const ch of trimmed) {
    const cost = charCost(ch);
    if (tokens + cost > budgetTokens) break;
    acc += ch;
    tokens += cost;
  }
  return `${acc.trimEnd()}…`;
}

/**
 * Split an answer into append-sized chunks that respect BOTH the byte ceiling
 * and the token budget, so a long or non-ASCII answer cannot be rejected.
 */
function splitForAppend(text) {
  const byBytes = chunkByBytes(String(text || ''), LIMITS.CHUNK_BYTES);
  const out = [];
  for (const piece of byBytes) {
    if (estimateTokens(piece) <= LIMITS.APPEND_TOKEN_BUDGET) {
      out.push(piece);
      continue;
    }
    let acc = '';
    let tokens = 0;
    for (const ch of piece) {
      const cost = charCost(ch);
      if (tokens + cost > LIMITS.APPEND_TOKEN_BUDGET && acc) {
        out.push(acc);
        acc = '';
        tokens = 0;
      }
      acc += ch;
      tokens += cost;
    }
    if (acc) out.push(acc);
  }
  return out;
}

/** First sentence, shortened — a spoken progress fragment, not a read-out. */
function progressFragment(text) {
  const flat = flattenForSpeech(text);
  if (!flat) return '';
  const firstStop = flat.search(/[.!?]\s/);
  let fragment = firstStop > 20 ? flat.slice(0, firstStop + 1) : flat;
  if (fragment.length > LIMITS.PROGRESS_MAX_CHARS) {
    fragment = fragment.slice(0, LIMITS.PROGRESS_MAX_CHARS).replace(/[,;:\s]+\S*$/, '') + '…';
  }
  return fragment;
}

// ---------------------------------------------------------------------------
// The client — one module-level instance, idempotent start/stop
// ---------------------------------------------------------------------------

const client = {
  pc: null,
  dc: null,
  mic: null,
  running: false,
  speaking: false,
  delegationSeq: 0,

  // Speaker-turn segmentation. The protocol gives us deltas only, so we own
  // the boundaries: a gap in the timestamps starts a new turn.
  inputTurns: [],
  delegatedUpTo: 0,
  lastNonTrivialTurn: '',
  lastDelegatedTask: '',

  // Jobs run one at a time. Barge-in does NOT cancel anything — a new
  // delegation queues behind the running one.
  activeJob: null,
  queuedJobs: [],
};

/** Headers for everything that writes, plus the SSE stream's query token. */
function apiHeaders(extra = {}) {
  const headers = { ...extra };
  if (TOKEN) headers['x-live-voice-token'] = TOKEN;
  return headers;
}

function apiFetch(url, options = {}) {
  return fetch(url, { ...options, headers: apiHeaders(options.headers || {}) });
}

function sendEvent(type, delegationId, content) {
  if (!client.dc || client.dc.readyState !== 'open') return false;
  const payload = { type, delegation_id: delegationId, content };
  try {
    client.dc.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function buildSessionConfig() {
  const config = readConfig();
  return {
    instructions: config.instructions,
    audio: { output: { voice: config.voice } },
    // We always take the work ourselves; that is the whole design.
    delegation: { type: 'client' },
  };
}

// ---------------------------------------------------------------------------
// Input transcript bookkeeping
// ---------------------------------------------------------------------------

function recordInputDelta(delta, startMs, endMs) {
  const text = String(delta || '');
  if (!text) return;

  const current = client.inputTurns[client.inputTurns.length - 1];
  const gap = current && typeof startMs === 'number' && typeof current.endMs === 'number'
    ? startMs - current.endMs
    : Number.POSITIVE_INFINITY;

  if (!current || gap > LIMITS.TURN_GAP_MS) {
    client.inputTurns.push({ text, startMs, endMs });
    if (current && current.text.trim().length >= 3) {
      client.lastNonTrivialTurn = current.text.trim();
    }
  } else {
    current.text += text;
    if (typeof endMs === 'number') current.endMs = endMs;
  }
}

/**
 * True when a "task" carries no words at all — empty, whitespace, or only
 * punctuation/symbols. Such a delegation must never reach the brain: an empty
 * prompt is either a duplicate or the fallback "Continue.".
 */
function isMeaningfulTask(text) {
  const stripped = String(text || '')
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]/gu, '');
  return stripped.length > 0;
}

/**
 * Everything said since the previous delegation.
 *
 * There is deliberately NO fall-through to "whatever was said last time": that
 * is what made an empty delegation re-fire the previous request. A turn may be
 * reused only if no delegation has already consumed it.
 */
function reconstructTask() {
  const pending = client.inputTurns.slice(client.delegatedUpTo);
  let task = pending
    .map((turn) => turn.text.trim())
    .filter(Boolean)
    .join(' ')
    .trim();

  if (!task) {
    const last = client.inputTurns[client.inputTurns.length - 1];
    const candidate = last && last.text.trim().length >= 3 ? last.text.trim() : client.lastNonTrivialTurn;
    if (candidate && candidate !== client.lastDelegatedTask) task = candidate;
  }

  client.delegatedUpTo = client.inputTurns.length;
  task = task.trim().replace(/\s+/g, ' ');

  if (!isMeaningfulTask(task)) return '';
  client.lastDelegatedTask = task;
  return task;
}

// ---------------------------------------------------------------------------
// Delegation: run one job
// ---------------------------------------------------------------------------

function handleDelegation(message) {
  const delegation = message.delegation || {};
  const delegationId = delegation.id;
  if (!delegationId) return;

  const task = reconstructTask();

  // D9: nothing intelligible was said. Never prompt. Say so to the user and
  // give the model something harmless to say back.
  if (!task) {
    addMarker("delegation with no speech behind it — didn't catch that");
    sendEvent(OUTBOUND.COMMENTARY, delegationId, "Sorry, I didn't catch that. Could you say it again?");
    showNotice("I didn't catch that.");
    setStatus('listening', 'listening');
    return;
  }

  // D4: dedupe at the source. The model sometimes fires the same delegation
  // twice in quick succession; the post-hoc guards only stopped the *speech*,
  // not the second prompt.
  const inFlight = client.activeJob || client.queuedJobs[client.queuedJobs.length - 1];
  if (
    inFlight &&
    !inFlight.finished &&
    inFlight.task === task &&
    Date.now() - inFlight.createdAt < LIMITS.DEDUPE_WINDOW_MS
  ) {
    addMarker(`ignored a duplicate delegation (${task.slice(0, 60)})`);
    return;
  }

  client.delegationSeq += 1;

  const job = {
    id: delegationId,
    seq: client.delegationSeq,
    task,
    // Resolved when the job actually starts, not when it was delegated: a
    // queued job must follow the config the user has by then.
    sessionId: readConfig().sessionId,
    createdAt: Date.now(),
    stream: null,
    buffer: '',
    lastThinkingAt: 0,
    lastCommentaryAt: 0,
    lastSpokenText: '',
    lastSpokenAt: 0,
    finished: false,
    timers: [],
  };

  addMarker(`delegated #${job.seq} — ${job.task.slice(0, 90)}`);

  // Silence the automatic "okay, working on it" acknowledgement immediately.
  sendEvent(OUTBOUND.THINKING, delegationId, clampForAppend(job.task));

  if (!job.sessionId) {
    pushError('No brain session id. Set one in the config panel, then reconnect.');
    return;
  }

  client.queuedJobs.push(job);
  drainQueue();
}

function drainQueue() {
  if (!client.running) return;
  if (client.activeJob || client.queuedJobs.length === 0) return;
  // Never start the next job while an answer burst is still being spoken: the
  // chunks belong to a delegation and must not interleave with another one.
  if (client.speaking) return;
  client.activeJob = client.queuedJobs.shift();
  runJob(client.activeJob);
}

/** Trim an over-long task and say so, rather than forwarding it verbatim. */
function capTask(job) {
  if (job.task.length <= LIMITS.MAX_TASK_CHARS) return job.task;
  const kept = job.task.slice(0, LIMITS.MAX_TASK_CHARS);
  addMarker(`task truncated to ${LIMITS.MAX_TASK_CHARS} characters (was ${job.task.length})`);
  showNotice(`That was long, so I only passed the first ${LIMITS.MAX_TASK_CHARS} characters.`);
  return kept;
}

async function runJob(job) {
  // Follow the config as it is when the work actually starts.
  job.sessionId = readConfig().sessionId || job.sessionId;
  if (!job.sessionId) {
    pushError('No brain session id. Set one in the config panel.');
    finishJob(job);
    return;
  }
  setStatus('delegating', 'delegating');
  addMarker(`working in ${job.sessionId}`);

  // Subscribe before prompting so a fast answer cannot slip past us.
  openJobStream(job);
  await postPrompt(job);

  // Silent progress pings — cheap, cannot talk over the model.
  const thinkingTimer = setInterval(() => {
    if (job.finished) return;
    const now = Date.now();
    if (now - job.lastThinkingAt < LIMITS.THINKING_EVERY_MS) return;
    job.lastThinkingAt = now;
    if (!job.buffer.trim()) return;
    sendEvent(OUTBOUND.THINKING, job.id, clampForAppend(tail(job.buffer, 4000)));
  }, 1000);
  job.timers.push(thinkingTimer);
}

function tail(text, maxChars) {
  const trimmed = String(text || '').trim();
  return trimmed.length <= maxChars ? trimmed : trimmed.slice(trimmed.length - maxChars);
}

async function postPrompt(job) {
  try {
    const res = await apiFetch('/api/prompt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: job.sessionId, text: capTask(job) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      pushError(`prompt rejected (${res.status}): ${data.error || data.message || 'unknown error'}`);
      finishJob(job);
      return;
    }
    setStatus('working', 'working');
  } catch (err) {
    pushError(`could not reach the local server: ${err.message}`);
    finishJob(job);
  }
}

function openJobStream(job) {
  const url = `/api/stream?sessionId=${encodeURIComponent(job.sessionId)}${
    TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : ''
  }`;
  const source = new EventSource(url);
  job.stream = source;

  source.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (job.finished) return;

    switch (message.type) {
      case 'open':
        return;

      case 'delta': {
        job.buffer += message.delta || '';
        renderLiveAgentText(job, message.delta || '');
        maybeSpeakProgress(job);
        return;
      }

      case 'tool': {
        addEntry('tool', 'tool', message.label || 'working');
        maybeSpeakProgress(job);
        return;
      }

      case 'turn_end': {
        if (message.interrupted && job) job.interrupted = true;
        const text = String(message.text || '').trim() || job.buffer.trim();
        speakAnswer(job, text);
        return;
      }

      case 'question': {
        // The brain is blocked on a form nobody can see. Say so, and offer a
        // way out instead of letting the job hang in silence.
        showQuestion(job, message);
        return;
      }

      case 'stalled': {
        addMarker(message.message || 'the brain has gone quiet');
        return;
      }

      case 'error': {
        pushError(`brain: ${message.message || 'unknown error'}`);
        return;
      }

      default:
        return;
    }
  };

  source.onerror = () => {
    if (job.finished) return;
    // EventSource retries on its own; surface it once, quietly.
    if (job.stream === source && source.readyState === EventSource.CLOSED) {
      pushError('lost the stream from the local server. The job may still be running.');
      finishJob(job);
    }
  };
}

/** Show the agent's text growing in the transcript pane. */
const liveEntries = new WeakMap();

function renderLiveAgentText(job, delta) {
  let entry = liveEntries.get(job);
  if (!entry) {
    entry = addEntry('agent', 'agent', '');
    liveEntries.set(job, entry);
  }
  entry.textEl.textContent += delta;
  scrollLog();
}

function maybeSpeakProgress(job) {
  const now = Date.now();
  if (now - job.lastCommentaryAt < LIMITS.COMMENTARY_EVERY_MS) return;
  const fragment = progressFragment(job.buffer);
  // D7: a fragment below MIN_SPOKEN_CHARS is not worth speaking. This is the
  // only place the minimum is applied — never to a final answer.
  if (!fragment || fragment.length < LIMITS.MIN_SPOKEN_CHARS) return;
  if (fragment === job.lastSpokenText) return;
  job.lastCommentaryAt = now;
  job.lastSpokenText = fragment;
  job.lastSpokenAt = now;
  sendEvent(OUTBOUND.COMMENTARY, job.id, clampForAppend(fragment));
}

/**
 * Strip the shapes that make a model read something out verbatim — code
 * fences, inline code ticks, markdown emphasis, path-looking tokens. The voice
 * model paraphrases what it hears, so cleaner input means a cleaner answer.
 */
function flattenForSpeech(text) {
  return String(text || '')
    .replace(/```[a-zA-Z0-9]*\n?/g, ' ')
    .replace(/`+/g, '')
    .replace(/\*\*|__/g, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function speakAnswer(job, text) {
  const clean = flattenForSpeech(text);
  const spokenFragment = job.lastSpokenText;
  const fragmentAge = job.lastSpokenAt ? Date.now() - job.lastSpokenAt : Number.POSITIVE_INFINITY;

  // Stop the timers and close the stream now, but hold the queue until the
  // answer burst has been spoken — two delegations must not interleave.
  finishJob(job, { holdQueue: true });

  if (!clean) {
    // A job that only ran tools produces no final text. Say something neutral
    // so the user is not left in silence — but never invent a result, and never
    // claim work finished when the user stopped it.
    if (job.interrupted) {
      addMarker('job stopped — nothing to report');
      setStatus('listening', 'listening');
    } else {
      sendEvent(OUTBOUND.COMMENTARY, job.id, 'That is done.');
      addEntry('agent', 'spoken', 'That is done.');
      setStatus('listening', 'listening');
    }
    client.speaking = false;
    drainQueue();
    return;
  }

  let toSpeak = clean;
  // D8: the progress fragment was often a literal prefix of the answer, so it
  // was heard twice. Say only the part that has not been said yet.
  if (
    spokenFragment &&
    fragmentAge < LIMITS.ANSWER_PREFIX_WINDOW_MS &&
    clean.startsWith(spokenFragment) &&
    spokenFragment.length < clean.length
  ) {
    toSpeak = clean.slice(spokenFragment.length).replace(/^[\s,.;:—-]+/, '');
  } else if (clean === spokenFragment && fragmentAge < LIMITS.ANSWER_PREFIX_WINDOW_MS) {
    // Already spoken in full as progress. Do not repeat it.
    toSpeak = '';
  }

  if (clean === job.lastSpokenText && fragmentAge < LIMITS.ANSWER_PREFIX_WINDOW_MS) toSpeak = '';

  // D5: the status transition is NOT conditional on anything above. A job that
  // finished must never leave the UI in "working".
  setStatus('listening', 'listening');

  if (!toSpeak) {
    addEntry('agent', 'spoken', `(already said) ${clean}`);
    client.speaking = false;
    drainQueue();
    return;
  }

  const chunks = splitForAppend(toSpeak);
  addEntry('agent', 'spoken', toSpeak);

  client.speaking = true;
  const pace = () => {
    let i = 0;
    const step = () => {
      if (i >= chunks.length) {
        client.speaking = false;
        drainQueue();
        return;
      }
      sendEvent(OUTBOUND.COMMENTARY, job.id, chunks[i]);
      i += 1;
      if (i < chunks.length) setTimeout(step, LIMITS.ANSWER_PACE_MS);
      else {
        client.speaking = false;
        drainQueue();
      }
    };
    step();
  };
  pace();
}

function finishJob(job, { holdQueue = false } = {}) {
  if (!job || job.finished) return;
  job.finished = true;
  for (const timer of job.timers) clearInterval(timer);
  job.timers = [];
  if (job.stream) {
    job.stream.close();
    job.stream = null;
  }
  if (client.activeJob === job) client.activeJob = null;
  if (!holdQueue && !client.speaking) drainQueue();
}

function pushError(message) {
  showError(message);
  addEntry('error', 'error', message);
  setStatus('error', 'error');
}

/** A quiet, non-error notice in the transcript. */
function showNotice(message) {
  if (!message) return;
  addMarker(message);
}

// ---------------------------------------------------------------------------
// "The agent is waiting on a question" banner
// ---------------------------------------------------------------------------

let questionJob = null;

function showQuestion(job, message) {
  questionJob = job;
  const text = String(message.text || 'the agent is waiting on a question');
  addMarker(`the agent is waiting on a question — ${text}`);
  addEntry('error', 'blocked', text);
  setStatus('blocked', 'waiting on you');
  el.questionText.textContent = text;
  el.question.hidden = false;
}

function hideQuestion() {
  questionJob = null;
  el.question.hidden = true;
  el.questionText.textContent = '';
}

async function interruptJob() {
  const job = questionJob || client.activeJob;
  if (!job) {
    hideQuestion();
    return;
  }
  // Mark it before the POST: the server emits its turn_end inside the interrupt
  // handler, so the frame can arrive before this fetch resolves.
  job.interrupted = true;
  const sessionId = job.sessionId;
  el.interrupt.disabled = true;
  try {
    const res = await apiFetch(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    addMarker(`interrupted ${sessionId}`);
    finishJob(job);
    setStatus('listening', 'listening');
  } catch (err) {
    pushError(`could not interrupt: ${err.message}`);
  } finally {
    el.interrupt.disabled = false;
    hideQuestion();
  }
}

// ---------------------------------------------------------------------------
// Voice transport
// ---------------------------------------------------------------------------

function handleVoiceEvent(message) {
  const type = message && message.type;
  if (!type) return;

  switch (type) {
    case INBOUND.STARTED: {
      setStatus('listening', 'listening');
      addMarker('voice session live');
      return;
    }
    case INBOUND.CLOSED: {
      const reason = message.reason || 'closed';
      addMarker(`voice session ended (${reason})`);
      stop({ keepRecoverable: true });
      el.start.textContent = 'Restart';
      return;
    }
    case INBOUND.DELEGATION_CREATED: {
      handleDelegation(message);
      return;
    }
    case INBOUND.INPUT_TRANSCRIPT: {
      recordInputDelta(message.delta, message.start_ms, message.end_ms);
      appendTranscriptLine('you', 'you', message);
      return;
    }
    case INBOUND.OUTPUT_TRANSCRIPT: {
      appendTranscriptLine('agent', 'voice', message);
      return;
    }
    // D6: the protocol answers a bad append with an `error` event. Silently
    // dropping it means the user hears nothing and never learns why.
    case 'error': {
      const detail = (message && message.error) || {};
      const code = detail.code || (message && message.code) || 'unknown';
      const text = detail.message || (message && message.message) || 'the voice protocol rejected a request';
      // Log the code so a debugging session has the shape, not just the prose.
      console.error('[live-voice] protocol error', code, detail.param || '', text);
      addEntry('error', 'error', `voice: ${text}`);
      showError(`voice protocol error (${code}): ${text}`);
      setStatus('error', 'error');
      return;
    }
    default:
      return;
  }
}

// Voice transcripts also stream as deltas, with no final event, so we own the
// line breaks: a gap in the timestamps starts a new line.
const voiceLines = { you: null, agent: null, youEnd: null, agentEnd: null };

function appendTranscriptLine(side, who, message) {
  const delta = message.delta;
  if (!delta) return;

  const endKey = side === 'you' ? 'youEnd' : 'agentEnd';
  const startMs = message.start_ms;
  const endMs = message.end_ms;
  const gap = typeof startMs === 'number' && typeof voiceLines[endKey] === 'number'
    ? startMs - voiceLines[endKey]
    : Number.POSITIVE_INFINITY;

  if (!voiceLines[side] || gap > LIMITS.TURN_GAP_MS) {
    voiceLines[side] = addEntry(side, who, '');
  }
  voiceLines[side].textEl.textContent += delta;
  if (typeof endMs === 'number') voiceLines[endKey] = endMs;
  scrollLog();
}

function resetVoiceLines() {
  voiceLines.you = null;
  voiceLines.agent = null;
  voiceLines.youEnd = null;
  voiceLines.agentEnd = null;
}

function waitForIce(pc, timeoutMs) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    }
    function check() {
      if (pc.iceGatheringState === 'complete') done();
    }
    pc.addEventListener('icegatheringstatechange', check);
  });
}

async function start() {
  if (client.running) return;
  client.running = true;
  client.speaking = false;
  showError('');
  hideQuestion();
  resetVoiceLines();
  setStatus('connecting', 'connecting');
  el.start.disabled = true;

  try {
    await ensureSessionId();

    client.mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    const pc = new RTCPeerConnection();
    client.pc = pc;

    for (const track of client.mic.getTracks()) pc.addTrack(track, client.mic);

    pc.ontrack = (event) => {
      const [stream] = event.streams;
      if (stream) {
        el.remote.srcObject = stream;
        el.remote.play().catch(() => {
          /* autoplay may need a gesture; Start is one */
        });
      }
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === 'failed' || state === 'disconnected' || state === 'closed') {
        handleTransportLoss('the voice connection dropped.');
      }
    };

    // ICE can fail before the connection state settles; catch it separately.
    pc.oniceconnectionstatechange = () => {
      if (pc.iceConnectionState === 'failed') {
        handleTransportLoss('the voice connection could not be established.');
      }
    };

    const dc = pc.createDataChannel(DATA_CHANNEL);
    client.dc = dc;

    dc.onopen = () => {
      setStatus('listening', 'listening');
    };
    // D2: this used to only set text. Without a teardown the client stayed
    // "running", so the Reconnect button was swallowed by start()'s guard and
    // the microphone was never released.
    dc.onclose = () => {
      handleTransportLoss('the voice event channel closed.');
    };
    dc.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      handleVoiceEvent(message);
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIce(pc, LIMITS.ICE_TIMEOUT_MS);

    const res = await apiFetch('/api/voice/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: VOICE_MODEL,
        sdp: pc.localDescription.sdp,
        sessionConfig: buildSessionConfig(),
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.sdp) {
      const detail = data.message || data.error || `HTTP ${res.status}`;
      teardownTransport();
      pushError(`voice session refused: ${detail}`);
      el.start.disabled = false;
      return;
    }

    await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });

    el.stop.hidden = false;
    el.start.textContent = 'Start';
    // Stay in "connecting" until the data channel actually opens — until then
    // any append would be silently dropped, so claiming to listen would be a lie.
    if (dc.readyState === 'open') setStatus('listening', 'listening');
    addMarker('connected');
  } catch (err) {
    const message = err && err.name === 'NotAllowedError'
      ? 'Microphone permission was denied. Allow it and press Start again.'
      : `could not start: ${err.message}`;
    teardownTransport();
    pushError(message);
    el.start.disabled = false;
  }
}

async function ensureSessionId() {
  const config = readConfig();
  if (config.sessionId) return;
  const res = await apiFetch('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: config.agent || undefined, title: 'live voice' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.sessionId) {
    throw new Error(data.error || data.message || 'could not create a brain session');
  }
  el.sessionId.value = data.sessionId;
  saveConfig();
  addMarker(`brain session created: ${data.sessionId}`);
}

/**
 * The single exit from a live transport. Idempotent: every loss path
 * (dc.onclose, pc connection state, ICE state, stop(), beforeunload) calls it
 * and the second call is a no-op.
 *
 * It must release the microphone. A closed peer connection does NOT stop the
 * local tracks — the "you are recording" light stays on and the mic is still
 * live until stop() is called on every track.
 */
function teardownTransport() {
  const wasRunning = client.running;
  client.running = false;
  client.speaking = false;

  if (client.activeJob) finishJob(client.activeJob);
  for (const job of client.queuedJobs) finishJob(job);
  client.queuedJobs = [];
  client.activeJob = null;

  // Microphone first: this is the one with a privacy cost.
  if (client.mic) {
    for (const track of client.mic.getTracks()) {
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    client.mic = null;
  }

  if (client.dc) {
    try {
      client.dc.close();
    } catch {
      /* ignore */
    }
    client.dc = null;
  }
  if (client.pc) {
    try {
      client.pc.close();
    } catch {
      /* ignore */
    }
    client.pc = null;
  }
  if (el.remote.srcObject) {
    el.remote.srcObject = null;
  }
  resetVoiceLines();
  return wasRunning;
}

/** Route every transport loss through one place, so nothing is left running. */
function handleTransportLoss(why) {
  if (!client.running) return;
  teardownTransport();
  pushError(`${why} Press Reconnect.`);
  setStatus('disconnected', 'disconnected');
  el.start.disabled = false;
  el.start.textContent = 'Reconnect';
  el.stop.hidden = true;
  hideQuestion();
}

function stop({ keepRecoverable = false } = {}) {
  teardownTransport();
  el.stop.hidden = true;
  el.start.disabled = false;
  hideQuestion();
  if (!keepRecoverable) {
    el.start.textContent = 'Start';
    setStatus('idle', 'idle');
    addMarker('stopped');
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

let lastCore = 0;
el.config.addEventListener('input', () => {
  const now = Date.now();
  if (now - lastCore > 250) {
    lastCore = now;
    saveConfig();
  }
});
el.config.addEventListener('submit', (event) => {
  event.preventDefault();
  saveConfig();
});

el.start.addEventListener('click', () => {
  start();
});

el.stop.addEventListener('click', () => {
  stop();
});

el.clear.addEventListener('click', () => {
  el.log.textContent = '';
  el.empty.hidden = false;
  resetVoiceLines();
});

el.newSession.addEventListener('click', async () => {
  el.newSession.disabled = true;
  try {
    const res = await apiFetch('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: el.agent.value || undefined, title: 'live voice' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.sessionId) throw new Error(data.error || `HTTP ${res.status}`);
    el.sessionId.value = data.sessionId;
    saveConfig();
    addMarker(`brain session created: ${data.sessionId}${data.workDir ? ` in ${data.workDir}` : ''}`);
  } catch (err) {
    pushError(`could not create a session: ${err.message}`);
  } finally {
    el.newSession.disabled = false;
  }
});

el.interrupt.addEventListener('click', () => {
  interruptJob();
});

/** Show where the server will root sessions it creates. */
async function loadConfigPanel() {
  try {
    const res = await apiFetch('/api/config');
    const data = await res.json().catch(() => ({}));
    if (data.workDir && el.workDir) {
      el.workDir.textContent = data.workDir;
      el.workDir.title = data.workDir;
    }
  } catch {
    /* the panel keeps its placeholder */
  }
}

async function loadAgents() {
  try {
    const res = await fetch('/api/agents');
    const data = await res.json().catch(() => ({}));
    const all = Array.isArray(data.agents) ? data.agents : [];
    // These are internal workers, not something a person should pick.
    const HIDDEN = new Set(['compaction', 'title', 'summary']);
    const agents = all.filter((agent) => !HIDDEN.has(agent.id));
    if (agents.length === 0) {
      el.agent.innerHTML = '<option value="build">build</option>';
      return;
    }
    el.agent.innerHTML = '';
    for (const agent of agents) {
      const option = document.createElement('option');
      option.value = agent.id;
      option.textContent = agent.name || agent.id;
      el.agent.append(option);
    }
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    const wanted = (stored && stored.agent) || 'build';
    if ([...el.agent.options].some((o) => o.value === wanted)) el.agent.value = wanted;
  } catch {
    el.agent.innerHTML = '<option value="build">build</option>';
  }
}

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    if (!data.credentialFound) {
      showError(`No OpenCode credential found. ${data.credentialError || ''}`.trim());
      return;
    }
    if (!data.ok) {
      showError(
        `OpenCode credentials were found, but the endpoint answered ${data.upstream.status}. Is the server running on 49374?`
      );
    }
  } catch (err) {
    showError(`could not reach the local server: ${err.message}`);
  }
}

loadConfig();
loadAgents();
loadConfigPanel();
checkHealth();
setStatus('idle', 'idle');

// Exposed so a future agent (or a headless check) can inspect state from
// devtools without a build step. Read-only in practice: nothing else uses it.
window.liveVoice = client;

// Test seam: the narration helpers, so a headless run can prove behaviour that
// is otherwise only reachable by talking into a microphone. Nothing in the app
// reads this back, and it exposes no credential (the browser never has one).
window.liveVoiceTest = {
  LIMITS,
  client,
  handleVoiceEvent,
  recordInputDelta,
  reconstructTask,
  handleDelegation,
  maybeSpeakProgress,
  speakAnswer,
  clampForAppend,
  chunkByBytes,
  estimateTokens,
  splitForAppend,
  progressFragment,
  finishJob,
  teardownTransport,
  start,
  stop,
  getStatus: () => el.status.textContent,
  setStatus: (state, label) => setStatus(state, label),
};

window.addEventListener('beforeunload', () => {
  teardownTransport();
});
