// Aggregates Hermes events from NDJSON / SSE into semantic "messages" that
// look friendly to non-developers:
//   - assistant:    accumulated output_text deltas → one bubble (markdown)
//   - tool:         function_call cards (name + args, collapsible)
//   - tool_result:  function_call_output cards (collapsible)
//   - user:         user messages sent from the UI
//   - system:       compact dividers (run started / ended, errors)
//
// Raw JSON is still available under a "show raw" toggle inside each card.

import { api } from './api.js';
import { subscribe as sseSubscribe } from './sse.js';
import { renderMarkdown } from './markdown.js';
import { extractToolOutput, readableToolOutput, toolArgRows, toolSummary } from './tool-display.js';
import { currentLang, t } from './i18n.js';

export const EventStream = {
  // attemptState is passed through from the parent so the inline
  // continue-pill knows when to surface itself. Decoupled from any
  // local state lookup so the pill flips on/off as the SSE stream
  // updates the parent's attempts array.
  props: ['attemptId', 'attemptState'],
  emits: ['send-continue', 'undo-user-message'],
  data() {
    return {
      events: [], messages: [], unsub: null,
      // Chat-style autoscroll: stick to bottom by default; if the user
      // scrolls up we stop forcing them back down and show a "new ↓" button.
      stickToBottom: true,
      hasNewBelow: false,
      // Flash a checkmark on the copy icon of the last-copied message for
      // ~1.5s so the user gets non-modal confirmation.
      copiedKey: null,
      // Expand / collapse state for tool cards, keyed by message.key so it
      // survives rebuild() — otherwise every incoming SSE event would
      // reconstruct the messages array and slam an opened tool card shut.
      toolOpen: {},
      // Lazy-pagination state: the event stream starts at the tail and
      // pages backwards on demand via the "加载更早" link.
      hasMore: false,        // true when older events exist server-side
      loadingMore: false,    // guards concurrent clicks on the link
      // Continue-pill in-flight guard so a double-click can't queue
      // two "continue" messages.
      sendingContinue: false,
      // Undo confirmation state
      undoPendingMsg: null,  // the message object awaiting undo confirmation
      undoing: false,        // guard against double-click during undo API call
    };
  },
  computed: {
    // The Continue pill mirrors the states in which `Runner.SendMessage`
    // actually accepts a new turn: `needs_input` (parked mid-session
    // waiting on the user) AND any terminal state (`completed`,
    // `failed`, `cancelled`) — for those the runner re-queues the
    // attempt and starts a fresh turn against the same conversation.
    // We hide the pill while the attempt is `running`/`queued`
    // because the typing indicator is already covering those.
    canSendContinue() {
      const s = this.attemptState;
      return s === 'needs_input' || s === 'completed' || s === 'failed' || s === 'cancelled';
    },
    // Label shifts subtly with state so the user knows whether
    // "continue" means "pick up where you stopped" or "retry the
    // run that just blew up". Same action either way.
    continuePillLabel() {
      const s = this.attemptState;
      if (s === 'failed') return this.$t('event.click_to_retry');
      return this.$t('event.click_to_continue');
    },
  },
  watch: {
    attemptId: { immediate: true, handler: 'reload' },
    '$root.langLabel'() { this.refreshToolDisplay(); },
    // The typing indicator appearing/vanishing at the tail of the log
    // changes scrollHeight; if the user was pinned to the bottom we
    // want to follow that change so the indicator stays visible.
    attemptState() { this.$nextTick(() => this.maybeAutoScroll()); },
  },
  template: `
    <div class="event-stream-wrap">
      <div class="event-stream v2" ref="scroller" @scroll="onScroll">
        <div v-if="hasMore" class="load-more-row">
          <button class="load-more" :disabled="loadingMore" @click="loadMore">
            {{ loadingMore ? $t('event.loading') : $t('event.load_earlier') }}
          </button>
        </div>
        <template v-for="(m, i) in messages" :key="m.key || i">
          <div v-if="m.kind==='system'" class="es-system">
            {{ m.label }}
            <span v-if="m.ts" class="es-time" :title="formatTsFull(m.ts)">{{ formatTs(m.ts) }}</span>
          </div>

          <div v-else-if="m.kind==='user'" class="es-message user">
            <div class="es-avatar">👤</div>
            <div class="es-bubble-wrap">
              <div class="es-bubble" v-html="render(m.text)"></div>
              <div v-if="m.ts" class="es-time" :title="formatTsFull(m.ts)">{{ formatTs(m.ts) }}</div>
            </div>
            <div class="es-msg-actions">
              <button class="es-copy-btn" :class="{copied: copiedKey === m.key}"
                      :title="$t('action.copy_md')" @click.stop="copy(m.text, m.key)">
                {{ copiedKey === m.key ? '✓' : '⎘' }}
              </button>
              <button class="es-undo-btn" :title="$t('action.undo')" @click.stop="requestUndo(m)">↩</button>
            </div>
          </div>

          <div v-else-if="m.kind==='assistant'" class="es-message assistant">
            <div class="es-avatar">🤖</div>
            <div class="es-bubble-wrap">
              <div class="es-bubble" v-html="render(m.text)"></div>
              <div v-if="m.ts" class="es-time" :title="formatTsFull(m.ts)">{{ formatTs(m.ts) }}</div>
            </div>
            <div class="es-msg-actions">
              <button class="es-copy-btn" :class="{copied: copiedKey === m.key}"
                      :title="$t('action.copy_md')" @click.stop="copy(m.text, m.key)">
                {{ copiedKey === m.key ? '✓' : '⎘' }}
              </button>
              <button class="es-undo-btn" :title="$t('action.undo')" @click.stop="requestUndo(m)">↩</button>
            </div>
          </div>

          <div v-else-if="m.kind==='tool'" class="es-tool">
            <div class="es-tool-head" @click="toggleTool(m.key)">
              <span class="es-tool-icon">🔧</span>
              <span class="es-tool-main">
                <span class="es-tool-name">{{ m.name }}</span>
                <span class="es-tool-summary">{{ m.summary }}</span>
              </span>
              <span class="es-tool-status" :class="m.status">{{ toolStatusLabel(m.status) }}</span>
              <span v-if="m.ts" class="es-time" :title="formatTsFull(m.ts)">{{ formatTs(m.ts) }}</span>
              <span class="es-chevron">{{ toolOpen[m.key] ? '▼' : '▶' }}</span>
            </div>
            <div v-if="toolOpen[m.key]" class="es-tool-body">
              <div v-if="m.argRows && m.argRows.length" class="es-tool-args">
                <div class="es-section-title">{{ $t('event.args') }}</div>
                <dl class="es-kv-list">
                  <template v-for="(row, ri) in m.argRows" :key="ri">
                    <dt>{{ row.label }}</dt><dd>{{ row.value }}</dd>
                  </template>
                </dl>
              </div>
              <div v-if="m.displayOutput" class="es-tool-output">
                <div class="es-section-title">{{ $t('event.output') }}</div>
                <div class="es-tool-readable" v-html="render(m.displayOutput)"></div>
              </div>
              <details v-if="m.args || m.output" class="es-tool-raw">
                <summary>{{ $t('event.raw') }}</summary>
                <div v-if="m.args" class="es-tool-args">
                  <div class="es-section-title">{{ $t('event.args') }}</div>
                  <pre>{{ formatJSON(m.args) }}</pre>
                </div>
                <div v-if="m.output" class="es-tool-output">
                  <div class="es-section-title">{{ $t('event.output') }}</div>
                  <pre>{{ m.output }}</pre>
                </div>
              </details>
            </div>
            <button class="es-copy-btn" :class="{copied: copiedKey === m.key}"
                    :title="$t('action.copy_md')" @click.stop="copy(toolToMarkdown(m), m.key)">
              {{ copiedKey === m.key ? '✓' : '⎘' }}
            </button>
          </div>

          <div v-else-if="m.kind==='error'" class="es-system error">
            ✗ {{ m.msg }}
            <span v-if="m.ts" class="es-time" :title="formatTsFull(m.ts)">{{ formatTs(m.ts) }}</span>
          </div>

          <div v-else-if="m.kind==='abnormal'" class="es-system abnormal" :title="m.detail || ''">
            {{ m.label }}
            <span v-if="m.ts" class="es-time" :title="formatTsFull(m.ts)">{{ formatTs(m.ts) }}</span>
          </div>
        </template>
        <!-- Live "agent is replying" indicator. Surfaces only when
             the attempt is actively streaming. Pure 3-dot pulse,
             centred, no label or pill chrome — the universal
             messenger "typing" affordance is recognisable on its
             own and the words just made it look noisy. -->
        <div v-if="attemptState === 'running'" class="es-typing" :title="$t('event.replying')">
          <span class="es-typing-dot"></span>
          <span class="es-typing-dot"></span>
          <span class="es-typing-dot"></span>
        </div>
        <div v-if="!messages.length" class="empty">—</div>
      </div>
      <button v-if="hasNewBelow" class="jump-to-bottom" @click="jumpToBottom">
        <span class="jtb-arrow">↓</span>
        <span class="jtb-label">{{ $t('event.new_below') }}</span>
      </button>
      <!-- Compact icon-only continue/retry button anchored at the
           bottom-right of the viewport. Lifted out of the scrolling
           container so it stays in place; visible whenever sending
           another turn would actually do something (needs_input or
           any terminal state). Hidden while running/queued because
           the dot indicator already covers those. -->
      <button v-if="canSendContinue" class="es-continue-fab"
              :class="{ retry: attemptState === 'failed' }"
              :disabled="sendingContinue"
              :title="continuePillLabel"
              :aria-label="continuePillLabel"
              @click="sendContinue">
        <span class="es-continue-fab-icon">▶</span>
      </button>

      <!-- Undo confirmation modal -->
      <div v-if="undoPendingMsg" class="es-undo-overlay" @click.self="undoPendingMsg = null">
        <div class="es-undo-modal">
          <div class="es-undo-modal-body">
            <div class="es-undo-modal-icon">↩</div>
            <p class="es-undo-modal-title">{{ $t('confirm.undo.title') }}</p>
            <p class="es-undo-modal-desc">{{ $t('confirm.undo.body') }}</p>
            <div v-if="undoPendingMsg.kind === 'user'" class="es-undo-preview">{{ undoPendingMsg.text }}</div>
          </div>
          <div class="es-undo-modal-footer">
            <button @click="undoPendingMsg = null" :disabled="undoing">{{ $t('action.cancel') }}</button>
            <button class="danger" @click="confirmUndo" :disabled="undoing">
              {{ undoing ? $t('action.undo_doing') : $t('action.undo') }}
            </button>
          </div>
        </div>
      </div>
    </div>
  `,

  methods: {
    // ---- undo ----
    requestUndo(m) {
      this.undoPendingMsg = m;
    },
    async confirmUndo() {
      const m = this.undoPendingMsg;
      if (!m || !this.attemptId) return;
      if (this.undoing) return;
      this.undoing = true;
      try {
        await api('/api/attempts/' + this.attemptId + '/undo', { method: 'POST', body: { seq: m.seq } });
        // If it was a user message, surface the text in the input box.
        if (m.kind === 'user') {
          this.$emit('undo-user-message', m.text);
        }
        this.undoPendingMsg = null;
        // Reload the event stream to reflect the truncated log.
        await this.reload();
      } catch (e) {
        alert((e && e.message) || 'undo failed');
      } finally {
        this.undoing = false;
      }
    },
    render(md) {
      return renderMarkdown(md || '');
    },
    // Toggle a tool card open/closed. The state is kept in this.toolOpen
    // (keyed by message.key) rather than on the message object itself so
    // rebuild()'s wholesale rewrite of messages doesn't reset expanded
    // cards every time a new Hermes event lands.
    toggleTool(key) {
      this.toolOpen = { ...this.toolOpen, [key]: !this.toolOpen[key] };
    },
    // Backend stamps events with unix seconds (time.Now().Unix()).
    formatTs(ts) {
      if (!ts) return '';
      const d = new Date(ts * 1000);
      if (isNaN(d.getTime())) return '';
      const pad = (n) => (n < 10 ? '0' : '') + n;
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
    },
    formatTsFull(ts) {
      if (!ts) return '';
      const d = new Date(ts * 1000);
      if (isNaN(d.getTime())) return '';
      try {
        return new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' }).format(d);
      } catch { return d.toISOString(); }
    },
    toolStatusLabel(status) {
      if (status === 'completed') return this.$t('event.tool_completed');
      if (status === 'in_progress') return this.$t('event.tool_running');
      if (status === 'failed') return this.$t('event.tool_failed');
      return status || '';
    },
    refreshToolDisplay() {
      const locale = currentLang.value;
      for (const m of this.messages) {
        if (m.kind !== 'tool') continue;
        m.summary = toolSummary(m.name, m.args, locale);
        m.argRows = toolArgRows(m.args, locale);
        m.displayOutput = readableToolOutput(m.output, 12000, locale);
      }
    },
    formatJSON(raw) {
      if (!raw) return '';
      try { return JSON.stringify(typeof raw === 'string' ? JSON.parse(raw) : raw, null, 2); }
      catch { return String(raw); }
    },
    // Convert a tool-call card into a markdown block so the copy is self-
    // contained (name + status + args + output). Useful for pasting a
    // reproducible tool trace into an issue or a follow-up chat.
    toolToMarkdown(m) {
      const parts = ['**' + (m.name || 'tool') + '** _(' + (m.status || '') + ')_'];
      if (m.args) parts.push('**args**\n```json\n' + this.formatJSON(m.args) + '\n```');
      if (m.output) parts.push('**output**\n```\n' + m.output + '\n```');
      return parts.join('\n\n');
    },
    async copy(text, key) {
      const s = text == null ? '' : String(text);
      let ok = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(s);
          ok = true;
        } else {
          // Fallback for non-secure contexts or older browsers.
          const ta = document.createElement('textarea');
          ta.value = s;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          document.body.removeChild(ta);
        }
      } catch { ok = false; }
      if (ok) {
        this.copiedKey = key;
        setTimeout(() => { if (this.copiedKey === key) this.copiedKey = null; }, 1500);
      } else {
        alert(t('toast.copy_failed'));
      }
    },
    async reload() {
      if (this.unsub) { this.unsub(); this.unsub = null; }
      this.events = [];
      this.messages = [];
      this.hasMore = false;
      this.loadingMore = false;
      if (this._rebuildTimer) { clearTimeout(this._rebuildTimer); this._rebuildTimer = null; }
      if (!this.attemptId) return;
      try {
        // Default only pulls the most recent 30 events. Longer history
        // is reachable via the "加载更早" link at the top — this keeps
        // the initial modal-open fast even for attempts with thousands
        // of events / hundreds of tool cards.
        const { events } = await api('/api/attempts/' + this.attemptId + '/events?tail=30');
        this.events = events || [];
        this.rebuild();
        // If the earliest fetched event has seq > 1, older events exist.
        this.hasMore = this.events.length > 0 && (this.events[0].seq || 0) > 1;
      } catch {}
      const last = this.events[this.events.length - 1];
      const since = last && last.seq ? last.seq : 0;
      this.unsub = sseSubscribe('/api/stream/attempt/' + this.attemptId + '?since_seq=' + since, (evt) => {
        this.events.push(evt);
        this.scheduleRebuild();
      });
      // Pin to bottom after the initial render. A couple of follow-up
      // scrollBottom calls catch layout changes (fonts loading, code
      // blocks expanding) that land after the first paint.
      this.$nextTick(() => this.scrollBottom());
      requestAnimationFrame(() => this.scrollBottom());
      setTimeout(() => this.scrollBottom(), 150);
      setTimeout(() => this.scrollBottom(), 400);
    },
    async loadMore() {
      // Fetch a larger chunk per click — 200 events is enough to
      // cover most multi-turn excursions in one go without making the
      // initial render path heavier (initial tail stays at 30).
      if (this.loadingMore || !this.hasMore || !this.attemptId) return;
      if (this.events.length === 0) return;
      const beforeSeq = this.events[0].seq || 0;
      if (!beforeSeq) return;
      this.loadingMore = true;
      const scroller = this.$refs.scroller;
      const prevHeight = scroller ? scroller.scrollHeight : 0;
      const prevTop = scroller ? scroller.scrollTop : 0;
      try {
        const { events } = await api('/api/attempts/' + this.attemptId +
          '/events?tail=200&before_seq=' + beforeSeq);
        const older = events || [];
        if (older.length === 0) {
          this.hasMore = false;
        } else {
          this.events = older.concat(this.events);
          this.rebuild();
          this.hasMore = (older[0].seq || 0) > 1;
          // Restore scroll offset so the user stays on the same row.
          this.$nextTick(() => {
            if (!scroller) return;
            const delta = scroller.scrollHeight - prevHeight;
            scroller.scrollTop = prevTop + delta;
            // User is no longer pinned to the bottom after paging up.
            this.stickToBottom = false;
          });
        }
      } catch {}
      this.loadingMore = false;
    },
    scheduleRebuild() {
      // Debounce live rebuilds. A chatty assistant can emit 20+
      // response.output_text.delta events per second; calling rebuild()
      // on each one re-diffs hundreds of Vue subtrees and starves the
      // main thread. Coalesce to at most ~12 fps.
      if (this._rebuildTimer) return;
      this._rebuildTimer = setTimeout(() => {
        this._rebuildTimer = null;
        this.rebuild();
        this.$nextTick(() => this.maybeAutoScroll());
      }, 80);
    },
    scrollBottom() {
      const s = this.$refs.scroller;
      if (s) s.scrollTop = s.scrollHeight;
      this.stickToBottom = true;
      this.hasNewBelow = false;
    },
    jumpToBottom() { this.scrollBottom(); },
    maybeAutoScroll() {
      if (this.stickToBottom) this.scrollBottom();
      else this.hasNewBelow = true;
    },
    onScroll() {
      const s = this.$refs.scroller;
      if (!s) return;
      // Treat "within 80 px of the bottom" as still-at-bottom. Wide
      // enough that one accidental wheel-click doesn't unstick the
      // viewport mid-stream, narrow enough that a deliberate scroll
      // up to read prior context flips us off auto-follow as
      // expected. Scrolling back into the dead zone re-sticks.
      const atBottom = (s.scrollHeight - s.scrollTop - s.clientHeight) < 80;
      this.stickToBottom = atBottom;
      if (atBottom) this.hasNewBelow = false;
    },
    async sendContinue() {
      // Re-uses the existing /messages endpoint so the resulting
      // user-message event flows back via SSE and renders as a
      // normal "👤 continue" bubble in the log — no special-case
      // optimistic write needed.
      if (this.sendingContinue || !this.attemptId) return;
      this.sendingContinue = true;
      // Match sendMsg's "user is engaging" signal — pin the
      // viewport to the bottom so the typing indicator + reply
      // land in view even if the click came after scrolling up.
      this.scrollBottom();
      try {
        await api('/api/attempts/' + this.attemptId + '/messages',
          { method: 'POST', body: { text: 'continue' } });
        this.$emit('send-continue');
      } catch (e) {
        alert((e && e.message) || 'send failed');
      } finally {
        this.sendingContinue = false;
      }
    },
    rebuild() {
      // Walk raw events, building semantic messages. Maintain a per-tool-id map.
      const out = [];
      const toolsById = new Map();
      let assistantBuf = null; // current accumulating assistant bubble

      const flushAssistant = () => {
        if (assistantBuf && assistantBuf.text) out.push(assistantBuf);
        assistantBuf = null;
      };

      for (const e of this.events) {
        if (!e) continue;
        if (e.kind === 'system') {
          flushAssistant();
          if (e.event === 'user_message') {
            out.push({ kind: 'user', text: e.input || '', ts: e.ts, key: 'u' + e.seq, seq: e.seq });
          } else if (e.event === 'system_prompt_sent') {
            out.push({ kind: 'system', label: '— sent system prompt (' + (e.length || 0) + ' chars) —', ts: e.ts, key: 'sp' + e.seq });
          } else if (e.event === 'run_start') {
            out.push({ kind: 'system', label: '— run started —', ts: e.ts, key: 'rs' + e.seq });
          } else if (e.event === 'run_end') {
            out.push({ kind: 'system', label: '— run ended —', ts: e.ts, key: 're' + e.seq });
          } else if (e.event === 'error') {
            out.push({ kind: 'error', msg: e.msg || 'error', ts: e.ts, key: 'er' + e.seq });
          } else if (e.event === 'abnormal_disconnect') {
            // Yellow banner: SSE dropped before Hermes finished. Shows
            // inline in the chat so the user knows it's not a logic
            // error — the Resumer will send a `continue` shortly (up to
            // 3 times with 60s cooldown).
            out.push({
              kind: 'abnormal',
              label: '⚠ 异常断开 — 连接提前结束，taskboard 将尝试自动 continue',
              detail: (e.err || '') + (e.ctx_err ? ' (ctx: ' + e.ctx_err + ')' : ''),
              ts: e.ts,
              key: 'ad' + e.seq,
            });
          } else if (e.event === 'auto_resume') {
            out.push({
              kind: 'system',
              label: '↻ 自动 continue 第 ' + (e.retry_count || '?') + '/' + (e.max_retries || '?') + ' 次',
              ts: e.ts,
              key: 'ar' + e.seq,
            });
          }
          continue;
        }
        const d = e.data || {};
        const type = d.type || '';
        // Accumulate streamed assistant text. Anchor the bubble's timestamp
        // to when the first delta arrived so the time reflects when the
        // assistant started speaking, not when it stopped.
        if (type === 'response.output_text.delta' && typeof d.delta === 'string') {
          if (!assistantBuf) assistantBuf = { kind: 'assistant', text: '', ts: e.ts, key: 'a' + e.seq, seq: e.seq };
          assistantBuf.text += d.delta;
          continue;
        }
        if (type === 'response.output_text.done' || type === 'response.completed') {
          flushAssistant();
          continue;
        }
        // Tool call lifecycle.
        if (type === 'response.output_item.added' && d.item && d.item.type === 'function_call') {
          flushAssistant();
          const id = d.item.id || d.item.call_id;
          const m = {
            kind: 'tool',
            name: d.item.name || 'tool',
            summary: toolSummary(d.item.name || 'tool', d.item.arguments || '', currentLang.value),
            args: d.item.arguments || '',
            argRows: toolArgRows(d.item.arguments || '', currentLang.value),
            output: '',
            displayOutput: '',
            status: d.item.status || 'in_progress',
            ts: e.ts,
            key: 't' + id,
          };
          toolsById.set(id, m);
          toolsById.set(d.item.call_id, m);
          out.push(m);
          continue;
        }
        if (type === 'response.output_item.done' && d.item && d.item.type === 'function_call') {
          const id = d.item.id || d.item.call_id;
          const m = toolsById.get(id);
          if (m) {
            m.args = d.item.arguments || m.args;
            m.argRows = toolArgRows(m.args, currentLang.value);
            m.summary = toolSummary(m.name, m.args, currentLang.value);
            m.status = d.item.status || 'completed';
          }
          continue;
        }
        if (type === 'response.output_item.added' && d.item && d.item.type === 'function_call_output') {
          const id = d.item.call_id;
          const m = toolsById.get(id);
          const text = extractToolOutput(d.item);
          if (m) {
            m.output = text;
            m.displayOutput = readableToolOutput(text, 12000, currentLang.value);
          }
          continue;
        }
        // Ignore other types (response.created, response.in_progress, etc.)
      }
      flushAssistant();
      this.messages = out;
    },
  },
  beforeUnmount() {
    if (this.unsub) this.unsub();
    if (this._rebuildTimer) { clearTimeout(this._rebuildTimer); this._rebuildTimer = null; }
  },
};
