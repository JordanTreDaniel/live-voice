#!/usr/bin/env node
/**
 * live-voice — MVP server
 *
 * Zero dependencies. Node 18+ (builtins + global fetch).
 *
 * Responsibilities:
 *   1. Serve the static page.
 *   2. Mint a GPT-Live WebRTC voice session (the only place the OpenCode
 *      password is ever used — it never leaves this process).
 *   3. Forward prompts into a real OpenCode session (the "brain").
 *   4. Fan OpenCode's SSE feed out to the browser as a small, simple stream.
 *
 * The password is read at startup, held in memory, and never logged,
 * never serialised, never returned by any endpoint.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');

const PORT = Number(process.env.PORT || 4321);
const HOST = process.env.HOST || '127.0.0.1';
const OPENCODE_BASE = (process.env.OPENCODE_BASE_URL || 'http://127.0.0.1:49374').replace(/\/+$/, '');
const VOICE_MODEL = process.env.VOICE_MODEL || 'gpt-live-1';

/**
 * Where brain sessions we create are rooted. Without this the daemon defaults
 * to $HOME, the agent gets no project context, and it stalls on a question
 * nobody can answer. `--dir <path>` wins over $LIVE_VOICE_DIR, which wins over
 * the directory this process was launched from.
 */
const ARG_DIR = (() => {
  const i = process.argv.indexOf('--dir');
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith('--dir='));
  if (eq) return eq.slice('--dir='.length);
  return null;
})();

const WORK_DIR = path.resolve(ARG_DIR || process.env.LIVE_VOICE_DIR || process.cwd());

// How long a running job may produce no delta and no tool event before we go
// and look for a pending form/question and say so out loud.
const WATCHDOG_MS = Number(process.env.WATCHDOG_MS || 15000);

/**
 * Per-boot CSRF token. It is injected into the served page only, so a
 * different-origin page cannot read it: the browser's same-origin policy makes
 * a page on another port unable to read our HTML.
 */
const TOKEN = crypto.randomBytes(24).toString('hex');

// Fallback only: how long a session must be quiet before we call a turn
// finished, used when we never saw this prompt's session.execution.started
// (late attach or a server restart mid-job). The real end-of-turn signal is
// session.execution.succeeded.
const TURN_IDLE_MS = Number(process.env.TURN_IDLE_MS || 8000);

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/**
 * Candidate service.json locations, most specific first.
 * Every entry is a path to a JSON file; we inspect its shape at runtime
 * rather than assuming a key name.
 */
function serviceCandidates() {
  const out = [];
  if (process.env.OPENCODE_SERVICE_JSON) out.push(process.env.OPENCODE_SERVICE_JSON);
  if (process.env.OPENCODE_CONFIG_DIR) {
    out.push(path.join(process.env.OPENCODE_CONFIG_DIR, 'service.json'));
  }
  const xdgConfigRoot = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  out.push(path.join(xdgConfigRoot, 'opencode', 'service.json'));
  out.push(path.join(os.homedir(), '.config', 'opencode', 'service.json'));
  // Machine-specific fallback for the local OpenCode v2 test checkout.
  out.push('/Users/jordanc/dev/opencode-v2-test/xdg/config/opencode/service.json');
  return [...new Set(out)];
}

/** Collect string values, breadth-first, so we can find the credential. */
function collectStrings(value, depth = 0, acc = []) {
  if (depth > 5 || value === null || typeof value !== 'object') return acc;
  for (const v of Object.values(value)) {
    if (typeof v === 'string') acc.push(v);
    else if (v && typeof v === 'object') collectStrings(v, depth + 1, acc);
  }
  return acc;
}

/**
 * Find the password inside a service.json-shaped object without assuming a
 * schema: exact-ish key matches first, then a fuzzy scan, then a
 * single-string-value fallback.
 */
