// ---------- long-running Gemini (ACP mode) ----------
// Starting the Gemini CLI takes about 4-5 seconds (loading the program, settings, skills, extensions, MCP
// servers), and the old way started it again for every message. This keeps `gemini --acp` running instead: one
// process per project folder, talking JSON-RPC over stdin/stdout (the Agent Client Protocol). A chat is set up
// in it once (new chat: session/new; existing chat: session/load, about a second), and later messages in that
// chat go straight to Google.
//
// run() turns the protocol's updates into the same events the old `-o stream-json` runs produced (init, message,
// tool_use, tool_result, thought, result, ...), so the page does not need to know which way was used.
// When something fails before the message is handed to Gemini, run() throws a FallbackError and server.js uses
// the old way for that message.
//
// What this mode does not do the same way, and how it is handled:
// - Tool calls arrive without their arguments: the tool name comes from the call id, and the full arguments are
//   read from the session file once the tool has finished (history.liveToolCall). Edits are announced only then,
//   so the page builds their diff from the real arguments.
// - The SessionStart hooks of settings.json are not run by the CLI here: runSessionStartHooks() runs them the
//   same way and puts their context in front of the first message, as the CLI does.
// - Approval requests (Auto-edit) are refused, like the old headless runs refused them. Plan mode is not sent here.
// - A chat changed outside this process (retry, version switch, the terminal) or a changed settings.json /
//   GEMINI.md is noticed from file times, and the chat is loaded again before the next message.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const IDLE_MS = 30 * 60 * 1000;            // a chat, or a process with no chat, unused this long is closed
const NET_RE = /ECONNRESET|socket hang up|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|TLS connection|network socket disconnected|fetch failed/i;
const MODE = { yolo: 'yolo', auto_edit: 'autoEdit', plan: 'plan' };

class FallbackError extends Error {}