function findCredential(doc) {
  if (!doc || typeof doc !== 'object') return null;

  const firstPass = [];
  const fuzzy = [];
  const walk = (value, depth) => {
    if (depth > 5 || value === null || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string' && v.length > 0) {
        const key = k.toLowerCase();
        if (key === 'password' || key === 'secret' || key === 'token' || key === 'clientsecret') {
          firstPass.push(v);
        } else if (/pass|secret|token|credential|key/i.test(k)) {
          fuzzy.push(v);
        }
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  };
  walk(doc, 0);

  if (firstPass.length) return firstPass[0];
  if (fuzzy.length) return fuzzy[0];
  const strings = collectStrings(doc);
  if (strings.length === 1) return strings[0];
  return null;
}

const credentials = {
  serviceFile: null,
  password: null,
  error: null,
  checkedAt: null,
};

function loadCredentials() {
  const candidates = serviceCandidates();
  for (const candidate of candidates) {
    let raw;
    try {
      raw = fs.readFileSync(candidate, 'utf8');
    } catch {
      continue;
    }
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch {
      credentials.serviceFile = candidate;
      credentials.error = 'service.json is not valid JSON';
      return;
    }
    const password = findCredential(doc);
    credentials.serviceFile = candidate;
    if (!password) {
      credentials.error = 'no credential-like value found in service.json';
      return;
    }
    credentials.password = password;
    credentials.error = null;
    return;
  }
  credentials.serviceFile = null;
  credentials.error = `service.json not found. Looked in: ${candidates.join(', ')}`;
}

function authHeader() {
  if (!credentials.password) throw new Error('no credentials loaded');
  const token = Buffer.from(`opencode:${credentials.password}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

// ---------------------------------------------------------------------------
// Logging (never touches the credential)
// ---------------------------------------------------------------------------

const log = (...args) => console.log(`[live-voice]`, ...args);

// ---------------------------------------------------------------------------
// OpenCode HTTP helpers
// ---------------------------------------------------------------------------

async function opencode(pathname, { method = 'GET', body, signal } = {}) {
  const headers = { authorization: authHeader() };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${OPENCODE_BASE}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* keep text only */
  }
  return { status: res.status, ok: res.ok, json, text };
}

// ---------------------------------------------------------------------------
// Per-session event rooms
// ---------------------------------------------------------------------------

/**
 * One room per OpenCode session id we care about. A room fans upstream events
 * out to every browser connected to that session, and owns the question
 * watchdog.
 *
 * Turn state (accumulated text, turn-end timer, the `awaitingStart` backlog
 * guard) lives per CONNECTION, not per room: two tabs on the same session must
 * not clobber each other's message buffer or steal each other's turn end.
 */
const rooms = new Map();

function newConn() {
  return {
    // The current assistant message, accumulated so the browser can be handed
    // a complete answer even if it attached mid-flight.
    text: '',
    messageID: null,
    // A prompt is bounded by session.execution.started -> ...succeeded.
    running: false,
    // Set on prompt, cleared on our own execution.started. While true, a
    // completion belongs to someone else's queued run.
    awaitingStart: false,
    // Have we ever seen an execution event for this connection? If not we
    // fall back to quiescence so a client cannot hang forever.
    sawExecution: false,
    timer: null,
    lastEmitted: null,
    // Watchdog bookkeeping.
    lastActivityAt: Date.now(),
    questionNotified: false,
    stallNotified: false,
    toolNames: new Map(),
  };
}

function room(sessionId) {
  let r = rooms.get(sessionId);
  if (!r) {
    r = { id: sessionId, conns: new Map(), watchdog: null, stalePolls: 0 };
    rooms.set(sessionId, r);
  }
  return r;
}

function sendTo(res, payload) {
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch {
    /* caller cleans up on close */
  }
}

function broadcast(r, payload) {
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of r.conns.keys()) {
    try {
      res.write(frame);
    } catch {
      /* cleaned up by the close handler */
    }
  }
}

/**
 * Emit `turn_end` once for a finished prompt on one connection. Idempotent:
 * identical text is never spoken twice, and a job that produced no text still
 * releases the client so it does not sit in "working" forever.
 */
function emitTurnEnd(res, conn, extra = {}) {
  if (conn.timer) {
    clearTimeout(conn.timer);
    conn.timer = null;
  }
  const text = (conn.text || '').trim();
  if (text && text === conn.lastEmitted) return;
  if (text) conn.lastEmitted = text;
  sendTo(res, { type: 'turn_end', text, ...extra });
}

/** Safety net for jobs whose execution events we never saw. */
function scheduleQuiescenceEnd(r, res, conn, delay) {
  if (conn.sawExecution) return;
  if (conn.timer) clearTimeout(conn.timer);
  conn.timer = setTimeout(async () => {
    conn.timer = null;
    if (conn.sawExecution) return;
    // Never claim "done" when the agent is actually blocked on a question:
    // that is the failure this whole app is supposed to make impossible.
    const form = await pendingQuestion(r);
    if (form) {
      notifyQuestion(r, form, [conn]);
      return;
    }
    emitTurnEnd(res, conn);
  }, delay);
}

// ---------------------------------------------------------------------------
// Question watchdog
// ---------------------------------------------------------------------------

/** Human-readable text for a pending form: its title plus its field titles. */
function formText(form) {
  const title = typeof form.title === 'string' ? form.title.trim() : '';
  const fields = Array.isArray(form.fields) ? form.fields : [];
  const lines = fields
    .map((f) => (f && typeof f.title === 'string' ? f.title.trim() : ''))
    .filter(Boolean);
  return [title, ...lines].filter(Boolean).join(' — ') || 'the agent is waiting on a question';
}

/** Ask the brain whether this session has a pending form. Null when it does not. */
async function pendingQuestion(r) {
  try {
    const res = await opencode(`/api/session/${encodeURIComponent(r.id)}/form`);
    if (!res.ok) return null;
    const forms = (res.json && res.json.data) || [];
    return forms.length > 0 ? forms[0] : null;
  } catch {
    return null;
  }
}

function notifyQuestion(r, form, conns) {
  for (const conn of conns) conn.questionNotified = true;
  broadcast(r, { type: 'question', formId: form.id || null, text: formText(form) });
  log(`session ${r.id} is waiting on a question: ${formText(form).slice(0, 120)}`);
}

function touch(r) {
  const now = Date.now();
  for (const conn of r.conns.values()) {
    conn.lastActivityAt = now;
    conn.questionNotified = false;
    conn.stallNotified = false;
  }
  r.stalePolls = 0;
  armWatchdog(r);
}

function armWatchdog(r) {
  // Already ticking — a pending check will re-arm itself.
  if (r.watchdog) return;
  if (r.conns.size === 0) return;
  r.watchdog = setTimeout(() => {
    r.watchdog = null;
    checkForQuestion(r).catch(() => armWatchdog(r));
  }, WATCHDOG_MS);
  r.watchdog.unref?.();
}

/**
 * A job that stops producing events is either working very hard or blocked on
 * a question it cannot ask out loud. Poll for a pending form; if there is one,
 * tell the browser so it can show the text and offer an interrupt. Never let a
 * job hang silently.
 */
async function checkForQuestion(r) {
  const now = Date.now();
  const staleConns = [...r.conns.values()].filter(
    (c) => c.running !== false && now - c.lastActivityAt >= WATCHDOG_MS && !c.questionNotified
  );
  if (staleConns.length === 0) {
    armWatchdog(r);
    return;
  }

  const form = await pendingQuestion(r);
  if (form) {
    notifyQuestion(r, form, staleConns);
  } else {
    r.stalePolls += 1;
    // Two quiet polls with no form: say it is quiet rather than leaving the
    // user waiting on a spinner that will never move.
    if (r.stalePolls >= 2) {
      const quiet = staleConns.filter((c) => !c.stallNotified);
      if (quiet.length) {
        for (const conn of quiet) conn.stallNotified = true;
        broadcast(r, {
          type: 'stalled',
          message: `the brain has produced nothing for ${Math.round((WATCHDOG_MS * 2) / 1000)}s`,
        });
      }
    }
  }
  armWatchdog(r);
}


// ---------------------------------------------------------------------------
// Tool labels — short, human, never a path or a command
// ---------------------------------------------------------------------------

const TOOL_LABELS = {
  shell: 'running a command',
  execute: 'running a command',
  bash: 'running a command',
  read: 'reading a file',
  write: 'writing a file',
  edit: 'editing a file',
  patch: 'editing a file',
  multiedit: 'editing files',
  grep: 'searching the code',
  glob: 'finding files',
  list: 'listing files',
  ls: 'listing files',
  webfetch: 'fetching a page',
  websearch: 'searching the web',
  task: 'starting a helper agent',
  todowrite: 'updating the plan',
  question: 'asking a question',
  patch_file: 'editing a file',
};

function toolLabel(name) {
  if (!name) return 'working';
  return TOOL_LABELS[name.toLowerCase()] || `using ${name}`;
}

// ---------------------------------------------------------------------------
// Upstream SSE feed (single shared connection, fanned out)
// ---------------------------------------------------------------------------

const upstream = { controller: null, connected: false, attempt: 0 };

function handleUpstreamFrame(frame) {
  for (const line of frame.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const raw = line.slice(5).trim();
    if (!raw) continue;
    let evt;
    try {
      evt = JSON.parse(raw);
    } catch {
      continue;
    }
    handleUpstreamEvent(evt);
  }
}

function handleUpstreamEvent(evt) {
  const data = evt && evt.data;
  if (!data || typeof data !== 'object') return;
  const sessionId = data.sessionID;
  if (!sessionId) return;

  const r = rooms.get(sessionId);
  if (!r) {
    // Nobody is listening and we are not tracking it — ignore.
    return;
  }

  const type = String(evt.type || '');
  touch(r);

  switch (type) {
    case 'session.text.started': {
      for (const conn of r.conns.values()) {
        if (data.assistantMessageID !== conn.messageID) {
          conn.messageID = data.assistantMessageID;
          conn.text = '';
        }
      }
      break;
    }
    case 'session.text.delta': {
      for (const conn of r.conns.values()) {
        if (data.assistantMessageID !== conn.messageID) {
          conn.messageID = data.assistantMessageID;
          conn.text = '';
        }
        if (typeof data.delta === 'string') conn.text += data.delta;
      }
      if (typeof data.delta === 'string') broadcast(r, { type: 'delta', delta: data.delta });
      break;
    }
    case 'session.text.ended': {
      for (const conn of r.conns.values()) {
        conn.messageID = data.assistantMessageID;
        if (typeof data.text === 'string') conn.text = data.text;
      }
      break;
    }
    case 'session.tool.input.started': {
      if (data.id) {
        for (const conn of r.conns.values()) conn.toolNames.set(data.id, data.name);
      }
      broadcast(r, { type: 'tool', label: toolLabel(data.name) });
      break;
    }

    // A prompt is bounded by these. `succeeded` is the authoritative "the job
    // is finished" signal, so it is what emits turn_end. We deliberately do
    // NOT end a turn on session.step.ended: a multi-step job ends every step,
    // and ending the client's job there swallowed the real answer.
    case 'session.execution.started': {
      for (const conn of r.conns.values()) {
        conn.sawExecution = true;
        conn.running = true;
        conn.awaitingStart = false;
        conn.text = '';
        conn.messageID = null;
        conn.lastEmitted = null;
      }
      break;
    }
    case 'session.execution.succeeded':
    case 'session.execution.failed':
    case 'session.execution.interrupted': {
      for (const [res, conn] of r.conns) {
        conn.sawExecution = true;
        // A session can have a backlog of prompts. If we asked for work but
        // have not seen our own execution start yet, this completion belongs
        // to someone else's run — honouring it would end our job before it
        // began.
        if (conn.awaitingStart) continue;
        conn.running = false;
        emitTurnEnd(res, conn);
      }
      break;
    }

    case 'session.idle': {
      for (const [res, conn] of r.conns) {
        // Same backlog guard as execution.*: a stale idle from the previous
        // run must not end the turn we just started.
        if (conn.awaitingStart) continue;
        conn.running = false;
        emitTurnEnd(res, conn);
      }
      break;
    }
    case 'session.status': {
      const t = data.status && data.status.type;
      if (t === 'idle') {
        for (const [res, conn] of r.conns) {
          if (conn.awaitingStart) continue;
          if (conn.running === false && !conn.text.trim()) continue;
          conn.running = false;
          emitTurnEnd(res, conn);
        }
      } else if (t === 'retry') {
        broadcast(r, { type: 'error', message: 'the brain is retrying' });
      }
      break;
    }

    default: {
      // Keep a safety net for the case where we never see execution events.
      if (type.startsWith('session.')) {
        for (const [res, conn] of r.conns) scheduleQuiescenceEnd(r, res, conn, TURN_IDLE_MS);
      }
      if (/\.(failed|error)$/.test(type)) {
        broadcast(r, { type: 'error', message: typeof data.message === 'string' ? data.message : type });
      }
    }
  }
}

async function connectUpstream() {
  if (upstream.controller) return;
  if (!credentials.password) {
    setTimeout(connectUpstream, 3000);
    return;
  }

  const controller = new AbortController();
  upstream.controller = controller;

  try {
    const res = await fetch(`${OPENCODE_BASE}/api/event`, {
      headers: { authorization: authHeader(), accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw new Error(`upstream event feed replied ${res.status}`);

    upstream.connected = true;
    upstream.attempt = 0;
    log('event feed connected');

    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let cut;
      while ((cut = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        handleUpstreamFrame(frame);
      }
    }
  } catch (err) {
    if (!controller.signal.aborted) log('event feed error:', err.message);
  } finally {
    upstream.controller = null;
    upstream.connected = false;
    const delay = Math.min(20000, 500 * 2 ** upstream.attempt++);
    setTimeout(connectUpstream, delay).unref?.();
  }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * Read a JSON body. A JSON body must be announced as JSON: without this check a
 * cross-origin page can send `text/plain` (a CORS "simple request", no
 * preflight) and have it parsed as JSON anyway.
 */
async function readJsonBody(req, limit = 256 * 1024) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    const err = new Error('content-type must be application/json');
    err.status = 415;
    throw err;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error('request body too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('request body is not valid JSON');
    err.status = 400;
    throw err;
  }
}

const TOKEN_META = `<meta name="live-voice-token" content="${TOKEN}" />`;

/** Serve a file. `index.html` gets the per-boot token injected on the way out. */
async function serveStatic(req, res, urlPath) {
  let rel;
  try {
    rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  } catch {
    // A malformed escape such as `/%` is a bad request, not a server failure.
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('bad path');
    return;
  }

  const target = path.resolve(PUBLIC_DIR, rel);
  if (!target.startsWith(PUBLIC_DIR + path.sep) && target !== PUBLIC_DIR) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('forbidden');
    return;
  }

  try {
    const stat = await fsp.stat(target);
    if (!stat.isFile()) throw new Error('not a file');
    const ext = path.extname(target).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';

    if (rel === 'index.html') {
      const html = await fsp.readFile(target, 'utf8');
      const body = html.includes('</head>')
        ? html.replace('</head>', `  ${TOKEN_META}\n</head>`)
        : `${TOKEN_META}\n${html}`;
      res.writeHead(200, {
        'content-type': type,
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
        // The page carries a credential-shaped value; never send a referrer.
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(body);
    }

    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(target).pipe(res);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

const DEFAULT_SESSION_CONFIG = {
  instructions:
    'You are the voice of a coding agent. Keep every reply short and conversational, one or two sentences. ' +
    'When someone asks for work, delegate it — never guess at the answer. ' +
    'Never read out file paths, code, identifiers or numbers; summarise them instead. ' +
    'While work is running, narrate progress in short fragments. Never invent results.',
  audio: { output: { voice: 'marin' } },
  delegation: { type: 'client' },
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

async function handleVoiceSession(req, res) {
  const body = await readJsonBody(req);
  const sdp = typeof body.sdp === 'string' ? body.sdp : '';
  const sessionConfig =
    body.sessionConfig && typeof body.sessionConfig === 'object' ? body.sessionConfig : DEFAULT_SESSION_CONFIG;

  const payload = {
    model: typeof body.model === 'string' && body.model ? body.model : VOICE_MODEL,
    transport: { type: 'webrtc', sdp },
    // The voice model must always delegate back to us; that is the whole design.
    session: { ...sessionConfig, delegation: { type: 'client' } },
  };

  let upstreamRes;
  try {
    upstreamRes = await opencode('/api/experimental/voice/session', { method: 'POST', body: payload });
  } catch (err) {
    sendJson(res, 502, { error: 'could not reach OpenCode', detail: err.message });
    return;
  }

  log(`voice session mint -> ${upstreamRes.status}`);
  if (!upstreamRes.ok) {
    // Pass upstream validation errors straight through: they are the proof that
    // routing and auth work, and they are already clean JSON.
    sendJson(res, upstreamRes.status, upstreamRes.json || { error: upstreamRes.text });
    return;
  }

  const answer = upstreamRes.json && upstreamRes.json.data && upstreamRes.json.data.transport;
  if (!answer || typeof answer.sdp !== 'string') {
    sendJson(res, 502, { error: 'upstream returned no SDP answer' });
    return;
  }
  sendJson(res, 200, { sdp: answer.sdp });
}

async function handlePrompt(req, res) {
  const body = await readJsonBody(req);
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  const text = typeof body.text === 'string' ? body.text : '';
  if (!sessionId) return sendJson(res, 400, { error: 'sessionId is required' });
  if (!text.trim()) return sendJson(res, 400, { error: 'text is required' });

  // Reset every connection's turn state so detection starts from a clean
  // slate — but per connection, so a second tab is not clobbered.
  const r = room(sessionId);
  for (const conn of r.conns.values()) {
    conn.text = '';
    conn.messageID = null;
    conn.lastEmitted = null;
    conn.running = true;
    conn.sawExecution = false;
    conn.awaitingStart = true;
    conn.lastActivityAt = Date.now();
    conn.questionNotified = false;
    conn.stallNotified = false;
    if (conn.timer) {
      clearTimeout(conn.timer);
      conn.timer = null;
    }
  }
  r.stalePolls = 0;
  armWatchdog(r);

  let upstreamRes;
  try {
    upstreamRes = await opencode(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: 'POST',
      body: { text },
    });
  } catch (err) {
    return sendJson(res, 502, { error: 'could not reach OpenCode', detail: err.message });
  }

  log(`prompt -> ${sessionId} (${text.length} chars) -> ${upstreamRes.status}`);
  if (!upstreamRes.ok) {
    return sendJson(res, upstreamRes.status, upstreamRes.json || { error: upstreamRes.text });
  }
  sendJson(res, 200, { ok: true });
}

async function handleAgents(req, res) {
  let upstreamRes;
  try {
    upstreamRes = await opencode('/api/agent');
  } catch (err) {
    return sendJson(res, 502, { error: 'could not reach OpenCode', detail: err.message });
  }
  if (!upstreamRes.ok) {
    return sendJson(res, upstreamRes.status, upstreamRes.json || { error: upstreamRes.text });
  }
  const list = (upstreamRes.json && upstreamRes.json.data) || [];
  sendJson(res, 200, {
    agents: list.map((a) => ({ id: a.id, name: a.name || a.id, description: a.description || '' })),
  });
}

/**
 * Not in the original brief, but the agent field is useless without it.
 *
 * `location` is the session's working directory. Verified against the live
 * OpenCode API (`POST /api/session` body, `Location.PublicRef`): the field is
 * `location: { directory: "/absolute/path" }` and unknown keys are rejected, so
 * guessing is not an option. Without it the daemon roots the session in $HOME.
 */
async function handleCreateSession(req, res) {
  const body = await readJsonBody(req);
  const request = {};
  if (typeof body.agent === 'string' && body.agent) request.agent = body.agent;
  if (typeof body.title === 'string' && body.title) request.title = body.title;

  let directory = WORK_DIR;
  if (typeof body.directory === 'string' && body.directory) {
    if (!path.isAbsolute(body.directory)) {
      return sendJson(res, 400, { error: 'directory must be an absolute path' });
    }
    directory = path.resolve(body.directory);
  }
  try {
    const stat = await fsp.stat(directory);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    return sendJson(res, 400, { error: `working directory does not exist: ${directory}` });
  }
  request.location = { directory };

  let upstreamRes;
  try {
    upstreamRes = await opencode('/api/session', { method: 'POST', body: request });
  } catch (err) {
    return sendJson(res, 502, { error: 'could not reach OpenCode', detail: err.message });
  }
  if (!upstreamRes.ok) {
    return sendJson(res, upstreamRes.status, upstreamRes.json || { error: upstreamRes.text });
  }
  const created = upstreamRes.json && upstreamRes.json.data;
  log(`created brain session ${created && created.id} in ${directory}`);
  sendJson(res, 200, { sessionId: created && created.id, workDir: directory, raw: created });
}

/**
 * Stop a running job. Verified path: `POST /api/session/{id}/interrupt`
 * (the spec lists it with an optional `?resume=` query).
 */
async function handleInterrupt(res, sessionId) {
  let upstreamRes;
  try {
    upstreamRes = await opencode(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
      method: 'POST',
      body: {},
    });
  } catch (err) {
    return sendJson(res, 502, { error: 'could not reach OpenCode', detail: err.message });
  }
  log(`interrupt ${sessionId} -> ${upstreamRes.status}`);
  if (!upstreamRes.ok) {
    return sendJson(res, upstreamRes.status, upstreamRes.json || { error: upstreamRes.text });
  }
  // Release every waiting client immediately; the upstream execution.interrupted
  // event may arrive a moment later, and this must not look like a hang.
  const r = rooms.get(sessionId);
  if (r) {
    for (const [sub, conn] of r.conns) {
      conn.awaitingStart = false;
      conn.running = false;
      emitTurnEnd(sub, conn, { interrupted: true });
    }
  }
  sendJson(res, 200, upstreamRes.json || { ok: true });
}

async function handleStream(req, res, url) {
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) return sendJson(res, 400, { error: 'sessionId query parameter is required' });

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write(`data: ${JSON.stringify({ type: 'open', sessionId, upstream: upstream.connected })}\n\n`);

  const r = room(sessionId);
  // Turn state belongs to this connection. Two tabs on one session each keep
  // their own buffer and their own turn-end.
  r.conns.set(res, newConn());
  armWatchdog(r);

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }, 15000);

  const cleanup = () => {
    clearInterval(heartbeat);
    r.conns.delete(res);
    if (r.conns.size === 0) {
      if (r.watchdog) {
        clearTimeout(r.watchdog);
        r.watchdog = null;
      }
      // Nothing is listening and nothing is tracked: drop the room so it does
      // not accumulate forever.
      if (![...r.conns.values()].some((c) => c.running)) rooms.delete(sessionId);
    }
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
}

async function handleHealth(req, res) {
  const payload = {
    ok: false,
    // A boolean, never a path: the health endpoint is readable without a token
    // and must not tell a caller where this machine keeps its files.
    serviceFileFound: Boolean(credentials.serviceFile),
    credentialFound: Boolean(credentials.password),
    credentialError: credentials.error,
    upstream: { base: OPENCODE_BASE, reachable: false, status: null },
    eventFeedConnected: upstream.connected,
    voiceModel: VOICE_MODEL,
  };

  if (credentials.password) {
    try {
      const probe = await opencode('/api/agent');
      payload.upstream.reachable = probe.status > 0;
      payload.upstream.status = probe.status;
      payload.ok = probe.ok;
    } catch (err) {
      payload.upstream.error = err.message;
    }
  }

  sendJson(res, payload.ok ? 200 : 503, payload);
}

// ---------------------------------------------------------------------------
// Request gate
// ---------------------------------------------------------------------------

/**
 * Everything this server does has a side effect inside a real agent, so the
 * threat model is not "who can read the responses", it is "who can make the
 * agent act". Two independent locks:
 *
 *   1. Host + Origin/Referer allowlist. Kills DNS rebinding (a page at
 *      evil.com that re-resolves to 127.0.0.1 still sends Host: evil.com) and
 *      kills cross-origin writes from any other localhost port.
 *   2. A per-boot token, injected only into the page we serve, required on
 *      every non-GET /api route and on the SSE stream. A page on another
 *      origin cannot read our HTML, so it cannot learn the token.
 */
const ALLOWED_HOSTS = new Set([
  `127.0.0.1:${PORT}`,
  `localhost:${PORT}`,
  `[::1]:${PORT}`,
  // Port-less forms only ever arrive from a client that has already been
  // tricked into thinking we are another origin; allow them for curl on :80.
  '127.0.0.1',
  'localhost',
  '[::1]',
]);

const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  `http://[::1]:${PORT}`,
]);

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function tokenMatches(provided) {
  if (typeof provided !== 'string' || provided.length !== TOKEN.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(TOKEN));
  } catch {
    return false;
  }
}

/**
 * Returns null when the request may proceed, or `{status, error}` when it may
 * not. Called before any route handler runs.
 */
function gate(req, url) {
  const host = String(req.headers.host || '');
  if (!ALLOWED_HOSTS.has(host)) {
    return { status: 403, error: `host not allowed: ${host || '(none)'}` };
  }

  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(originOf(origin))) {
    return { status: 403, error: `origin not allowed: ${origin}` };
  }

  const referer = req.headers.referer;
  if (referer !== undefined) {
    const refOrigin = originOf(referer);
    if (!ALLOWED_ORIGINS.has(refOrigin)) {
      return { status: 403, error: `referer not allowed: ${String(referer).slice(0, 80)}` };
    }
  }

  // The token is required for anything that writes, and for the stream (it
  // carries the agent's output). EventSource cannot set headers, so the stream
  // also accepts the token as a query parameter.
  const needsToken =
    url.pathname.startsWith('/api/') && (req.method !== 'GET' || url.pathname === '/api/stream');
  if (needsToken) {
    const header = req.headers['x-live-voice-token'];
    const query = url.pathname === '/api/stream' ? url.searchParams.get('token') : null;
    if (!tokenMatches(header) && !tokenMatches(query)) {
      return { status: 403, error: 'missing or invalid token' };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const { pathname } = url;

  try {
    const denied = gate(req, url);
    if (denied) {
      log(`rejected ${req.method} ${pathname} — ${denied.error}`);
      return sendJson(res, denied.status, { error: denied.error });
    }

    if (pathname === '/api/config') {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'use GET' });
      return sendJson(res, 200, {
        workDir: WORK_DIR,
        host: HOST,
        port: PORT,
        voiceModel: VOICE_MODEL,
        watchdogMs: WATCHDOG_MS,
      });
    }
    if (pathname === '/api/voice/session') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' });
      return await handleVoiceSession(req, res);
    }
    if (pathname === '/api/prompt') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' });
      return await handlePrompt(req, res);
    }
    if (pathname === '/api/session') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' });
      return await handleCreateSession(req, res);
    }
    const interruptMatch = pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/);
    if (interruptMatch) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' });
      return await handleInterrupt(res, decodeURIComponent(interruptMatch[1]));
    }
    if (pathname === '/api/agents') return await handleAgents(req, res);
    if (pathname === '/api/stream') return await handleStream(req, res, url);
    if (pathname === '/api/health') return await handleHealth(req, res);

    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'unknown endpoint' });

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain' });
      return res.end('method not allowed');
    }
    return await serveStatic(req, res, pathname);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    if (status >= 500) log('request failed:', err.message);
    if (!res.headersSent) sendJson(res, status, { error: err.message });
    else res.end();
  }
});

loadCredentials();

if (!credentials.password) {
  log('WARNING: no credential found —', credentials.error);
  log('the page will load but every OpenCode call will fail.');
} else {
  // Boolean only: an absolute path in a log is free reconnaissance.
  log('credential loaded from service.json');
}

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  log(`brain at ${OPENCODE_BASE}`);
  log(`sessions will be created in ${WORK_DIR}`);
  log(`request gate: Host/Origin allowlist + per-boot token (${TOKEN.length} chars)`);
  connectUpstream();
});

const shutdown = () => {
  log('shutting down');
  try {
    if (upstream.controller) upstream.controller.abort();
  } catch {
    /* ignore */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