function createAcp({ bin, pre, history, geminiHome, log = () => {} }) {
  const procs = new Map();                  // key (folder + start arguments) -> Proc

  // ---------- one Gemini process ----------
  class Proc {
    constructor(key, cwd, args) {
      this.key = key; this.cwd = cwd; this.sessions = new Map(); this.lastUsed = Date.now();
      this.pending = new Map(); this.loading = new Map(); this.spare = null; this.nextId = 1; this.buf = ''; this.dead = false; this.stderr = [];
      this.child = spawn(bin, [...pre, '--acp', '--skip-trust', ...args], {
        cwd, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', NODE_NO_WARNINGS: '1' },
      });
      this.child.stdout.on('data', (d) => this.onData(d));
      this.child.stderr.on('data', (d) => { this.stderr.push(String(d)); if (this.stderr.length > 40) this.stderr.shift(); });
      this.child.on('error', (e) => this.onExit('could not start Gemini: ' + e.message));
      this.child.on('exit', (code) => this.onExit('Gemini stopped unexpectedly (exit code ' + code + ')'));
      this.child.stdin.on('error', () => {});
      this.ready = this.rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } }, 90000);
      this.ready.catch(() => this.kill());
    }
    // ms: give up after that long (an answer that comes later is ignored)
    rpc(method, params, ms) {
      if (this.dead) return Promise.reject(new Error('Gemini is not running'));
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        const timer = ms ? setTimeout(() => {
          this.pending.delete(id);
          reject(Object.assign(new Error(`Gemini did not answer ${method} within ${Math.round(ms / 1000)}s`), { timeout: true }));
        }, ms) : null;
        this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    }
    notify(method, params) { if (!this.dead) this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); }
    reply(id, result) { if (!this.dead) this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
    onData(d) {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id != null && !m.method) {                       // an answer to one of our requests
          const p = this.pending.get(m.id); this.pending.delete(m.id);
          if (p) m.error ? p.reject(Object.assign(new Error(m.error.message || 'Gemini error'), { code: m.error.code })) : p.resolve(m.result);
        } else if (m.method === 'session/update') {
          this.sessions.get(m.params?.sessionId)?.run?.onUpdate(m.params.update);
        } else if (m.method === 'session/request_permission') {
          // the old headless runs refused anything that needs approval; do the same
          this.sessions.get(m.params?.sessionId)?.run?.onPermission(m.params);
          this.reply(m.id, { outcome: { outcome: 'cancelled' } });
        } else if (m.id != null) {                             // another request from Gemini: not supported
          this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Not supported' } }) + '\n');
        }
      }
    }
    onExit(reason) {
      if (this.dead) return;
      this.dead = true;
      procs.delete(this.key);
      const err = new Error(reason + (this.stderr.length ? ': ' + this.stderr.join('').trim().split('\n').slice(-3).join(' ') : ''));
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    }
    kill() { this.onExit('closed'); try { this.child.kill(); } catch {} }
  }

  function procFor(cwd, args) {
    const key = JSON.stringify([path.resolve(cwd).toLowerCase(), args]);
    let p = procs.get(key);
    if (!p || p.dead) { p = new Proc(key, cwd, args); procs.set(key, p); }
    p.lastUsed = Date.now();
    return p;
  }

  // ---------- what makes a loaded chat out of date ----------
  const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  function stamp(sessionId, cwd) {
    const files = [
      history.sessionFile(sessionId),
      path.join(geminiHome, 'settings.json'), path.join(geminiHome, 'GEMINI.md'),
      path.join(cwd, 'GEMINI.md'), path.join(cwd, '.gemini', 'settings.json'),
    ];
    return files.map((f) => (f ? mtime(f) : 0)).join('|');      // sessionId '' : only the settings files
  }

  // ---------- SessionStart hooks (see the note at the top) ----------
  function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
  function runSessionStartHooks(cwd, sessionId, source) {
    const groups = [readJson(path.join(geminiHome, 'settings.json')), readJson(path.join(cwd, '.gemini', 'settings.json'))]
      .flatMap((s) => s?.hooks?.SessionStart || []);
    const hooks = groups.filter((g) => !g.matcher || g.matcher === '*' || g.matcher === source)
      .flatMap((g) => g.hooks || []).filter((h) => h.type === 'command' && h.command);
    return Promise.all(hooks.map((h) => new Promise((resolve) => {
      let out = '';
      const c = spawn(h.command, { cwd, shell: true, windowsHide: true, env: { ...process.env, GEMINI_PROJECT_DIR: cwd, GEMINI_SESSION_ID: sessionId } });
      const timer = setTimeout(() => { try { c.kill(); } catch {} resolve(''); }, h.timeout || 60000);
      c.stdout.on('data', (d) => { out += d; });
      c.on('error', () => { clearTimeout(timer); resolve(''); });
      c.on('close', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(out.trim() || '{}').hookSpecificOutput?.additionalContext || ''); } catch { resolve(''); }
      });
      c.stdin.on('error', () => {});
      c.stdin.end(JSON.stringify({ session_id: sessionId, transcript_path: '', cwd, hook_event_name: 'SessionStart', timestamp: new Date().toISOString(), source }));
    }))).then((list) => list.filter(Boolean).join('\n'));
  }

  // ---------- a chat inside a process ----------
  // A chat is loaded once; a load already under way is shared (the page warms the chat it shows, see warm()).
  // For new chats a spare empty one is kept ready, so "New chat" does not wait for session/new either.
  const settingsStamp = (cwd) => stamp('', cwd);
  async function openSession(proc, cwd, sessionId) {
    if (sessionId) {
      const r = await proc.rpc('session/load', { sessionId, cwd, mcpServers: [] }, 60000);
      const s = { id: sessionId, cwd, mode: r?.modes?.currentModeId, model: r?.models?.currentModelId, defaultModel: r?.models?.currentModelId };
      s.hookContext = await runSessionStartHooks(cwd, sessionId, 'resume');
      s.stamp = stamp(sessionId, cwd);
      return s;
    }
    const r = await proc.rpc('session/new', { cwd, mcpServers: [] }, 60000);
    const s = { id: r.sessionId, cwd, mode: r?.modes?.currentModeId, model: r?.models?.currentModelId, defaultModel: r?.models?.currentModelId };
    s.hookContext = await runSessionStartHooks(cwd, s.id, 'startup');
    s.settings = settingsStamp(cwd); s.createdAt = Date.now();
    return s;
  }
  function makeSpare(proc, cwd) {
    if (proc.spare || proc.dead) return;
    const p = openSession(proc, cwd, null);
    proc.spare = p;
    p.catch(() => { if (proc.spare === p) proc.spare = null; });
  }
  async function sessionFor(proc, cwd, sessionId) {
    if (!sessionId) {
      let s = null;
      if (proc.spare) {
        const p = proc.spare; proc.spare = null;
        s = await p.catch(() => null);
        if (s && (s.settings !== settingsStamp(cwd) || Date.now() - s.createdAt > IDLE_MS)) { proc.rpc('session/close', { sessionId: s.id }).catch(() => {}); s = null; }
      }
      if (!s) s = await openSession(proc, cwd, null);
      s.lastUsed = Date.now();
      proc.sessions.set(s.id, s);
      setTimeout(() => makeSpare(proc, cwd), 2000);           // the next new chat
      return s;
    }
    const busy = proc.loading.get(sessionId);
    if (busy) await busy.catch(() => {});
    let s = proc.sessions.get(sessionId);
    if (s && s.stamp !== stamp(sessionId, cwd)) {
      if (s.run) return s;                                   // its own run is writing the file
      // no session/close first: closing and loading the same chat at once can leave Gemini stuck; session/load
      // replaces the old copy by itself
      proc.sessions.delete(sessionId); s = null;
    }
    if (s) { s.lastUsed = Date.now(); return s; }
    const p = openSession(proc, cwd, sessionId);
    proc.loading.set(sessionId, p);
    try { s = await p; } finally { proc.loading.delete(sessionId); }
    s.lastUsed = Date.now();
    proc.sessions.set(s.id, s);
    return s;
  }

  // The page opened a chat or picked a folder: start Gemini for that folder and load the chat (or keep a spare
  // new one) in the background, so the first message does not wait for it. Errors are ignored here; run() retries.
  function warm({ cwd, sessionId, args }) {
    const proc = procFor(cwd, args);
    proc.ready.then(() => (sessionId ? sessionFor(proc, cwd, sessionId) : makeSpare(proc, cwd))).catch(() => {});
  }

  // ---------- one message ----------
  // send(event) receives stream-json-like events. Resolves with an exit code (0 done, null stopped, 1 failed).
  // Returns a handle with kill() (stop button) right away; the work continues in handle.done.
  function run({ cwd, sessionId, prompt, model, approvalMode, args, send, onSession }) {
    let stopSetup;
    const stopped = new Promise((res) => { stopSetup = res; });
    const handle = { cancel: null, kill() { handle.stopped = true; stopSetup(); handle.cancel?.(); } };
    handle.done = (async () => {
      const startedAt = Date.now();
      const proc = procFor(cwd, args);
      let s;
      try {
        const setup = (async () => {
          await proc.ready;
          const ss = await sessionFor(proc, cwd, sessionId);
          if (ss.run) throw new Error('This chat is already running');
          const mode = MODE[approvalMode] || 'yolo';
          if (ss.mode !== mode) { await proc.rpc('session/set_mode', { sessionId: ss.id, modeId: mode }, 15000); ss.mode = mode; }
          const want = model || ss.defaultModel;
          if (want && ss.model !== want) { await proc.rpc('session/set_model', { sessionId: ss.id, modelId: want }, 15000); ss.model = want; }
          return ss;
        })();
        s = await Promise.race([setup, stopped.then(() => null)]);
        if (!s) { setup.catch(() => {}); return null; }          // Stop pressed while Gemini was starting
      } catch (e) {
        if (/auth|log ?in|credential|sign in/i.test(e.message || '')) { send({ type: 'auth_required' }); return 1; }
        // a Gemini that stopped answering is closed, so the next message starts a fresh one
        if (e.timeout) { log('Kept-running Gemini stopped answering (' + e.message + '); restarting it.'); proc.kill(); }
        throw new FallbackError(e.message);
      }
      onSession?.(s.id);
      send({ type: 'init', session_id: s.id, model: s.model || model || '' });
      if (handle.stopped) return null;

      // updates become events in the order they arrived (a finished tool waits for its arguments)
      let queue = Promise.resolve(), toolCalls = 0, waitingForArgs = 0;
      const later = (fn) => { queue = queue.then(fn).catch(() => {}); };
      const tools = new Map();               // toolCallId -> {announced}
      const toolName = (id) => String(id || '').replace(/__call_.*$/, '') || 'tool';
      const guessParams = (u) => {
        const p = {}, loc = u.locations?.[0]?.path;
        if (loc) p.file_path = loc;
        if (u.kind === 'execute') p.command = u.title;
        else if (u.kind === 'search' && !loc) p.pattern = u.title;
        else if (u.title && !loc) p.description = u.title;
        return p;
      };
      const textOf = (content) => (content || []).map((c) => c?.content?.text || '').filter(Boolean).join('\n');
      const lookup = async (toolId) => {
        for (let i = 0; i < 12; i++) {           // the CLI writes the session file just after it reports the tool
          const rec = history.liveToolCall(s.id, toolId);
          if (rec) return rec;
          await new Promise((r) => setTimeout(r, 150));
        }
        return null;
      };
      s.run = {
        onUpdate(u) {
          switch (u.sessionUpdate) {
            case 'agent_message_chunk': {
              const t = u.content?.text || '';
              if (!t || /^\[MODE_UPDATE\]/.test(t)) return;
              later(() => send({ type: 'message', role: 'assistant', content: t, delta: true }));
              return;
            }
            case 'agent_thought_chunk': {
              const t = u.content?.text || '';
              const retry = t.match(/\[Retry (\d+)\/\d+\]/);
              if (retry || /Stream interrupted/.test(t)) {
                const reason = (t.match(/"message":\s*"([^"]+)"/) || [])[1] || (t.match(NET_RE) || [])[0] || 'connection problem';
                later(() => send({ type: 'net_retry', attempt: Number(retry?.[1] || 1), reason, network: NET_RE.test(t) }));
                return;
              }
              const m = t.match(/^\*\*([\s\S]*?)\*\*\n?([\s\S]*)$/);
              later(() => send({ type: 'thought', subject: m ? m[1].trim() : '', description: (m ? m[2] : t).trim() }));
              return;
            }
            case 'tool_call': {
              if (tools.has(u.toolCallId)) return;
              const entry = { announced: false };
              tools.set(u.toolCallId, entry);
              toolCalls++;
              // edits and topics are announced when they finish, with their real arguments (the page builds the diff
              // from an edit's; a topic's title and summary are only known then)
              if (u.kind === 'edit' || u.status === 'pending' || toolName(u.toolCallId) === 'update_topic') return;
              entry.announced = true;
              later(() => send({ type: 'tool_use', tool_name: toolName(u.toolCallId), tool_id: u.toolCallId, parameters: guessParams(u) }));
              return;
            }
            case 'tool_call_update': {
              if (u.status !== 'completed' && u.status !== 'failed') return;
              let entry = tools.get(u.toolCallId);
              if (!entry) { entry = { announced: false }; tools.set(u.toolCallId, entry); toolCalls++; }
              if (entry.finished) return;
              entry.finished = true;
              waitingForArgs++;
              later(async () => {
                const rec = await lookup(u.toolCallId);
                waitingForArgs--;
                const params = rec?.params || guessParams(u);
                if (!entry.announced) { entry.announced = true; send({ type: 'tool_use', tool_name: rec?.name || toolName(u.toolCallId), tool_id: u.toolCallId, parameters: params }); }
                const failed = u.status === 'failed' || (rec && rec.status !== 'success');
                const msg = textOf(u.content);
                send({
                  type: 'tool_result', tool_id: u.toolCallId, status: failed ? 'error' : 'success', parameters: params,
                  output: rec?.output ?? (failed ? '' : msg),
                  error: failed ? { message: rec?.error?.message || msg || 'The tool failed' } : undefined,
                });
              });
              return;
            }
            default: return;          // usage, commands list, history replay
          }
        },
        onPermission() {},
      };
      handle.cancel = () => proc.notify('session/cancel', { sessionId: s.id });   // a notification in the protocol, not a request
      if (handle.stopped) { s.run = null; return null; }      // stopped while Gemini was starting: send nothing

      const text = (s.hookContext ? `<hook_context>${s.hookContext}</hook_context>\n\n` : '') + prompt;
      s.hookContext = '';
      let code = 0;
      try {
        const r = await proc.rpc('session/prompt', { sessionId: s.id, prompt: [{ type: 'text', text }] });
        await queue;
        if (r?.stopReason === 'cancelled') code = null;
        else {
          const u = r?.usage || {}, models = {};
          for (const m of r?._meta?.quota?.model_usage || []) models[m.model] = {};
          send({
            type: 'result', status: ['end_turn', 'refusal'].includes(r?.stopReason) || !r?.stopReason ? 'success' : 'error',
            error: ['end_turn', 'refusal'].includes(r?.stopReason) ? undefined : { message: r.stopReason === 'max_tokens' ? 'The conversation is too long for the model' : 'Gemini stopped: ' + r.stopReason },
            stats: { total_tokens: u.totalTokens || 0, input_tokens: u.inputTokens || 0, output_tokens: u.outputTokens || 0, cached: u.cachedReadTokens || 0, duration_ms: Date.now() - startedAt, tool_calls: toolCalls, models },
          });
        }
      } catch (e) {
        await queue;
        if (handle.stopped) code = null;
        else if (/auth|log ?in|credential/i.test(e.message || '')) { send({ type: 'auth_required' }); code = 1; }
        else if (NET_RE.test(e.message || '')) { send({ type: 'net_error', reason: (e.message.match(NET_RE) || ['connection problem'])[0] }); code = 1; }
        else { send({ type: 'error', content: e.message || 'Gemini failed' }); code = 1; }
      } finally {
        s.run = null;
        s.lastUsed = proc.lastUsed = Date.now();
        // the session file is written a moment after the reply: take its time stamp once that is done
        s.stamp = stamp(s.id, cwd);
        setTimeout(() => { if (!s.run) s.stamp = stamp(s.id, cwd); }, 1500);
      }
      return code;
    })();
    return handle;
  }

  // close what has not been used for a while
  setInterval(() => {
    const now = Date.now();
    for (const p of procs.values()) {
      for (const [id, s] of p.sessions) if (!s.run && now - s.lastUsed > IDLE_MS) { p.sessions.delete(id); p.rpc('session/close', { sessionId: id }).catch(() => {}); }
      if (!p.sessions.size && now - p.lastUsed > IDLE_MS) p.kill();
    }
  }, 60 * 1000).unref();
  const stopAll = () => { for (const p of procs.values()) p.kill(); };
  process.on('exit', stopAll);

  // a chat changed by the server itself (retry, version switch, delete): load it again next time
  function forget(sessionId) {
    for (const p of procs.values()) if (p.sessions.has(sessionId) && !p.sessions.get(sessionId).run) {
      p.sessions.delete(sessionId);          // the next session/load replaces it (see sessionFor)
    }
  }
  const status = () => [...procs.values()].map((p) => ({ cwd: p.cwd, sessions: p.sessions.size, pid: p.child.pid, idleSecs: Math.round((Date.now() - p.lastUsed) / 1000) }));
  return { run, warm, forget, status, stopAll };
}

module.exports = { createAcp, FallbackError };
